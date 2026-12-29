import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector from './index.js';

type Row = Record<string, any>;
const HOST = 'garden.zendesk.com';
const FILES: Record<string, string> = { [`${HOST}/attachments/token/abc/`]: 'a made-up picture 1', 'recordings.example.com/calls/CA1': 'made-up sound' };

/** A made-up Zendesk. Two tickets and two comments a page; with `real` as many as are asked for, as at Zendesk. */
class Zendesk implements World {
  now = new Date(0);
  data = fixtureJson<{ users: Row[]; tickets: Row[]; comments: Row[] }>(import.meta.dirname, 'world.json');
  fileStatus = 200;
  /** What the server of the telephone company answers. */
  phoneStatus = 200;
  real = false;
  /** Marks of pages that are no longer good. */
  marks = 'a';
  /** The rights that are ticked at the OAuth client, and those of the token it gave last. */
  allowed = ['tickets:read', 'users:read', 'ticket_attachments:read'];
  private scopes: string[] = [];
  /** Comments of these tickets can't be read. */
  broken = new Map<number, number>();
  private n = 500;

  private touch(id: number): void {
    const i = this.data.tickets.findIndex((t) => t.id === id);
    const [t] = this.data.tickets.splice(i, 1);
    Object.assign(t, { updated_at: this.now.toISOString(), generated_timestamp: Math.floor(this.now.getTime() / 1000) });
    this.data.tickets.push(t);
  }
  reply(ticket: number, text = 'One more thing.'): string {
    const c = { ...structuredClone(this.data.comments[1]), id: ++this.n, ticket, body: text, html_body: `<p>${text}</p>`, plain_body: text, created_at: this.now.toISOString() };
    this.data.comments.push(c);
    this.touch(ticket);
    return `comment ${c.id}`;
  }
  change(comment: number, set: Row): string {
    const c = this.data.comments.find((x) => x.id === comment)!;
    Object.assign(c, set);
    this.touch(c.ticket);
    return `comment ${comment}`;
  }
  drop(ticket: number): string {
    this.data.tickets.find((t) => t.id === ticket)!.status = 'deleted';
    this.touch(ticket);
    return `ticket ${ticket}`;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.at === `${HOST}/oauth/tokens`) {
      if (r.json?.expires_in < 300 || r.json?.expires_in > 172_800 || r.headers['content-type'] !== 'application/json') return answerJson({ error: 'invalid_request' }, 400);
      const good = r.method === 'POST' && r.json?.client_secret === 'made-up-secret-1' && r.json.client_id === 'archive' && r.json.grant_type === 'client_credentials';
      if (!good) return answerJson({ error: 'invalid_client' }, 401);
      this.scopes = String(r.json?.scope).split(' ');
      if (this.scopes.some((s) => !this.allowed.includes(s))) return answerJson({ error: 'invalid_scope' }, 400);
      return answerJson({ access_token: 'zendesk-token-1', token_type: 'bearer', scope: this.scopes.join(' ') });
    }
    const file = FILES[r.at];
    if (file) {
      const own = r.url.host === HOST;
      if (own !== (r.headers.authorization === 'Bearer zendesk-token-1')) throw new Error('The key went to the wrong place.');
      const status = !own ? this.phoneStatus : this.scopes.includes('ticket_attachments:read') ? this.fileStatus : 403;
      return status === 200 ? answerFile(file) : answerJson({}, status);
    }
    if (r.url.host !== HOST || r.method !== 'GET') return answerJson({}, 500);
    if (r.headers.authorization !== 'Bearer zendesk-token-1') return answerJson({ error: 'invalid_token' }, 401);
    if (r.path === '/api/v2/users/me') return answerJson({ user: this.data.users[1] });
    if (r.path === '/api/v2/incremental/tickets/cursor') {
      if (r.query.cursor && r.query.cursor[0] !== this.marks) return answerJson({ error: 'InvalidPaginationParameter' }, 400);
      const minuteAgo = this.now.getTime() / 1000 - 60;
      // A mark names the last ticket that was given, so a ticket that changes meanwhile and moves to the end moves no page.
      const [from, after] = r.query.cursor ? r.query.cursor.slice(1).split('-').map(Number) : [Number(r.query.start_time), 0];
      const all = this.data.tickets.filter((t) => (t.generated_timestamp > from || (t.generated_timestamp === from && t.id > after)) && t.generated_timestamp <= minuteAgo).sort((a, b) => a.generated_timestamp - b.generated_timestamp || a.id - b.id);
      const size = this.real ? Math.min(Number(r.query.per_page ?? 1000), 1000) : 2;
      const tickets = all.slice(0, size);
      const last = tickets.at(-1);
      return answerJson({ tickets, users: this.data.users, after_cursor: `${this.marks}${last?.generated_timestamp ?? from}-${last?.id ?? after}`, before_cursor: null, end_of_stream: size >= all.length });
    }
    const one = /^\/api\/v2\/tickets\/(\d+)(\/comments)?$/.exec(r.path)!;
    const id = Number(one[1]);
    const ticket = this.data.tickets.find((t) => t.id === id);
    if (!ticket || ticket.status === 'deleted') return answerJson({ error: 'RecordNotFound' }, 404);
    if (!one[2]) return answerJson({ ticket });
    if (this.broken.has(id)) return answerJson({}, this.broken.get(id));
    const all = this.data.comments.filter((c) => c.ticket === id);
    const from = Number(r.query['page[after]'] ?? 0);
    const size = this.real ? Math.min(Number(r.query['page[size]'] ?? 100), 100) : 2;
    return answerJson({ comments: all.slice(from, from + size).map(({ ticket: _t, ...c }) => c), users: this.data.users, meta: { has_more: from + size < all.length, after_cursor: String(from + size) }, links: {} });
  }
}

/** 180 tickets with a reply each. Every second one has a file. */
function large(): Zendesk {
  const w = new Zendesk();
  w.real = true;
  const [first, second] = w.data.comments;
  const ticket = w.data.tickets.find((t) => t.id === 1)!;
  const start = Date.parse('2026-01-20T00:00:00Z');
  w.data.tickets = [];
  w.data.comments = [];
  for (let i = 0; i < 180; i++) {
    const at = new Date(start + i * 3 * 3_600_000).toISOString();
    w.data.tickets.push({ ...ticket, id: 1000 + i, created_at: at, updated_at: at, generated_timestamp: Date.parse(at) / 1000 });
    w.data.comments.push({ ...(i % 2 ? first : second), id: 5000 + i, ticket: 1000 + i, created_at: at });
  }
  return w;
}

const spec: ConnectorSpec<Zendesk> = {
  connector,
  fields: { address: `https://${HOST}/agent/dashboard`, clientId: 'archive', clientSecret: 'made-up-secret-1' },
  world: () => new Zendesk(),
  items: ['ticket 1', 'ticket 2', 'ticket 3', 'comment 101', 'comment 102', 'comment 103', 'comment 201', 'comment 301'],
  addNew: (w) => w.reply(1),
  edit: (w) => w.change(102, { html_body: '<p>We come on ▇▇▇▇.</p>', plain_body: 'We come on ▇▇▇▇.' }),
  remove: (w) => w.drop(2),
  attachment: { item: 'comment 101', name: 'fence.png', data: 'a made-up picture 1' },
  real: () => ({ world: large(), items: 360 }),
  look: (items) => {
    expect(items.get('comment 101')).toMatchObject({ account: 'garden', direction: 'in', text: 'The fence is broken.', sender: { name: 'Kim Example', address: 'kim@example.com' }, conversation: { id: '1', name: 'Broken fence' } });
    expect(items.get('comment 102')).toMatchObject({ direction: 'out', recipients: [{ name: 'Kim Example', address: 'kim@example.com' }] });
    expect(items.get('comment 103')).toMatchObject({ direction: 'internal' });
    expect(items.get('comment 201')).toMatchObject({ kind: 'call', extra: { seconds: 42 } });
    expect(items.get('comment 201')!.text).toContain('Hello, this is Kim.');
    expect(items.get('comment 201')!.files.map((f) => f.name)).toEqual(['comment.json', 'recording.mp3']);
    expect(items.get('ticket 1')!.text).toContain('Status: open');
  },
};
describeConnector(import.meta.dirname, spec);
describeBadFile('a file', spec, { is: (r) => r.at === `${HOST}/attachments/token/abc/` });
describeBadFile('a recording on another server', spec, { is: (r) => r.url.host === 'recordings.example.com', item: 'comment 201', name: 'recording.mp3', data: 'made-up sound' });

async function begin(set?: (w: Zendesk) => void) {
  const world = new Zendesk();
  set?.(world);
  const b = new Bench(spec, world);
  const { id } = await b.connect();
  const of = (sourceId: string) => b.items().filter((i) => i.sourceId === sourceId).sort((x, y) => x.versionNumber - y.versionNumber);
  return { b, id, world, of };
}

it('goes on when the mark of a page ran out', async () => {
  const { b, id, world } = await begin();
  b.requestMs = 6000;
  for (let i = 0; i < 40 && !world.data.tickets.every((t) => t.status === 'deleted' || b.items().some((x) => x.sourceId === `ticket ${t.id}`)); i++) {
    expect((await b.run(id, 60_000)).state).toBe('more');
    world.marks = world.marks === 'a' ? 'b' : 'a';
  }
  b.requestMs = 40;
  await b.runToEnd(id);
  expect(b.items()).toHaveLength(8);
});

it('keeps the tickets when the comments of one can\'t be read, and gets them later', async () => {
  const { b, id, world, of } = await begin((w) => w.broken.set(1, 500));
  expect(await b.run(id)).toMatchObject({ state: 'done', parts: 1 });
  expect((await b.connection(id)).partError?.part).toBe('Ticket 1');
  expect(b.items()).toHaveLength(5);
  expect(of('ticket 1')).toHaveLength(1);
  world.broken.clear();
  b.pass(2 * 3_600_000);
  expect((await b.run(id)).state).toBe('done');
  expect(b.items()).toHaveLength(8);
});

it('copies everything behind a file on another server that refuses, for good or that can\'t be reached', async () => {
  const { b, id, of } = await begin((w) => (w.phoneStatus = 401));
  expect(await b.run(id)).toMatchObject({ state: 'done', parts: 0 });
  expect(b.items()).toHaveLength(8);
  expect(of('comment 201')[0].missing?.[0].reason).toContain('another server');

  const c = await begin();
  const ask = c.b.deps.fetch!;
  Object.assign(c.b.deps, { fetch: (u: string, i: RequestInit) => (u.includes('recordings.example.com') ? Promise.reject(new TypeError('fetch failed')) : ask(u, i)) });
  expect((await c.b.run(c.id)).state).toBe('done');
  expect(c.b.items()).toHaveLength(8);
  expect(c.of('comment 201')[0].missing?.[0].reason).toContain('can\'t be reached');
});

it('writes down a second deletion of a ticket that was restored', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  for (const status of ['deleted', 'open', 'deleted']) {
    b.pass(20 * 60_000);
    world.drop(2);
    world.data.tickets.at(-1)!.status = status;
    b.pass(20 * 60_000);
    await b.runToEnd(id);
  }
  expect(of('ticket 2').map((i) => i.kind).filter((k) => k === 'deletion')).toHaveLength(2);
});

it('says when a file is refused, keeps the reply, and never asks for a file with malware', async () => {
  const { b, id, world, of } = await begin((w) => (w.fileStatus = 403));
  Object.assign(world.data.comments[4].attachments, [{ id: 7, file_name: 'bad.exe', content_url: `https://${HOST}/attachments/token/bad/`, malware_scan_result: 'malware_found', malware_access_override: false, size: 3 }]);
  expect(await b.run(id)).toMatchObject({ state: 'done', parts: 1 });
  expect((await b.connection(id)).partError?.part).toBe('Some files');
  expect(b.items()).toHaveLength(8);
  expect(of('comment 301')[0].missing?.[0].reason).toContain('malware');
  world.fileStatus = 200;
  b.pass(2 * 3_600_000);
  expect((await b.run(id)).state).toBe('done');
  expect(of('comment 101').map((i) => i.files.length)).toEqual([1, 2]);
  expect(of('comment 301')).toHaveLength(1);
});

it('says which rights are missing when the OAuth client doesn\'t allow them', async () => {
  const { b, id } = await begin((w) => w.allowed.pop());
  await b.run(id);
  expect((await b.connection(id)).lastError).toMatchObject({ kind: 'permission', message: expect.stringContaining('choose under Scopes: tickets:read, users:read, ticket_attachments:read') });
});

it('keeps its name for the account when the address changes', async () => {
  const { b, id } = await begin();
  await b.runToEnd(id);
  expect(b.secrets.all.get(`connection/${id}`)!['keep.account']).toBe('garden');
});

it('keeps no address that opens a file without a sign-in, and still says which file it was', async () => {
  const { b, id, world, of } = await begin();
  const link = `https://${HOST}/attachments/token/abc/?name=fence.png`;
  Object.assign(world.data.comments[0], { html_body: `<p>The fence is broken. <img src="${link}"></p>`, plain_body: `The fence is broken. ${link}` });
  Object.assign(world.data.tickets.find((t) => t.id === 1)!, { description: `The fence is broken. ${link}` });
  await b.runToEnd(id);
  expect(b.requests.some((r) => r.includes('/attachments/token/abc/'))).toBe(true);
  expect(Buffer.from(b.file(of('comment 101')[0], 'comment.json')!).toString()).toContain('/attachments/token/.../');
  expect(b.everythingWritten()).not.toMatch(/token\/abc/);
});
