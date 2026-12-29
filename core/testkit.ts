/**
 * The test kit. `describeConnector` puts a connector in front of a made-up server and checks what every connector has to
 * do: first page, later pages, nothing new, a wrong key, a limit, a fault anywhere in the middle, the same item twice,
 * an edit, a deletion, an attachment, a run that ends early, a webhook with a wrong signature. No connection to the
 * internet is ever made. connectors/README.md shows how to use it; connectors/_example/example.test.ts is a model.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { answerJson, type FakeAnswer, type FakeRequest, type World } from './fake.js';
import type { BrowserPages } from './browser-page.js';
import { addConnection, getConnection, makeServices, readCursor, saveCursor, type Connection, type Entry, type Services } from './connections.js';
import { isSecret, type About, type Captured, type Connector, type HookReply, type HookRequest, type Json, type TestResult } from './contract.js';
import { secretsIn } from './context.js';
import { takeHook } from './hooks.js';
import { redact, type Fetch } from './http.js';
import { sha256, toBytes } from './ids.js';
import type { Item } from './item.js';
import type { InFile, Mapping, ReadCtx, Reader } from './readers/_reader.js';
import { runConnection, testConnection, type RunResult } from './run.js';
import { MemoryFiles, MemorySecrets, MemoryTable } from './store/memory.js';
import type { Deps, Work } from './store/types.js';
import { inMemory } from './zip.js';

// --- The made-up server --------------------------------------------------------------------------------------------------

export { answerFile, answerJson, type FakeAnswer, type FakeRequest, type World } from './fake.js';

/** Says why the service has no such thing: { none: 'Texts can\'t be edited.' }. */
export interface None {
  readonly none: string;
}
const isNone = (x: unknown): x is None => typeof x === 'object' && x !== null && 'none' in x;

export interface Expected {
  /** `sourceId` of the item. */
  readonly item: string;
  readonly name: string;
  readonly data: Uint8Array | string;
}

export interface ConnectorSpec<W extends World> {
  readonly connector: Connector;
  /** Made-up values for the fields. Secrets need at least 8 characters each, all different: the kit searches for them everywhere. */
  readonly fields: Readonly<Record<string, string>>;
  /** A new made-up service with its first messages. They have to fill two pages or more. */
  world(): W;
  /** `sourceId` of every item the new world holds, in any order. */
  readonly items: readonly string[];
  /** Puts one new message in and gives its `sourceId`. */
  addNew(world: W): string;
  /** Changes one of `items` at the service and gives its `sourceId`. */
  readonly edit: ((world: W) => string) | None;
  /** Deletes one of `items` at the service and gives its `sourceId`. */
  readonly remove: ((world: W) => string) | None;
  /** One attachment among `items`, byte for byte. */
  readonly attachment: Expected | None;
  /**
   * The same service as large as a real account: more entries than one page holds, with pages as large as the real
   * service gives them. So the made-up service has to give as many entries a page as the connector asks for (its own
   * default where nothing is asked, its own most where more is asked), not a fixed two. The kit copies this world from
   * a slow service, once with all the time of a run and once with little. That proves that a place is saved often
   * enough inside a real page, and that a run goes on where the one before it stopped. `items`: how many items the
   * copy holds in the end.
   */
  readonly real: (() => { readonly world: W; readonly items: number }) | None;
  /** How the service refuses a wrong key. Default: 401 with an empty JSON object. */
  readonly refused?: FakeAnswer;
  /** How it asks for a pause. Default: 429 with Retry-After. */
  readonly limit?: (seconds: number) => FakeAnswer;
  /** A webhook, exactly as the service sends it, with a right signature for the made-up key, and the `sourceId`s in it. */
  readonly webhook?: (world: W, at: { readonly now: Date; readonly address: string; readonly key: string }) => { readonly request: Partial<HookRequest> & Pick<HookRequest, 'body'>; readonly items: readonly string[] };
  /** Secrets the connector keeps itself, such as a finished sign-in: { 'sign-in': JSON.stringify({ refresh: '...' }) }. */
  readonly keep?: Readonly<Record<string, string>>;
  /** Start of the test's clock. Default 2026-03-02T12:00:00Z. Make the world's messages a little older. */
  readonly start?: string;
  /** For connectors with `needs: ['browser']`. */
  readonly browser?: (world: W) => BrowserPages;
  /** Checks more on the items of the first full copy: people, times, words, direction. */
  readonly look?: (items: ReadonlyMap<string, Item>) => void;
}

// --- A small archive in memory -------------------------------------------------------------------------------------------

export class Bench<W extends World> {
  readonly archive = new MemoryFiles();
  readonly intake = new MemoryFiles();
  readonly index = new MemoryFiles();
  readonly table = new MemoryTable();
  readonly secrets = new MemorySecrets();
  readonly mails: Array<{ subject: string; text: string }> = [];
  readonly logs: string[] = [];
  readonly started: Work[] = [];
  readonly requests: string[] = [];
  /** Answers instead of the world, for single tests. `n` counts the requests since `requests` was emptied. */
  disturb: ((request: FakeRequest, n: number) => FakeAnswer | 'cut' | undefined) | undefined;
  /** What one request costs on the test's clock. */
  requestMs = 40;
  private time: number;
  readonly deps: Deps;
  readonly services: Services;
  readonly entry: Entry;

  constructor(readonly spec: Pick<ConnectorSpec<W>, 'connector' | 'fields' | 'keep' | 'start' | 'browser'>, readonly world: W, about?: About) {
    this.time = Date.parse(spec.start ?? '2026-03-02T12:00:00Z');
    this.entry = { connector: spec.connector, about: about ?? madeUpAbout(spec.connector) };
    this.services = makeServices([this.entry], { demo: true });
    this.deps = {
      archive: this.archive,
      intake: this.intake,
      index: this.index,
      table: this.table,
      secrets: this.secrets,
      starter: { start: async (w) => void this.started.push(w) },
      notifier: { tell: async (m) => void this.mails.push(m) },
      now: () => new Date(this.time),
      log: (l) => void this.logs.push(JSON.stringify(l)),
      address: async () => 'https://archive.example.com',
      mode: 'local',
      intakePlace: 'intake.example',
      fetch: this.fetch,
      wait: async (ms) => this.pass(ms),
      browser: spec.browser?.(world),
    };
    this.pass(0);
  }

  pass(ms: number): void {
    this.time += ms;
    this.world.now = new Date(this.time);
  }

  readonly fetch: Fetch = async (address, init) => {
    this.pass(this.requestMs);
    const url = new URL(address);
    const body = init.body === undefined || init.body === null ? '' : typeof init.body === 'string' ? init.body : Buffer.from(init.body as Uint8Array).toString('latin1');
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const request: FakeRequest = {
      method: init.method ?? 'GET',
      url,
      at: url.host + url.pathname,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers,
      text: body,
      json: tryJson(body),
      form: Object.fromEntries(new URLSearchParams(headers['content-type']?.includes('form') ? body : '')),
    };
    const n = this.requests.push(`${request.method} ${address}`) - 1;
    const own = this.disturb?.(request, n);
    const a = own === undefined || own === 'cut' ? await this.world.answer(request) : own;
    if (!a) throw new Error(`The made-up service has no answer for ${request.method} ${request.at}`);
    let data = Buffer.from(toBytes(a.body ?? ''));
    if (own === 'cut') data = data.subarray(0, Math.floor(data.length / 2));
    const empty = a.status === 204 || a.status === 304;
    return new Response(empty ? null : data, { status: a.status, headers: a.headers });
  };

  async connect(fields: Readonly<Record<string, string>> = this.spec.fields): Promise<Connection> {
    const c = await addConnection(this.deps, this.entry, { fields });
    if (this.spec.keep) {
      const s = this.secrets.all.get(`connection/${c.id}`)!;
      for (const [k, v] of Object.entries(this.spec.keep)) s[`keep.${k}`] = v;
    }
    return c;
  }

  run(id: string, budgetMs = 14 * 60_000): Promise<RunResult> {
    return runConnection(this.deps, this.services, id, budgetMs);
  }

  /** Runs again and again until everything is copied, like the schedule does. */
  async runToEnd(id: string, budgetMs?: number, most = 300): Promise<{ stored: number; known: number; runs: number }> {
    const sum = { stored: 0, known: 0, runs: 0 };
    for (;;) {
      const r = await this.run(id, budgetMs);
      sum.stored += r.stored;
      sum.known += r.known;
      sum.runs += 1;
      if (r.state === 'done') return sum;
      const c = await this.connection(id);
      if (r.state === 'failed') throw new Error(`The run failed: ${c.lastError?.message}. Last log: ${this.logs.slice(-2).join(' ')}. Last request: ${this.requests.at(-1)}`);
      if (sum.runs >= most) throw new Error(`Not finished after ${most} runs. Does the connector yield a cursor after each page, and { done: true } at the end?`);
      this.pass(Math.max(1000, Date.parse(c.nextRunAt) - this.time));
    }
  }

  test(id: string): Promise<TestResult> {
    return this.connection(id).then((c) => testConnection(this.deps, this.entry, c));
  }

  /** A request to the connection's webhook address: proved, kept and answered. Nothing of it is in the archive yet. */
  hook(id: string, request: HookRequest): Promise<HookReply> {
    return takeHook(this.deps, this.services, id, request);
  }

  /** The run that the webhook's door starts: works off the requests that wait. The service is only asked if that is due. */
  workHooks(id: string, budgetMs = 14 * 60_000): Promise<RunResult> {
    return runConnection(this.deps, this.services, id, budgetMs, { hooksOnly: true });
  }

  /** A request to the webhook and the work on it, in one. Gives the door's answer. */
  async hookAndWork(id: string, request: HookRequest): Promise<HookReply & { readonly run: RunResult }> {
    const reply = await this.hook(id, request);
    return { ...reply, run: await this.workHooks(id) };
  }

  /** The usual look at the service isn't due for a day: what a test then finds came through the webhook alone. */
  async notDue(id: string): Promise<void> {
    await this.table.change('CONNECTIONS', id, { set: { nextRunAt: new Date(this.time + 86_400_000).toISOString() }, mustExist: true });
  }

  /** Saves a place as if the program had written it itself. */
  async savePlace(id: string, cursor: Json): Promise<void> {
    await saveCursor(this.deps, id, cursor, false, this.secrets.all.get(`connection/${id}`)!.placeKey);
  }

  /** Webhook requests that wait to be worked off. */
  waiting(): number {
    return [...this.table.rows.values()].filter((r) => r.pk === 'HOOKQ').length;
  }

  /** The kept requests themselves, as text. */
  kept(): string[] {
    return [...this.intake.all.entries()].filter(([k]) => k.startsWith('hooks/')).map(([, f]) => Buffer.from(f.data).toString('latin1'));
  }

  async connection(id: string): Promise<Connection> {
    return (await getConnection(this.deps, id))!;
  }

  /** Every item.json in the archive. */
  items(): Item[] {
    return [...this.archive.all.entries()].filter(([k]) => k.endsWith('/item.json')).map(([, f]) => JSON.parse(Buffer.from(f.data).toString('utf8')) as Item);
  }

  /** The bytes of one file of an item. */
  file(item: Item, name: string): Uint8Array | undefined {
    const f = item.files.find((x) => x.name === name);
    return f && [...this.archive.all.entries()].find(([k]) => k.endsWith(`/${item.id}/${f.path}`))?.[1].data;
  }

  /** Everything the program wrote anywhere except the secret store, as one text. */
  everythingWritten(): string {
    return [...this.archive.all.values()].map((f) => Buffer.from(f.data).toString('latin1')).join('\n') + JSON.stringify([...this.table.rows.values()]) + this.logs.join('\n') + JSON.stringify(this.mails);
  }
}

function tryJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function madeUpAbout(c: Connector): About {
  return { id: c.id, service: c.name, group: c.group, way: 'Direct connection', order: 1, mark: 'automatic', copies: '-', misses: '-', needs: '-', official: [], sure: 'B', tested: 'made-up data' };
}

const counted = (ids: readonly string[]) => [...ids].sort();

/** A host no connector knows. */
const STRANGER = 'stranger.example';

/** What somebody could write in place of a text of a saved place, so that a request goes to another host. */
function strangeTexts(text: string): string[] {
  const path = /^https?:\/\/[^/]+(.*)$/s.exec(text)?.[1] ?? (text.startsWith('/') ? text : `/${text}`);
  return [`https://${STRANGER}${path}`, `//${STRANGER}${path}`, `/\\${STRANGER}${path}`, `\\\\${STRANGER}${path}`, STRANGER, `${STRANGER}/?`, `@${STRANGER}${path}`, `.${STRANGER}${path}`];
}

/** A place with one text (or one name) exchanged, for each text in it, also inside a JSON text. `shape` says which one, without the numbers of lists. */
function* exchanged(place: unknown, shape = ''): Generator<{ readonly shape: string; readonly with: (text: string) => unknown; readonly text: string }> {
  if (typeof place === 'string') {
    if (/^\s*[[{]/.test(place)) {
      const inner = tryJson(place);
      if (inner !== undefined) for (const x of exchanged(inner, `${shape}(json)`)) yield { ...x, with: (t) => JSON.stringify(x.with(t)) };
    }
    yield { shape, text: place, with: (t) => t };
  } else if (Array.isArray(place)) {
    for (const [i, v] of place.entries()) for (const x of exchanged(v, `${shape}[]`)) yield { ...x, with: (t) => place.map((o, n) => (n === i ? x.with(t) : o)) };
  } else if (place && typeof place === 'object') {
    for (const [k, v] of Object.entries(place)) {
      const rest = Object.entries(place).filter(([n]) => n !== k);
      // A plain word is a name the connector chose. Others may be a mailbox, a person or an address.
      if (!/^[$a-zA-Z ]+$/.test(k)) yield { shape: `${shape}.${k}(name)`, text: k, with: (t) => Object.fromEntries([...rest, [t, v]]) };
      for (const x of exchanged(v, `${shape}.${k}`)) yield { ...x, with: (t) => Object.fromEntries([...rest, [k, x.with(t)]]) };
    }
  }
}

/** What one request costs when the service is slow. */
const SLOW_REQUEST = 4000;

/** Fills with the number of requests made so far, each time the place of a connection is saved. */
function placesOf(b: Pick<Bench<World>, 'table' | 'requests'>): number[] {
  const at: number[] = [];
  const put = b.table.put.bind(b.table);
  b.table.put = async (row) => {
    if (row.sk === 'CURSOR') at.push(b.requests.length);
    return put(row);
  };
  return at;
}

/**
 * Copies a world of a real size from a slow service, twice. First with all the time of a run: a connector that reaches
 * no saved place in that time fails here. Then with so little time that no run gets through: each one has to end early,
 * and the next one go on where it stopped.
 */
export async function copyRealSize<W extends World>(spec: Pick<ConnectorSpec<W>, 'connector' | 'fields' | 'keep' | 'start' | 'browser'>, real: () => { readonly world: W; readonly items: number }, about?: About): Promise<void> {
  const whole = real();
  const a = new Bench(spec, whole.world, about);
  const ka = await a.connect();
  const places = placesOf(a);
  a.requestMs = SLOW_REQUEST;
  await a.runToEnd(ka.id, undefined, 2000);
  const ids = counted([...new Set(a.items().map((i) => i.sourceId))]);
  expect(a.items().length, 'the number of items in the copy of the large world').toBe(whole.items);
  expect(places.length, 'the large world has to need more than one saved place').toBeGreaterThan(1);
  if (a.deps.browser) return; // no requests of its own to be slow
  const widest = Math.max(...places.map((p, i) => p - (places[i - 1] ?? 0)));
  expect(widest * SLOW_REQUEST, `${widest} requests lie between two saved places. With a slow service that is most of a run, and nothing is saved in it.`).toBeLessThanOrEqual(10 * 60_000);

  const again = real();
  const b = new Bench(spec, again.world, about);
  const kb = await b.connect();
  b.requestMs = SLOW_REQUEST;
  // Enough for the widest step and what the runner keeps free at the end, or a quarter of the whole copy.
  const least = widest * SLOW_REQUEST + 80_000;
  const r = await b.runToEnd(kb.id, Math.max(least, Math.floor((a.requests.length * SLOW_REQUEST) / 4)), 2000);
  expect(r.runs, 'the copy has to take several runs when the time is short').toBeGreaterThan(1);
  expect(counted([...new Set(b.items().map((i) => i.sourceId))])).toEqual(ids);
  expect(b.items().length, 'nothing is stored twice when a run goes on').toBe(whole.items);
}

// --- The checks ----------------------------------------------------------------------------------------------------------

/** The checks every connector has to pass. Call it once in connectors/<id>/<id>.test.ts. */
export function describeConnector<W extends World>(folder: string, spec: ConnectorSpec<W>): void {
  const c = spec.connector;
  const about = JSON.parse(readFileSync(path.join(folder, 'about.json'), 'utf8')) as About;
  const bench = () => new Bench(spec, spec.world(), about);
  const secretValues = c.fields.filter(isSecret).map((f) => spec.fields[f.id]).filter((v) => v !== undefined && v !== '');
  const noSecrets = (text: string, where: string) => {
    for (const s of secretValues) expect(text.includes(s) || text.includes(JSON.stringify(s).slice(1, -1)), `a secret of a field stands in ${where}`).toBe(false);
  };

  describe(`${c.name}: what every connector does`, () => {
    it('is described completely', () => {
      expect(about.id, 'about.json and index.ts name different ids').toBe(c.id);
      expect(about.group).toBe(c.group);
      expect(c.pull ?? c.receive, 'a connector needs pull or receive').toBeTruthy();
      expect(c.setup.length, 'setup steps').toBeGreaterThan(0);
      for (const s of c.setup) if (s.link) expect(s.link.url).toMatch(/^https:\/\//);
      expect(new Set(c.fields.map((f) => f.id)).size, 'two fields have the same id').toBe(c.fields.length);
      for (const f of c.fields) {
        expect(f.id).toMatch(/^[a-zA-Z][a-zA-Z0-9]*$/);
        if (/secret|password|token|private ?key|api ?key/i.test(`${f.id} ${f.label}`) && ['text', 'long-text'].includes(f.kind)) throw new Error(`The field "${f.label}" looks like a secret but is not marked as one.`);
        if (!f.optional && !f.when && f.start === undefined) expect(spec.fields[f.id], `the test has no value for the field ${f.id}`).toBeTruthy();
      }
      for (const s of secretValues) expect(s.length, 'made-up secrets have at least 8 characters').toBeGreaterThanOrEqual(8);
      expect(new Set(secretValues).size).toBe(secretValues.length);
      expect(existsSync(path.join(folder, 'fixtures')) || c.id === 'example', 'the folder fixtures/ with made-up answers').toBe(true);
    });

    it('passes its own test with a good key and changes nothing', async () => {
      const b = bench();
      const k = await b.connect();
      const r = await b.test(k.id);
      expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
      expect(r.message.length).toBeGreaterThan(3);
      expect(b.items()).toHaveLength(0);
      noSecrets(JSON.stringify(r), 'the answer of the test');
    });

    it('says in plain words that a key is wrong', async () => {
      const b = bench();
      const k = await b.connect();
      b.disturb = () => spec.refused ?? answerJson({}, 401);
      if (b.deps.browser) return; // no key at all
      const r = await b.test(k.id);
      expect(r.ok).toBe(false);
      expect(r.message.length).toBeGreaterThan(20);
      noSecrets(r.message, 'the message about the wrong key');
      if (!c.pull) return;
      expect((await b.run(k.id)).state).toBe('failed');
      const after = await b.connection(k.id);
      expect(['key', 'permission'], `the error is of the kind "${after.lastError?.kind}": ${after.lastError?.message}`).toContain(after.lastError?.kind);
      noSecrets(b.everythingWritten(), 'the archive, the catalogue or the log');
      expect(await readCursor(b.deps, k.id), 'the cursor must not move').toBeUndefined();
      b.disturb = undefined;
      await b.runToEnd(k.id);
      expect(counted(b.items().map((i) => i.sourceId))).toEqual(counted(spec.items));
    });

    if (!c.pull) return;

    it('copies the first page and all later pages, each item once', async () => {
      const b = bench();
      const k = await b.connect();
      const r = await b.runToEnd(k.id);
      const items = b.items();
      expect(counted(items.map((i) => i.sourceId))).toEqual(counted(spec.items));
      expect(r.stored).toBe(spec.items.length);
      expect(spec.items.length, 'the made-up service needs more than one page').toBeGreaterThan(1);
      for (const i of items) {
        expect(i.sentAtKnown, `${i.sourceId} has no time`).toBe(true);
        expect(Date.parse(i.sentAt), `${i.sourceId} is from the future`).toBeLessThanOrEqual(b.deps.now().getTime());
        expect(i.kind).not.toBe('edit');
        expect(i.files.some((f) => f.role === 'original' && f.size > 0), `${i.sourceId} has no original`).toBe(true);
      }
      spec.look?.(new Map(items.map((i) => [i.sourceId, i])));
      noSecrets(b.everythingWritten(), 'the archive, the catalogue or the log');
      expect((await b.connection(k.id)).complete).toBe(true);
    });

    it('stores nothing when there is nothing new, then only what is new', async () => {
      const b = bench();
      const k = await b.connect();
      await b.runToEnd(k.id);
      b.pass(20 * 60_000);
      expect((await b.runToEnd(k.id)).stored).toBe(0);
      b.pass(20 * 60_000);
      const fresh = spec.addNew(b.world);
      b.pass(20 * 60_000);
      expect((await b.runToEnd(k.id)).stored, 'the new message is copied once').toBe(1);
      expect(counted(b.items().map((i) => i.sourceId))).toEqual(counted([...spec.items, fresh]));
      b.pass(20 * 60_000);
      expect((await b.runToEnd(k.id)).stored).toBe(0);
    });

    it('never stores the same item twice, also when it starts again from nothing', async () => {
      const b = bench();
      const k = await b.connect();
      await b.runToEnd(k.id);
      const before = b.archive.all.size;
      await b.savePlace(k.id, null);
      b.pass(60_000);
      expect((await b.runToEnd(k.id)).stored).toBe(0);
      expect(b.archive.all.size).toBe(before);
    });

    it('waits when the service asks for a short pause', async () => {
      const b = bench();
      const k = await b.connect();
      let times = 0;
      b.disturb = (_r, n) => (n % 3 === 1 && times++ < 5 ? limited(2) : undefined);
      await b.runToEnd(k.id);
      if (!b.deps.browser) expect(times).toBeGreaterThan(0);
      expect(counted(b.items().map((i) => i.sourceId))).toEqual(counted(spec.items));
    });

    it('stops for a long pause, is not counted as a failure, and goes on later', async () => {
      const requests = await cleanRequests(bench());
      const b = bench();
      const k = await b.connect();
      const from = Math.floor(requests / 2);
      let on = true;
      b.disturb = (_r, n) => (on && n >= from ? limited(3600) : undefined);
      let r = await b.run(k.id);
      for (let i = 0; r.state === 'more' && i < 50; i++) r = await b.run(k.id);
      if (b.deps.browser && r.state === 'done') return; // no requests of its own to be limited
      expect(r.state, (await b.connection(k.id)).lastError?.message).toBe('pause');
      const c1 = await b.connection(k.id);
      expect(c1.failures ?? 0).toBe(0);
      expect(Date.parse(c1.nextRunAt) - b.deps.now().getTime()).toBeGreaterThan(50 * 60_000);
      expect(b.mails).toHaveLength(0);
      on = false;
      b.pass(3_700_000);
      await b.runToEnd(k.id);
      expect(counted(b.items().map((i) => i.sourceId))).toEqual(counted(spec.items));
    });

    it('skips nothing when the service breaks down at any request', async () => {
      const requests = await cleanRequests(bench());
      for (const n of spread(requests, 25)) {
        const b = bench();
        const k = await b.connect();
        b.disturb = (_r, i) => (i >= n ? answerJson({ error: 'made-up fault' }, 500) : undefined);
        const r = await runWhileMore(b, k.id);
        expect(r.state, `request ${n + 1} of ${requests} fails`).toBe('failed');
        b.disturb = undefined;
        b.pass(3_600_000);
        await b.runToEnd(k.id);
        expect(counted(b.items().map((i) => i.sourceId)), `after a fault at request ${n + 1} of ${requests}`).toEqual(counted(spec.items));
      }
    }, 120_000);

    it('skips nothing when one answer in the middle comes broken', async () => {
      const requests = await cleanRequests(bench());
      for (const n of spread(requests, 25)) {
        const b = bench();
        const k = await b.connect();
        let bad: string | undefined;
        b.disturb = (r, i) => {
          if (i === n) bad = r.url.href + r.text;
          return bad !== undefined && r.url.href + r.text === bad ? 'cut' : undefined;
        };
        await runWhileMore(b, k.id); // may fail or not: a file cut in half can't always be noticed
        const cutFiles = b.items().length;
        b.disturb = undefined;
        b.pass(3_600_000);
        await b.runToEnd(k.id);
        const got = new Set(b.items().map((i) => i.sourceId));
        for (const id of spec.items) expect(got.has(id), `${id} is missing after a broken answer to request ${n + 1} of ${requests} (${cutFiles} items before)`).toBe(true);
      }
    }, 120_000);

    it('goes on where it stopped when the time of a run is short', async () => {
      const b = bench();
      const k = await b.connect();
      b.requestMs = 4000;
      const r = await b.runToEnd(k.id, 60_000);
      expect(r.runs, 'the run has to end early, after a cursor').toBeGreaterThan(b.deps.browser ? 0 : 1);
      expect(counted(b.items().map((i) => i.sourceId))).toEqual(counted(spec.items));
    });

    it('sends no key to a strange host, whatever stands in its saved place', async () => {
      if (bench().deps.browser) return; // no key at all
      const large = spec.real;
      const worlds = [bench, ...(isNone(large) ? [] : [() => new Bench(spec, large().world, about)])];
      const tried = new Set<string>();
      for (const make of worlds) {
        // The places of a copy in small steps, and of one in which single requests fail, so that the list of what is tried again is in them too.
        const places = new Map<string, Json>();
        const copy = async (disturb?: Bench<W>['disturb']) => {
          const b = make();
          const k = await b.connect();
          const put = b.table.put.bind(b.table);
          b.table.put = async (row) => {
            if (row.sk === 'CURSOR') places.set(String(row.json), JSON.parse(String(row.json)) as Json);
            return put(row);
          };
          b.requestMs = 4000;
          b.disturb = disturb;
          for (let i = 0, r = await b.run(k.id, 60_000); i < 40 && r.state === 'more'; i++) r = await b.run(k.id, 60_000);
          return b.requests.length;
        };
        const requests = await copy();
        for (const n of spread(requests, make === bench ? 6 : 2)) {
          let bad: string | undefined;
          await copy((r, i) => {
            if (i === n) bad = r.at;
            return r.at === bad ? answerJson({}, 404) : undefined;
          });
        }
        for (const place of places.values()) {
          for (const x of exchanged(place)) {
            const shape = x.shape.replace(/\d+/g, '#');
            if (tried.has(shape)) continue;
            tried.add(shape);
            for (const text of strangeTexts(x.text)) {
              const b = make();
              const k = await b.connect();
              const there: FakeRequest[] = [];
              b.disturb = (r) => (r.url.host.endsWith(STRANGER) ? (there.push(r), answerJson({})) : undefined);
              b.requestMs = 1000;
              await b.savePlace(k.id, x.with(text) as Json);
              await b.run(k.id, 90_000);
              const kept = Object.entries(b.secrets.all.get(`connection/${k.id}`)!).filter(([name]) => /^(field|keep)\./.test(name)).flatMap(([, v]) => secretsIn(v));
              for (const r of there) {
                const all = `${r.url.href}\n${JSON.stringify(r.headers)}\n${r.text}`;
                expect(r.headers.authorization === undefined && redact(all, kept) === all, `"${text}" in the saved place at ${shape}: a key went to ${r.at}`).toBe(true);
              }
            }
          }
        }
      }
      expect(tried.size, 'no saved place holds a text').toBeGreaterThan(0);
    }, 300_000);

    const real = spec.real;
    it(isNone(real) ? `has no pages of a real size: ${real.none}` : 'saves its place often enough when pages have their real size, and goes on where it stopped', async () => {
      if (isNone(real)) return void expect(real.none.length).toBeGreaterThan(5);
      await copyRealSize(spec, real, about);
    }, 120_000);

    const edit = spec.edit;
    it(isNone(edit) ? `has no edits: ${edit.none}` : 'keeps an edited message as a second version', async () => {
      if (isNone(edit)) return void expect(edit.none.length).toBeGreaterThan(5);
      const b = bench();
      const k = await b.connect();
      await b.runToEnd(k.id);
      b.pass(20 * 60_000);
      const id = edit(b.world);
      b.pass(20 * 60_000);
      expect((await b.runToEnd(k.id)).stored, 'the edit is one new version').toBe(1);
      const both = b.items().filter((i) => i.sourceId === id).sort((x, y) => x.versionNumber - y.versionNumber);
      expect(both.map((i) => i.versionNumber)).toEqual([1, 2]);
      expect(both[1].previousVersion).toBe(both[0].id);
      expect(['edit', 'call', 'recording', 'file']).toContain(both[1].kind);
    });

    const remove = spec.remove;
    it(isNone(remove) ? `has no deletions: ${remove.none}` : 'writes down a deletion and deletes nothing', async () => {
      if (isNone(remove)) return void expect(remove.none.length).toBeGreaterThan(5);
      const b = bench();
      const k = await b.connect();
      await b.runToEnd(k.id);
      const before = b.archive.all.size;
      b.pass(20 * 60_000);
      const id = remove(b.world);
      b.pass(20 * 60_000);
      await b.runToEnd(k.id);
      expect(b.archive.all.size).toBeGreaterThan(before);
      expect(b.items().filter((i) => i.sourceId === id).map((i) => i.kind)).toContain('deletion');
    });

    const attachment = spec.attachment;
    it(isNone(attachment) ? `has no attachments: ${attachment.none}` : 'keeps an attachment byte for byte', async () => {
      if (isNone(attachment)) return void expect(attachment.none.length).toBeGreaterThan(5);
      const b = bench();
      const k = await b.connect();
      await b.runToEnd(k.id);
      const item = b.items().find((i) => i.sourceId === attachment.item);
      expect(item, `no item ${attachment.item}`).toBeTruthy();
      const f = item!.files.find((x) => x.name === attachment.name);
      expect(f, `the item has these files: ${item!.files.map((x) => x.name).join(', ')}`).toBeTruthy();
      expect(f!.sha256).toBe(sha256(attachment.data));
      expect(sha256(b.file(item!, attachment.name)!)).toBe(sha256(attachment.data));
    });
  });

  const webhook = spec.webhook;
  if (c.receive || webhook) {
    describe(`${c.name}: webhook`, () => {
      const ready = async () => {
        const b = bench();
        const k = await b.connect();
        const w = webhook!(b.world, { now: b.deps.now(), address: `https://archive.example.com/hook/${k.id}`, key: b.secrets.all.get(`connection/${k.id}`)!.webhookKey });
        const request: HookRequest = { method: 'POST', path: '', query: {}, headers: {}, ...w.request };
        return { b, k, w, request };
      };
      /** The items of the test's webhook are there. If the request made the connector look at the service, others may be too. */
      const arrived = (b: Bench<W>, w: { readonly items: readonly string[] }, r: RunResult) => {
        const got = counted(b.items().map((i) => i.sourceId));
        if (r.asked) for (const id of w.items) expect(got, `${id} of the webhook`).toContain(id);
        else expect(got).toEqual(counted(w.items));
      };
      it('has a check for the door, which reads nothing', async () => {
        expect(webhook, 'the test has no webhook, but the connector has receive').toBeTruthy();
        expect(typeof c.check, 'a connector with receive needs check: it proves the signature before the request is kept').toBe('function');
        const { b, k, request } = await ready();
        await b.notDue(k.id);
        expect((await b.hook(k.id, request)).status).toBeLessThan(300);
        expect(b.items(), 'nothing is read at the door').toHaveLength(0);
      });
      it('takes a genuine one, once', async () => {
        const { b, k, w, request } = await ready();
        await b.notDue(k.id);
        expect((await b.hook(k.id, request)).status).toBeLessThan(300);
        if (b.waiting()) expect(b.started).toContainEqual({ do: 'capture', connection: k.id, hooksOnly: true });
        const r = await b.workHooks(k.id);
        expect(r.state, (await b.connection(k.id)).lastError?.message).toBe('done');
        arrived(b, w, r);
        expect(b.waiting()).toBe(0);
        const n = b.items().length;
        expect((await b.hookAndWork(k.id, request)).status).toBeLessThan(300);
        expect(b.items()).toHaveLength(n);
        expect(b.waiting()).toBe(0);
        expect(b.kept(), 'the kept request is taken away when its items are stored').toHaveLength(0);
        noSecrets(b.everythingWritten(), 'the archive, the catalogue or the log');
      });
      it('reads it the same way a day later: receive does not look at the clock', async () => {
        const { b, k, w, request } = await ready();
        await b.notDue(k.id);
        expect((await b.hook(k.id, request)).status).toBeLessThan(300);
        noSecrets(b.kept().join('\n'), 'the request that waits');
        b.pass(20 * 3_600_000);
        const r = await b.workHooks(k.id);
        expect(r.state, (await b.connection(k.id)).lastError?.message).toBe('done');
        arrived(b, w, r);
        expect((await b.connection(k.id)).partError, 'the request was set aside as unreadable').toBeUndefined();
      });
      it('takes requests while it is paused and works them off afterwards', async () => {
        const { b, k, w, request } = await ready();
        await b.notDue(k.id);
        await b.table.change('CONNECTIONS', k.id, { set: { state: 'paused' }, mustExist: true });
        expect((await b.hook(k.id, request)).status).toBeLessThan(300);
        expect(b.started.filter((s) => s.do === 'capture')).toHaveLength(0);
        expect((await b.workHooks(k.id)).state).toBe('off');
        expect(b.items()).toHaveLength(0);
        await b.table.change('CONNECTIONS', k.id, { set: { state: 'on' }, mustExist: true });
        arrived(b, w, await b.workHooks(k.id));
      });
      it('refuses a changed body, a wrong signature and none at all', async () => {
        const { b, k, request } = await ready();
        const signed = Object.entries(request.headers).filter(([n]) => /sign|hmac|token|auth|digest/i.test(n));
        const tries: HookRequest[] = [
          { ...request, body: Buffer.concat([request.body, Buffer.from(' ')]) },
          { ...request, headers: Object.fromEntries(Object.entries(request.headers).filter(([n]) => !signed.some(([s]) => s === n))) },
          ...signed.map(([n, v]) => ({ ...request, headers: { ...request.headers, [n]: v.slice(0, -4) + (v.endsWith('0000') ? '1111' : '0000') } })),
        ];
        // A service that sends a fixed secret instead of a signature can't show a changed body.
        const fixed = signed.length > 0 && secretValues.some((s) => signed.some(([, v]) => v.includes(s)));
        for (const t of fixed ? tries.slice(1) : tries) expect((await b.hook(k.id, t)).status).toBe(401);
        expect(b.waiting(), 'nothing of a request with a wrong signature is kept').toBe(0);
        expect(b.kept()).toHaveLength(0);
        expect(b.started.filter((s) => s.do === 'capture')).toHaveLength(0);
        expect(b.items()).toHaveLength(0);
      });
    });
  }

  const limited = (seconds: number): FakeAnswer => spec.limit?.(seconds) ?? answerJson({}, 429, { 'retry-after': String(seconds) });

  async function cleanRequests(b: Bench<W>): Promise<number> {
    const k = await b.connect();
    await b.runToEnd(k.id);
    return b.requests.length;
  }
}

async function runWhileMore<W extends World>(b: Bench<W>, id: string): Promise<RunResult> {
  let r = await b.run(id);
  for (let i = 0; (r.state === 'more' || r.state === 'pause') && i < 100; i++) {
    b.pass(3_600_000);
    r = await b.run(id);
  }
  return r;
}

/** At most `most` numbers from 0 to n - 1, spread evenly. */
function spread(n: number, most: number): number[] {
  if (n <= most) return Array.from({ length: n }, (_x, i) => i);
  return [...new Set(Array.from({ length: most }, (_x, i) => Math.round((i * (n - 1)) / (most - 1))))];
}

// --- Readers -------------------------------------------------------------------------------------------------------------

/** A file for a reader, out of bytes. */
export function madeUpFile(name: string, data: Uint8Array | string, modified?: string): InFile {
  const bytes = toBytes(data);
  return {
    name,
    size: bytes.length,
    modified,
    bytes: async () => bytes,
    stream: async () =>
      (async function* () {
        for (let i = 0; i < bytes.length; i += 1000) yield bytes.subarray(i, i + 1000);
      })(),
    random: inMemory(bytes),
  };
}

export interface ReaderSpec {
  readonly reader: Reader;
  readonly files: readonly InFile[];
  /** `sourceId`s, or how many items are in the files if the numbers are made from the content. */
  readonly items: readonly string[] | number;
  /** A file of another kind that the reader must not take for its own. */
  readonly foreign: InFile;
  /** The same files cut short or spoiled: has to end with a Problem of the kind "format", or with fewer items. */
  readonly broken?: readonly InFile[];
  readonly attachment: { readonly name: string; readonly data: Uint8Array | string } | None;
  readonly ctx?: Partial<Pick<ReadCtx, 'account' | 'own' | 'mapping' | 'timeZone' | 'final' | 'openReports' | 'googleCopies'>> & { readonly mapping?: Mapping };
  readonly look?: (items: readonly Captured[]) => void;
}

export function readerCtx(o: ReaderSpec['ctx'] = {}): ReadCtx & { readonly waiting: string[] } {
  const waiting: string[] = [];
  return { account: 'pat@example.com', own: ['pat@example.com', '+15555550100'], timeZone: 'America/New_York', final: true, ...o, now: () => new Date('2026-03-02T12:00:00Z'), wait: (f) => void waiting.push(f.name), log: () => undefined, waiting };
}

export async function readAll(reader: Reader, files: readonly InFile[], o?: ReaderSpec['ctx']): Promise<Captured[]> {
  const out: Captured[] = [];
  for await (const c of reader.read(readerCtx(o), files)) out.push(c);
  return out;
}

/** The checks every reader has to pass. */
export function describeReader(spec: ReaderSpec): void {
  const { reader } = spec;
  const start = async (f: InFile) => (await f.bytes()).subarray(0, 4096);
  describe(`${reader.name}: what every reader does`, () => {
    it('knows its files and leaves others alone', async () => {
      const looks = await Promise.all(spec.files.map(async (f) => (await reader.look(f, await start(f))).sure));
      expect(Math.max(...looks)).toBeGreaterThan(50);
      expect((await reader.look(spec.foreign, await start(spec.foreign))).sure).toBeLessThan(50);
    });
    it('reads every item, the same way each time', async () => {
      const a = await readAll(reader, spec.files, spec.ctx);
      if (typeof spec.items === 'number') expect(a).toHaveLength(spec.items);
      else expect(counted(a.map((i) => i.sourceId))).toEqual(counted(spec.items));
      const b = await readAll(reader, spec.files, spec.ctx);
      const ids = (l: Captured[]) => l.map((i) => `${i.account} ${i.sourceId} ${i.version ?? ''}`);
      expect(ids(b)).toEqual(ids(a));
      expect(new Set(ids(a)).size, 'two items have the same number').toBe(a.length);
      spec.look?.(a);
    });
    const attachment = spec.attachment;
    it(isNone(attachment) ? `has no attachments: ${attachment.none}` : 'gives an attachment byte for byte', async () => {
      if (isNone(attachment)) return void expect(attachment.none.length).toBeGreaterThan(5);
      const all = (await readAll(reader, spec.files, spec.ctx)).flatMap((i) => i.attachments ?? []);
      const found = all.find((a) => a.name === attachment.name);
      expect(found, `attachments: ${all.map((a) => a.name).join(', ')}`).toBeTruthy();
      const { collect } = await import('./store/memory.js');
      expect(sha256(await collect(typeof found!.data === 'function' ? await found!.data() : found!.data))).toBe(sha256(attachment.data));
    });
    if (spec.broken) {
      it('says so when a file is damaged', async () => {
        const good = (await readAll(reader, spec.files, spec.ctx)).length;
        let got = 0;
        let kind = '';
        try {
          for await (const _c of reader.read(readerCtx(spec.ctx), spec.broken!)) got += 1;
        } catch (err) {
          kind = (err as { kind?: string }).kind ?? `not a Problem: ${(err as Error).stack}`;
        }
        if (kind) expect(kind).toBe('format');
        else expect(got).toBeLessThan(good);
      });
    }
  });
}

/** Reads a file of the test's own fixtures folder. */
export const fixture = (folder: string, name: string): Buffer => readFileSync(path.join(folder, 'fixtures', name));
export const fixtureJson = <T = any>(folder: string, name: string): T => JSON.parse(fixture(folder, name).toString('utf8')) as T;
export const fixtures = (folder: string): string[] => readdirSync(path.join(folder, 'fixtures'));
