import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import connector from './index.js';

type Rec = Record<string, any>;
const WORKSPACE = '9f1c2e3a-0b1d-4c2e-8a3f-1122334455aa';
const KEY = 'made-up-admin-key';
const DAY = 86_400_000;

/** Made-up log files. As with the real service, the file at the border of a page is named twice. */
class Logs implements World {
  now = new Date(0);
  records = fixtureJson<Rec[]>(import.meta.dirname, 'log.json');
  files: Array<{ id: string; end: string; text: string }> = [];
  /** Pages as large as they are asked for. */
  real = false;
  /** The answer when no kind of logs is named. */
  otherLogs: FakeAnswer | undefined;

  constructor() {
    const [a, b, c] = this.records;
    this.files.push({ id: 'file-0', end: '2026-01-05T09:00:00.000000Z', text: JSON.stringify({ ...a, event_id: 'event-0', message: { ...a.message, id: 'too-old' } }) });
    this.files.push({ id: 'file-1', end: '2026-02-10T09:00:00.000000Z', text: `${JSON.stringify(a)}\n${JSON.stringify({ ...a, type: 'AUTH_LOG', message: undefined })}\n` });
    this.files.push({ id: 'file-2', end: '2026-02-10T10:00:00.000000Z', text: JSON.stringify(b) });
    // The same record in a second file.
    this.files.push({ id: 'file-3', end: '2026-02-12T11:00:00.000000Z', text: `${JSON.stringify(b)}\n${JSON.stringify(c)}\n` });
  }

  add(id: string, value: string): string {
    const n = this.files.length;
    const record = { ...this.records[0], event_id: `event-new-${n}`, timestamp: this.now.toISOString(), message: { ...this.records[0].message, id, created_at: this.now.toISOString(), content: { type: 'text', value } } };
    this.files.push({ id: `file-new-${n}`, end: this.now.toISOString(), text: `${JSON.stringify(record)}\n` });
    return id;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.url.host !== 'api.chatgpt.com') return undefined;
    if (r.headers.authorization !== `Bearer ${KEY}`) return answerJson({ error: { message: 'Invalid key' } }, 401);
    const base = `/v1/compliance/workspaces/${WORKSPACE}/logs`;
    if (r.path === base) {
      if (this.otherLogs && r.query.event_type === undefined) return this.otherLogs;
      expect(r.query.event_type ?? 'CONVERSATION_MESSAGE').toBe('CONVERSATION_MESSAGE');
      const kept = this.files.filter((f) => Date.parse(f.end) > this.now.getTime() - 30 * DAY);
      const all = kept.filter((f) => Date.parse(f.end) >= Date.parse(r.query.after)).sort((a, b) => Date.parse(a.end) - Date.parse(b.end));
      const page = all.slice(0, Math.min(this.real ? 100 : 2, Number(r.query.limit)));
      return answerJson({ object: 'list', data: page.map((f) => ({ id: f.id, end_time: f.end })), has_more: all.length > page.length, last_end_time: page.at(-1)?.end ?? null });
    }
    const f = this.files.find((x) => r.path === `${base}/${x.id}`);
    return f ? answerFile(f.text, 'application/jsonl') : answerJson({}, 404);
  }
}

const spec: ConnectorSpec<Logs> = {
  connector,
  fields: { workspace: WORKSPACE, key: KEY },
  world: () => new Logs(),
  items: ['message-1', 'message-2', 'message-3'],
  real: () => {
    const world = new Logs();
    world.real = true;
    const line = (id: string) => JSON.stringify({ ...world.records[0], message: { ...world.records[0].message, id } });
    for (let i = 0; i < 230; i++) world.files.push({ id: `file-r${i}`, end: new Date(Date.parse('2026-02-13T00:00:00Z') + i * 60_000).toISOString(), text: Array.from({ length: i === 100 ? 4000 : 2 }, (_, n) => line(`r${i}n${n}`)).join('\n') });
    return { world, items: 3 + 229 * 2 + 4000 };
  },
  addNew: (w) => w.add(`message-new-${w.files.length}`, 'And in April?'),
  edit: (w) => w.add('message-1', 'What should I plant in May?'),
  remove: { none: 'The logs don\'t report deletions.' },
  attachment: { none: 'The logs hold words only.' },
  look: (items) => {
    expect(items.get('message-1')).toMatchObject({ account: spec.world().records[0].actor.user_id, direction: 'out', sender: { address: 'pat@example.com' }, recipients: [{ name: 'ChatGPT' }], text: 'What should I plant in March?', conversation: { id: 'conversation-1', name: 'Garden plan' }, extra: { app: 'desktop_web' } });
    expect(items.get('message-2')).toMatchObject({ direction: 'in', sender: { name: 'ChatGPT' }, text: 'Peas and spinach.', extra: { model: 'gpt-5-5', tools: 'browser', sources: 'https://garden.example.com/march' } });
    expect(items.get('message-3')).toMatchObject({ sender: { address: 'kim@example.com' }, text: '(No words)', title: 'Chat with ChatGPT', extra: { temporary: 'yes' } });
  },
};
describeConnector(import.meta.dirname, spec);

it('reads each file once, also when the list names it again', async () => {
  const b = new Bench(spec, new Logs());
  const k = await b.connect();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  const read = b.requests.filter((r) => /logs\/file-/.test(r));
  expect(read).toHaveLength(3);
});

it('says at the test when there are logs, but none of messages', async () => {
  const w = new Logs();
  w.files = [];
  const b = new Bench(spec, w);
  const k = await b.connect();
  w.otherLogs = answerJson({ object: 'list', data: [{ id: 'file-x', end_time: '2026-03-01T00:00:00Z' }], has_more: false });
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: expect.stringContaining('but none of messages') });
  for (const none of [answerJson({ object: 'list', data: [], has_more: false }), answerJson({}, 403), answerJson({}, 400)]) {
    w.otherLogs = none;
    expect(await b.test(k.id)).toMatchObject({ ok: true, message: 'The key works, but there are no messages of the last 7 days.' });
  }
});

it('never says at the test that all is well when the second question finds a wrong key or a busy service', async () => {
  const w = new Logs();
  w.files = [];
  const b = new Bench(spec, w);
  const k = await b.connect();
  w.otherLogs = answerJson({}, 401);
  expect(await b.test(k.id)).toMatchObject({ ok: false });
  w.otherLogs = answerJson({}, 429, { 'retry-after': '600' });
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: 'The service is busy at the moment. Try again in a few minutes.' });
});

it('finds a file that shows up late', async () => {
  const b = new Bench(spec, new Logs());
  const k = await b.connect();
  b.world.add('message-a', 'One');
  await b.runToEnd(k.id);
  b.world.add('message-b', 'Two');
  b.world.files.at(-1)!.end = new Date(Date.parse(b.world.files.at(-2)!.end) - 60_000).toISOString();
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().some((i) => i.sourceId === 'message-b')).toBe(true);
});

it('reads a half file again instead of leaving something out', async () => {
  const b = new Bench(spec, new Logs());
  const k = await b.connect();
  const whole = b.world.files[3].text;
  b.world.files[3].text = whole.slice(0, -40);
  const r = await b.run(k.id);
  expect(r.state).not.toBe('done');
  b.world.files[3].text = whole;
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(['message-1', 'message-2', 'message-3']);
});

it('takes a file that always ends in the middle as it is, after a few tries', async () => {
  const b = new Bench(spec, new Logs());
  const k = await b.connect();
  b.world.files[2].text = `${b.world.files[2].text}\n{"half a li`;
  for (let i = 0; i < 5; i++) {
    await b.run(k.id);
    b.pass(7_200_000);
  }
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(['file-2 line 2', 'message-1', 'message-2', 'message-3']);
  expect((await b.connection(k.id)).lastError).toBeUndefined();
});

it('goes on in the middle of a very long file', async () => {
  const b = new Bench(spec, new Logs());
  const k = await b.connect();
  const [record] = b.world.records;
  b.world.files[1].text = Array.from({ length: 1200 }, (_, n) => JSON.stringify({ ...record, message: { ...record.message, id: `long${n}` } })).join('\n');
  // The place in the table after a run that was broken off.
  const places: Array<{ at?: { file: string; line: number } }> = [];
  const put = b.table.put.bind(b.table);
  b.table.put = (async (...args: Parameters<typeof put>) => {
    const row = args[0] as { sk?: string; json?: string };
    if (row.sk === 'CURSOR' && row.json) places.push(JSON.parse(row.json) as (typeof places)[number]);
    return put(...args);
  }) as typeof put;
  await b.runToEnd(k.id);
  expect(places.map((p) => p.at?.line).filter(Boolean)).toEqual([500, 1000]);
  expect(b.items().filter((i) => i.sourceId.startsWith('long'))).toHaveLength(1200);
});

it('keeps a line that can\'t be read as an item of its own, and without its words when only chosen people are copied', async () => {
  const b = new Bench(spec, new Logs());
  const k = await b.connect();
  b.world.files[2].text = `{"broken words\n${b.world.files[2].text}\n`;
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(4);
  const bad = b.items().find((i) => i.sourceId === 'file-2 line 1')!;
  expect(bad).toMatchObject({ account: WORKSPACE, title: expect.stringContaining('can\'t be read'), extra: { incomplete: true } });
  expect(Buffer.from(b.file(bad, 'line.txt')!).toString()).toBe('{"broken words');
  const some = new Bench(spec, new Logs());
  const j = await some.connect({ ...spec.fields, people: 'pat@example.com' });
  some.world.files[2].text = `{"broken words\n${some.world.files[2].text}\n`;
  await some.runToEnd(j.id);
  expect(some.items().map((i) => i.sourceId)).toContain('file-2 line 1');
  expect(some.everythingWritten()).not.toContain('broken words');
  expect(b.logs.join('')).toContain('"lines":1');
  expect(b.logs.join('')).not.toContain('broken words');
});

it('copies only chosen people', async () => {
  const b = new Bench(spec, new Logs());
  const k = await b.connect({ ...spec.fields, people: 'KIM@example.com' });
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toEqual(['message-3']);
});

it('says what a key or a workspace ID lacks', async () => {
  const b = new Bench(spec, new Logs());
  const k = await b.connect();
  b.disturb = () => answerJson({}, 403);
  expect((await b.test(k.id)).message).toMatch(/Conversation messages/);
  b.disturb = () => answerJson({}, 404);
  expect((await b.test(k.id)).message).toMatch(/workspace ID/);
  await expect(b.connect({ ...spec.fields, workspace: 'My company' })).rejects.toThrow();
});
