import { expect, it } from 'vitest';
import { breaking } from '../../core/careful/breaking.test-help.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector, { wordsOf } from './index.js';

type Row = Record<string, any>;
const ORG = '3074457345821141000';

/** A made-up Miro: two log entries and two boards a page; with `real` as many as are asked for, 1,000 and 50 at most. */
class Miro implements World {
  now = new Date(0);
  data = fixtureJson<{ logs: Row[]; boards: Row[] }>(import.meta.dirname, 'world.json');
  jobs = new Map<string, { boards: string[]; asked: number }>();
  /** So often a job is still being worked on. */
  slow = 0;
  broken = new Set<string>();
  noExport = false;
  real = false;
  /** Numbers of boards in the order in which they were opened, the last one first. */
  opened: string[] = [];
  marks = 'a';
  /** The list of boards ends after so many, with an empty page or with a refusal. */
  ends?: { after: number; refuses?: boolean };
  /** The logs go back so many days. */
  keeps = 400;
  /** What was said to Miro's AI, each with the time it was stored. */
  talks: Row[] = [];
  noTalks = false;
  private n = 5;

  add(actionType: string, like: number, set: Row = {}): string {
    const x: Row = { ...structuredClone(this.data.logs[like]), id: `log-${++this.n}`, actionType, actionTime: this.now.toISOString(), ...set };
    this.data.logs.push(x);
    return `${x.itemType} ${x.itemId}`;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.at === 'api.miro.com/v1/oauth/token') {
      const good = r.form.client_id === '3458764500000000001' && r.form.client_secret === 'made-up-secret-1' && r.form.grant_type === 'refresh_token' && r.form.refresh_token === 'refresh-1';
      return good ? answerJson({ access_token: 'miro-token-1', refresh_token: 'refresh-1', expires_in: 3599, token_type: 'bearer', scope: 'boards:read' }) : answerJson({ status: 401, code: 'invalidClient' }, 401);
    }
    if (r.url.host === 'files.example.com') {
      if (r.headers.authorization) throw new Error('The key went to the wrong place.');
      return answerFile(`made-up picture of ${r.path.slice(1)}`, 'application/pdf');
    }
    if (r.url.host !== 'api.miro.com') return answerJson({}, 500);
    if (r.headers.authorization !== 'Bearer miro-token-1') return answerJson({ status: 401, code: 'tokenNotProvided', message: 'No authorization token provided', type: 'error' }, 401);
    const q = r.query;
    if (r.path === '/v1/oauth-token') return answerJson({ type: 'oAuthToken', organization: { type: 'organization', name: 'Garden', id: ORG }, scopes: [] });
    if (r.path === '/v2/boards') {
      const from = Number(q.offset);
      const size = this.real ? Math.min(Number(q.limit ?? 20), 50) : 2;
      const list = [...this.data.boards];
      // Miro takes an order only together with a team or a project. Otherwise the board that was opened last comes first.
      list.sort((a, b) => (this.opened.includes(a.id) ? this.opened.indexOf(a.id) : 999) - (this.opened.includes(b.id) ? this.opened.indexOf(b.id) : 999));
      const last = this.ends?.after ?? list.length;
      if (this.ends?.refuses && from >= last) return answerJson({ status: 400, code: 'invalidParameters' }, 400);
      return answerJson({ data: list.slice(from, Math.min(from + size, last)), total: list.length, size, offset: from, limit: size });
    }
    if (r.path.startsWith('/v2/boards/')) {
      const b = this.data.boards.find((x) => x.id === decodeURIComponent(r.path.split('/')[3]));
      return b ? answerJson(b) : answerJson({ status: 403, code: 'forbidden' }, 403);
    }
    if (r.path === `/v2/orgs/${ORG}/content-logs/items`) {
      if (this.now.getTime() - Date.parse(q.from) > this.keeps * 86_400_000) return answerJson({ status: 400, code: 'invalidParameters' }, 400);
      if (q.cursor && q.cursor[0] !== this.marks) return answerJson({ status: 400, code: 'invalidParameters' }, 400);
      const inside = this.data.logs.filter((x) => x.actionTime >= q.from && x.actionTime <= q.to).sort((a, b) => a.actionTime.localeCompare(b.actionTime));
      const from = q.cursor ? Number(q.cursor.slice(1)) : 0;
      const size = this.real ? Math.min(Number(q.limit ?? 100), 1000) : 2;
      return answerJson({ limit: size, size, data: inside.slice(from, from + size), ...(from + size < inside.length ? { cursor: `${this.marks}${from + size}` } : {}), type: 'cursor-list' });
    }
    if (r.path === `/v2/orgs/${ORG}/ai-interaction-logs`) {
      if (this.noTalks) return answerJson({ status: 403, code: 'forbiddenAccess' }, 403);
      if (Date.parse(q.to) - Date.parse(q.from) > 28 * 86_400_000 || this.now.getTime() - Date.parse(q.from) > this.keeps * 86_400_000) return answerJson({ status: 400, code: 'invalidParameters' }, 400);
      const inside = this.talks.filter((x) => x.storedAt >= q.from && x.storedAt <= q.to);
      const from = Number(q.cursor || 0);
      return answerJson({ limit: 2, size: 2, data: inside.slice(from, from + 2), cursor: from + 2 < inside.length ? String(from + 2) : '', type: 'cursor-list' });
    }
    const [, id, what] = /^\/v2\/orgs\/\d+\/boards\/export\/jobs(?:\/([\w-]+))?(?:\/(\w+))?$/.exec(r.path) ?? [];
    if (r.method === 'POST' && r.path.endsWith('/jobs')) {
      if (this.noExport) return answerJson({ status: 403, code: 'forbidden' }, 403);
      if (!this.jobs.has(q.request_id)) this.jobs.set(q.request_id, { boards: (r.json as { boardIds: string[] }).boardIds, asked: 0 });
      return answerJson({ jobId: q.request_id });
    }
    const job = this.jobs.get(id);
    if (!job) return answerJson({ status: 404 }, 404);
    if (!what) return answerJson({ jobStatus: ++job.asked > this.slow ? 'FINISHED' : 'IN_PROGRESS' });
    return answerJson({ jobId: id, results: job.boards.map((b) => (this.broken.has(b) ? { boardId: b, status: 'ERROR', errorMessage: 'Too large' } : { boardId: b, status: 'SUCCESS', exportLink: `https://files.example.com/${b.slice(4, -1)}.pdf?X-Amz-Signature=made-up` })) });
  }
}

/** 1,300 changes and 120 boards. */
function large(): Miro {
  const w = new Miro();
  w.real = true;
  const [log] = w.data.logs;
  const [board] = w.data.boards;
  w.data.logs = Array.from({ length: 1300 }, (_x, i) => ({ ...log, id: `many-${i}`, itemId: `9${i}`, actionTime: new Date(Date.parse('2026-02-20T00:00:00Z') + i * 60_000).toISOString() }));
  w.data.boards = Array.from({ length: 120 }, (_x, i) => ({ ...board, id: i ? `uXjVmany${i}=` : board.id, createdAt: new Date(Date.parse('2025-02-20T00:00:00Z') + i * 60_000).toISOString() }));
  return w;
}

const spec: ConnectorSpec<Miro> = {
  connector,
  fields: { clientId: '3458764500000000001', clientSecret: 'made-up-secret-1' },
  keep: { 'sign-in': JSON.stringify({ refresh: 'refresh-1' }) },
  world: () => new Miro(),
  items: ['widget 345001', 'comment_thread 345002', 'comment_message 345003', 'widget 345004', 'board uXjVboard1=', 'board uXjVboard2=', 'board uXjVboard3='],
  addNew: (w) => w.add('create', 0, { itemId: '345100' }),
  edit: (w) => w.add('update', 2, { state: { text: 'Which kind of tree?' } }),
  remove: (w) => w.add('delete', 0),
  attachment: { item: 'board uXjVboard2=', name: 'board.pdf', data: 'made-up picture of board2.pdf' },
  real: () => ({ world: large(), items: 1420 }),
  look: (items) => {
    expect(items.get('comment_message 345003')).toMatchObject({ kind: 'message', account: ORG, text: 'Which kind?', sender: { name: 'Kim Example', address: 'kim@example.com' }, conversation: { id: 'uXjVboard1=', name: 'Garden plan' }, extra: { belongsTo: '345002' } });
    expect(items.get('widget 345004')).toMatchObject({ kind: 'post', extra: { withAi: true }, conversation: { id: 'uXjVprivate=' } });
  },
};
describeConnector(import.meta.dirname, spec);
describeBadFile('the file of a board', spec, { is: (r) => r.at === 'files.example.com/board1.pdf', items: spec.items.filter((i) => i !== 'board uXjVboard1='), item: 'board uXjVboard1=', name: 'board.pdf', data: 'made-up picture of board1.pdf' });

async function begin(set?: (w: Miro) => void, fields: Record<string, string> = {}) {
  const world = new Miro();
  set?.(world);
  const b = new Bench({ ...spec, fields: { ...spec.fields, ...fields } }, world);
  const { id } = await b.connect();
  const of = (sourceId: string) => b.items().filter((i) => i.sourceId === sourceId).sort((x, y) => x.versionNumber - y.versionNumber);
  return { b, id, world, of };
}

it('waits for the files of boards over several runs, and asks for each job once', async () => {
  const { b, id, world, of } = await begin((w) => void (w.slow = 2));
  await b.runToEnd(id);
  expect(b.items().filter((i) => i.kind === 'file')).toHaveLength(0);
  for (let i = 0; i < 6; i++) {
    b.pass(15 * 60_000);
    await b.runToEnd(id);
  }
  expect(b.items().filter((i) => i.kind === 'file')).toHaveLength(3);
  expect(world.jobs.size).toBe(2);
  world.data.boards[1].modifiedAt = world.now.toISOString();
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(world.jobs.size, 'boards are looked at once a day').toBe(2);
  world.slow = 0;
  b.pass(24 * 3_600_000);
  await b.runToEnd(id);
  expect(of('board uXjVboard2=')).toHaveLength(2);
  expect(world.jobs.size).toBe(3);
});

it('copies the changes when boards can\'t be made into files, and the other boards when one fails', async () => {
  const one = await begin((w) => void (w.noExport = true));
  expect(await one.b.run(one.id)).toMatchObject({ state: 'done', parts: 1 });
  expect((await one.b.connection(one.id)).partError?.message).toMatch(/^Whole boards: Miro doesn't allow this/);
  expect(one.b.items()).toHaveLength(4);

  const two = await begin((w) => void w.broken.add('uXjVboard1='));
  expect(await two.b.run(two.id)).toMatchObject({ state: 'done', parts: 1 });
  expect((await two.b.connection(two.id)).partError?.message).toMatch(/^The board Garden plan: Miro made no file of it: Too large/);
  expect(two.b.items()).toHaveLength(6);
  two.world.broken.clear();
  two.b.pass(25 * 3_600_000);
  expect((await two.b.run(two.id)).state).toBe('done');
  expect(two.of('board uXjVboard1=')).toHaveLength(1);
});

it('copies the other boards when the file of one breaks off in the middle each time, and says so until it comes', async () => {
  const { b, id, world, of } = await begin();
  const file = breaking(b, (path) => path === '/board1.pdf');
  for (let hour = 0; hour < 5 * 24; hour++) {
    expect((await b.run(id)).state).toBe('done');
    const { partError, lastError } = await b.connection(id);
    expect(lastError).toBeUndefined();
    expect(partError?.message).toMatch(/Garden plan: The connection broke off each time/);
    b.pass(3_600_000);
  }
  // Once a day, three tries each time.
  expect(file.times).toBe(5 * 3);
  expect([1, 2, 3].map((n) => of(`board uXjVboard${n}=`).length)).toEqual([0, 1, 1]);
  expect(b.mails.filter((m) => /doesn't work/.test(m.subject))).toEqual([]);
  // A board behind it that changes in the meantime is copied in its new state too.
  world.data.boards[2].modifiedAt = world.now.toISOString();
  file.when = () => false;
  b.pass(24 * 3_600_000);
  await b.runToEnd(id);
  expect([1, 2, 3].map((n) => of(`board uXjVboard${n}=`).length)).toEqual([1, 1, 2]);
  expect(of('board uXjVboard1=')[0].missing ?? []).toEqual([]);
  expect((await b.connection(id)).partError).toBeUndefined();
});

it('stops when a file breaks off because the whole of Miro is away', async () => {
  const { b, id, world, of } = await begin();
  const file = breaking(b, (path) => path === '/board1.pdf');
  const answer = world.answer.bind(world);
  world.answer = (r) => (file.times && r.url.host === 'api.miro.com' ? answerJson({}, 503) : answer(r));
  expect((await b.run(id)).state).toBe('failed');
  world.answer = answer;
  file.when = () => false;
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(of('board uXjVboard1=')).toHaveLength(1);
});

it('says for one part only that it doesn\'t work, as long as the logs are read well', async () => {
  const { b, id } = await begin((w) => void (w.noExport = true));
  for (let i = 0; i < 24; i++) {
    expect((await b.run(id)).state).toBe('done');
    b.pass(3_600_000);
  }
  expect((await b.connection(id)).partError?.part).toBe('Whole boards');
  expect(b.mails.filter((m) => /doesn't work|works again/i.test(m.subject))).toEqual([]);
});

it('gives up a job that never ends, says so, and asks for a new one the next day', async () => {
  const { b, id, world } = await begin((w) => void (w.slow = Infinity));
  const told: string[] = [];
  for (let i = 0; i < 4 * 24; i++) {
    await b.runToEnd(id);
    const m = (await b.connection(id)).partError?.message;
    if (m) told.push(m);
    b.pass(3_600_000);
  }
  expect(told[0]).toContain('Miro didn\'t finish the files');
  expect(world.jobs.size).toBe(2);
  world.slow = 0;
  b.pass(24 * 3_600_000);
  await b.runToEnd(id);
  b.pass(24 * 3_600_000);
  await b.runToEnd(id);
  expect(b.items().filter((i) => i.kind === 'file')).toHaveLength(3);
});

it.each([['an empty page', false, ', although there are 3'], ['a refusal', true, '']])('says so when the list of boards ends too early, with %s', async (_what, refuses, count) => {
  const { b, id, world, of } = await begin((w) => void (w.ends = { after: 2, refuses }));
  // Once, as a remark: nobody can change it, and no other trouble may hide behind it.
  const notes = () => [...b.table.rows.values()].filter((r) => r.pk === `ERR#${id}`).map((r) => String(r.message));
  for (let i = 0; i < 80; i++) {
    await b.runToEnd(id);
    expect((await b.connection(id)).partError).toBeUndefined();
    b.pass(3_600_000);
  }
  expect(notes()).toEqual([expect.stringContaining(`Miro's list of boards ended after 2${count}. Miro gives out no more than 10,000 boards there.`)]);
  expect(b.mails).toEqual([]);
  expect(b.items().filter((i) => i.kind === 'file')).toHaveLength(2);
  world.ends = undefined;
  b.pass(24 * 3_600_000);
  await b.runToEnd(id);
  expect(of('board uXjVboard3=')).toHaveLength(1);
  // When it ends too early once more, that is told again.
  world.ends = { after: 2, refuses };
  for (let i = 0; i < 2; i++) {
    b.pass(24 * 3_600_000);
    await b.runToEnd(id);
  }
  expect(notes()).toHaveLength(2);
});

it.each([30, 90, 180, 365])('copies all logs that Miro has when it keeps them for %i days', async (keeps) => {
  const { b, id, world } = await begin((w) => {
    w.keeps = keeps;
    w.now = new Date('2026-03-02T12:00:00Z');
    for (let day = 1; day < keeps; day += 10) for (const hour of [1, 2, 3]) w.data.logs.push({ ...w.data.logs[0], id: `old-${day}-${hour}`, itemId: `7${day}${hour}`, actionTime: new Date(w.now.getTime() - day * 86_400_000 - hour * 3_600_000).toISOString() });
  }, { boards: 'no' });
  await b.runToEnd(id);
  expect(b.items()).toHaveLength(world.data.logs.length);
  // After a pause that was longer than the logs are kept, everything that is still there is copied.
  b.pass((keeps + 5) * 86_400_000);
  const fresh = world.add('create', 0, { itemId: '345777', actionTime: new Date(world.now.getTime() - 20 * 86_400_000).toISOString() });
  await b.runToEnd(id);
  expect(b.items().some((i) => i.sourceId === fresh)).toBe(true);
});

it.each([400, 90])('copies the talks with Miro\'s AI when that is chosen and its logs go back %i days', async (keeps) => {
  const step = (n: number, daysAgo: number, eventType: string, details: Row, more: Row = {}) => (w: Miro) =>
    void w.talks.push({ id: `t${n}`, createdAt: new Date(w.now.getTime() - daysAgo * 86_400_000).toISOString(), storedAt: new Date(w.now.getTime() - daysAgo * 86_400_000 + 2000).toISOString(), session: { id: 'talk-1' }, turnId: 'turn-1', surface: 'sidekicks', eventType, details, actor: { id: '99', type: 'user', name: 'Kim Example', email: 'kim@example.com' }, object: { id: 'uXjVboard1=', type: 'board', name: 'Garden plan' }, ...more });
  const { b, id, of, world } = await begin((w) => {
    w.now = new Date('2026-03-02T12:00:00Z');
    w.keeps = keeps;
    step(1, 80, 'input', { prompt: 'Which trees fit here?', messageId: 'm-1' })(w);
    step(2, 80, 'tool_invocation_response', { toolCallId: 'c-1', status: 'success', result: 'Apple and pe', truncated: true }, { tool: { name: 'find_trees' } })(w);
    step(3, 80, 'output', { content: [{ type: 'text', text: 'Apple and pear.' }] })(w);
    step(4, 2, 'input', { prompt: 'Thanks!' })(w);
  }, { boards: 'no', ai: 'yes' });
  await b.runToEnd(id);
  expect(b.items().filter((i) => i.sourceId.startsWith('ai ')).map((i) => i.sourceId).sort()).toEqual(['ai t1', 'ai t2', 'ai t3', 'ai t4']);
  expect(of('ai t1')[0]).toMatchObject({ title: 'Question to Miro\'s AI', text: 'Which trees fit here?', sender: { name: 'Kim Example', address: 'kim@example.com' }, recipients: [{ name: 'Miro AI' }], conversation: { id: 'talk-1', name: 'Miro AI on Garden plan' } });
  expect(of('ai t2')[0]).toMatchObject({ text: 'Apple and pe', extra: { tool: 'find_trees', incomplete: true } });
  expect(of('ai t3')[0]).toMatchObject({ title: 'Answer of Miro\'s AI', text: 'Apple and pear.', sender: { name: 'Miro AI' } });
  b.pass(3_600_000);
  step(5, 0, 'input', { prompt: 'One more.' })(world);
  b.pass(60_000);
  await b.runToEnd(id);
  expect(of('ai t5')).toHaveLength(1);
});

it('copies the changes when the talks with Miro\'s AI are refused, and doesn\'t ask for them unless it is chosen', async () => {
  const one = await begin((w) => void (w.noTalks = true), { boards: 'no', ai: 'yes' });
  expect(await one.b.run(one.id)).toMatchObject({ state: 'done', parts: 1 });
  expect((await one.b.connection(one.id)).partError?.message).toMatch(/^Talks with Miro's AI: Miro doesn't allow this/);
  expect(one.b.items()).toHaveLength(4);
  const two = await begin((w) => void (w.noTalks = true), { boards: 'no' });
  expect(await two.b.run(two.id)).toMatchObject({ state: 'done' });
  expect((await two.b.connection(two.id)).partError).toBeUndefined();
});

it('says so when Miro refuses the newest logs', async () => {
  const { b, id } = await begin((w) => void (w.keeps = -1), { boards: 'no' });
  expect((await b.run(id)).state).toBe('failed');
});

it('passes no board over when boards are opened while Miro makes the files', async () => {
  const { b, id, world, of } = await begin((w) => void (w.slow = 1));
  await b.runToEnd(id);
  // The last board of the list is opened: in the usual order of Miro it now comes first.
  world.opened = ['uXjVboard3='];
  for (let i = 0; i < 6; i++) {
    b.pass(15 * 60_000);
    await b.runToEnd(id);
  }
  expect(['uXjVboard1=', 'uXjVboard2=', 'uXjVboard3='].map((x) => of(`board ${x}`).length)).toEqual([1, 1, 1]);
});

it('goes on with a page mark that ran out', async () => {
  const { b, id, world } = await begin((w) => void (w.keeps = 31), { boards: 'no' });
  b.requestMs = 9000;
  for (let i = 0; i < 60 && (await b.run(id, 60_000)).state === 'more'; i++) world.marks = world.marks === 'a' ? 'b' : 'a';
  b.requestMs = 40;
  await b.runToEnd(id);
  expect(b.items()).toHaveLength(4);
  expect(world.jobs.size).toBe(0);
});

it('keeps every change of an item', async () => {
  const { b, id, world, of } = await begin((w) => void w.data.logs.push({ ...w.data.logs[0], id: 'log-9', actionType: 'update', actionTime: '2026-02-10T09:05:00Z', state: { data: { content: 'Plant two apple trees' } } }));
  await b.runToEnd(id);
  b.pass(3_600_000);
  world.add('delete', 0, { state: {} });
  b.pass(60_000);
  await b.runToEnd(id);
  expect(of('widget 345001').map((i) => [i.kind, i.text])).toEqual([['post', 'Plant the apple tree'], ['edit', 'Plant two apple trees'], ['deletion', '']]);
});

it('finds the words in a state it doesn\'t know', () => {
  expect(wordsOf({ data: { content: '<p>Hello <i>you</i></p>', shape: 'square' }, rows: [{ cells: [{ text: 'One' }, { text: 'Two' }] }], style: { fillColor: 'red' } })).toBe('Hello you\nOne\nTwo');
  expect(wordsOf(undefined)).toBe('');
});
