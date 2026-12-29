import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import connector from './index.js';

type Rec = Record<string, any>;
const KEY = 'made-up-compliance-key';
const FILES: Record<string, string> = { claude_file_1: 'pea,12\n', claude_file_2: 'Bed 1: peas', claude_file_3: 'not real', claude_proj_file_1: 'beans', claude_proj_file_2: 'beans and corn' };
const error = (status: number, type: string, message: string, code?: string): FakeAnswer => answerJson({ error: { type, message, ...(code ? { details: { error_code: code } } : {}) } }, status);

/** A made-up Compliance API with small pages. It refuses question parts it doesn't know, like the real one. */
class Claude implements World {
  now = new Date(0);
  chats = fixtureJson<Rec[]>(import.meta.dirname, 'chats.json');
  sessions = fixtureJson<{ local: Rec[]; remote: Rec[] }>(import.meta.dirname, 'sessions.json');
  projects = fixtureJson<Rec[]>(import.meta.dirname, 'projects.json');
  noLocal = false;
  tooLong = '';
  /** The sessions whose messages were asked for. */
  read: string[] = [];
  /** Of this session no page can be had when the newest messages come first. */
  tooLongFromEnd = '';
  /** Pages as large as they are asked for. */
  real = false;
  /** Marks of pages of messages from before this one have run out. */
  forgets = '';

  chat(id: string): Rec {
    return this.chats.find((c) => c.id === id)!;
  }
  say(chat: Rec, text: string): string {
    const id = `claude_chat_msg_new${chat.chat_messages.length}`;
    chat.chat_messages.push({ ...structuredClone(this.chats[1].chat_messages[0]), id, created_at: this.now.toISOString(), content: [{ type: 'text', text }] });
    chat.updated_at = this.now.toISOString();
    return id;
  }

  private range(r: FakeRequest, x: Rec): boolean {
    for (const f of ['created_at', 'updated_at']) {
      const t = Date.parse(x[f]);
      if (r.query[`${f}.gte`] && t < Date.parse(r.query[`${f}.gte`])) return false;
      if (r.query[`${f}.lt`] && t >= Date.parse(r.query[`${f}.lt`])) return false;
    }
    return true;
  }
  private allow(r: FakeRequest, ...names: string[]): void {
    expect(names).toEqual(expect.arrayContaining(Object.keys(r.query)));
  }
  private byPage(r: FakeRequest, all: Rec[], small = 2): Rec {
    const size = this.real ? Number(r.query.limit) : small;
    const at = r.query.page ? Number(/^page_(\d+)$/.exec(r.query.page)![1]) : 0;
    const more = at + size < all.length;
    return { data: all.slice(at, at + size), has_more: more, next_page: more ? `page_${at + size}` : null };
  }
  private byId(r: FakeRequest, all: Rec[], name: string, small: number): Rec {
    const size = this.real ? Number(r.query.limit) : small;
    const at = r.query.after_id ? Number(/^mark_(\d+)$/.exec(r.query.after_id)![1]) : 0;
    const part = all.slice(at, at + size);
    return { [name]: part, has_more: at + size < all.length, first_id: part.length ? `mark_${at}` : null, last_id: part.length ? `mark_${at + part.length}` : null };
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.url.host !== 'api.anthropic.com') return undefined;
    if (r.headers['x-api-key'] !== KEY) return error(401, 'authentication_error', 'API key is invalid.');
    expect(r.headers['anthropic-version']).toBe('2026-10-21');
    const path = r.path.replace('/v1/compliance/apps', '');
    let m: RegExpExecArray | null;

    if (path === '/chats') {
      this.allow(r, 'order_by', 'updated_at.gte', 'updated_at.lt', 'limit', 'after_id');
      const by = r.query.order_by ?? 'created_at';
      if (r.query['updated_at.gte']) expect(by).toBe('updated_at');
      const all = this.chats.filter((c) => this.range(r, c)).sort((a, b) => (a[by] < b[by] ? -1 : 1));
      return answerJson(this.byId(r, all.map(({ chat_messages: _m, ...c }) => c), 'data', 1));
    }
    if ((m = /^\/chats\/(claude_chat_\w+)\/messages$/.exec(path))) {
      this.allow(r, 'limit', 'after_id', 'tool_result_max_chars', 'tool_use_input_max_chars');
      const c = this.chat(m[1]);
      if (!c) return error(404, 'not_found_error', `Chat ${m[1]} not found.`);
      const all = c.deleted_at ? c.chat_messages.map((x: Rec) => ({ ...x, content: [], files: null, generated_files: null, artifacts: null })) : c.chat_messages;
      return answerJson({ ...c, ...this.byId(r, all, 'chat_messages', 1) });
    }
    if ((m = /^\/chats\/files\/(claude_(?:proj_)?file_\w+)\/content$/.exec(path))) return FILES[m[1]] === undefined ? error(404, 'not_found_error', 'File not found.') : answerFile(FILES[m[1]], 'application/octet-stream');
    if ((m = /^\/chats\/generated-files\/(claude_gen_file_\w+)\/content$/.exec(path))) return answerFile('week,bed\n', 'text/csv');
    if ((m = /^\/artifacts\/(claude_artifact_version_\w+)\/content$/.exec(path))) return answerJson({ id: 'claude_artifact_1', version_id: m[1], title: 'Plan: March', artifact_type: 'text/markdown', content: '# March' });

    if ((m = /^\/sessions\/(local|remote)$/.exec(path))) {
      const local = m[1] === 'local';
      if (local && this.noLocal) return error(404, 'not_found_error', 'Local sessions are not available.');
      this.allow(r, 'created_at.gte', 'created_at.lt', 'updated_at.gte', 'limit', 'page', ...(local ? [] : ['order_by']));
      if (!local && r.query['updated_at.gte']) {
        expect(r.query.order_by).toBe('updated_at');
        if (this.now.getTime() - Date.parse(r.query['updated_at.gte']) > 30 * 86_400_000) return error(400, 'invalid_request_error', 'updated_at.gte must be within the last 30 days.');
      }
      const all = this.sessions[m[1] as 'local' | 'remote'].filter((s) => this.range(r, s)).map(({ messages: _m, ...s }) => s);
      const { has_more: _h, ...page } = this.byPage(r, all, 1);
      return answerJson(page);
    }
    if ((m = /^\/sessions\/(local|remote)\/(\w+)\/messages$/.exec(path))) {
      this.allow(r, 'limit', 'page', 'order', 'tool_result_max_bytes', 'tool_use_input_max_bytes');
      const { messages: inOrder, ...session } = this.sessions[m[1] as 'local' | 'remote'].find((s) => s.id === m![2])!;
      if (!inOrder) return error(404, 'not_found_error', 'Session not found.');
      const messages = r.query.order === 'desc' ? [...inOrder].reverse() : inOrder;
      this.read.push(`${session.id}${r.query.order === 'desc' ? ' newest' : ''}`);
      if (this.tooLongFromEnd === session.id && r.query.order === 'desc') return error(400, 'invalid_request_error', 'This page is too large.', 'transcript_page_read_limit_exceeded');
      if (this.tooLong === session.id && r.query.page) return error(400, 'invalid_request_error', 'This page is too large.', 'transcript_page_read_limit_exceeded');
      if (this.forgets && r.query.page && r.query.page !== this.forgets) return error(400, 'invalid_request_error', 'The page parameter has expired.');
      this.forgets = '';
      const { has_more: _h, ...page } = this.byPage(r, messages);
      return answerJson({ session: { ...session, user: session.user && { ...session.user, email_address: null } }, ...page });
    }

    const plain = ({ attachments: _a, description: _d, instructions: _i, ...p }: Rec): Rec => p;
    if (path === '/projects') {
      this.allow(r, 'limit', 'page');
      return answerJson(this.byPage(r, this.projects.map(plain), 1));
    }
    if ((m = /^\/projects\/documents\/(\w+)$/.exec(path))) return answerJson({ id: m[1], content: 'Dear neighbours', created_at: '2025-10-01T10:01:00Z', filename: 'style.txt', user: null });
    if ((m = /^\/projects\/(\w+)(\/attachments)?$/.exec(path))) {
      const p = this.projects.find((x) => x.id === m![1])!;
      if (m[2]) return answerJson(this.byPage(r, p.attachments, 1));
      const { attachments: _a, ...whole } = p;
      return answerJson(whole);
    }
    return error(404, 'not_found_error', 'Not found');
  }
}

const spec: ConnectorSpec<Claude> = {
  connector,
  fields: { key: KEY },
  world: () => new Claude(),
  items: ['claude_chat_msg_1', 'claude_chat_msg_2', 'claude_chat_msg_3', 'clsm_1', 'clsm_2', 'clsm_3', 'clsm_4', 'csev_1', 'claude_proj_1', 'claude_proj_doc_1', 'claude_file_3', 'chan_1', 'chan_1 notes/list.md'],
  real: () => {
    const world = new Claude();
    world.real = true;
    const at = (minute: number) => new Date(Date.parse('2026-02-01T00:00:00Z') - minute * 60_000).toISOString();
    const ask = structuredClone(world.chats[1].chat_messages[0]);
    const say = structuredClone(world.sessions.local[0].messages[1]);
    for (let i = 0; i < 60; i++) world.chats.push({ ...structuredClone(world.chats[1]), id: `claude_chat_r${i}`, created_at: at(i * 900), updated_at: at(i * 900), chat_messages: Array.from({ length: i === 7 ? 230 : 4 }, (_, n) => ({ ...ask, id: `cr${i}n${n}`, created_at: at(i * 900 + 300 - n), files: n ? null : [{ id: 'claude_file_1', filename: 'seeds.csv', mime_type: 'text/csv' }] })) });
    for (let i = 0; i < 40; i++) world.sessions.local.push({ ...structuredClone(world.sessions.local[0]), id: `clls_r${i}`, created_at: at(i * 700), updated_at: at(i * 700), messages: Array.from({ length: i === 3 ? 400 : 5 }, (_, n) => ({ ...say, id: `sr${i}n${n}`, created_at: at(i * 700 + 500 - n) })) });
    return { world, items: 13 + 59 * 4 + 230 + 39 * 5 + 400 };
  },
  addNew: (w) => w.say(w.chat('claude_chat_letter'), 'And friendlier.'),
  edit: (w) => {
    const c = w.chat('claude_chat_letter');
    c.chat_messages[0].content[0].text = 'Make this letter much shorter.';
    c.updated_at = w.now.toISOString();
    return 'claude_chat_msg_3';
  },
  remove: (w) => {
    const c = w.chat('claude_chat_letter');
    Object.assign(c, { deleted_at: w.now.toISOString(), updated_at: w.now.toISOString(), name: '' });
    return 'claude_chat_msg_3';
  },
  attachment: { item: 'claude_chat_msg_1', name: 'seeds.csv', data: 'pea,12\n' },
  look: (items) => {
    expect(items.get('claude_chat_msg_1')).toMatchObject({ account: 'user_pat', direction: 'out', sender: { address: 'pat@example.com' }, recipients: [{ name: 'Claude' }], text: 'What should I plant in March?', conversation: { id: 'claude_chat_garden', name: 'Garden plan' } });
    expect(items.get('claude_chat_msg_2')).toMatchObject({ direction: 'in', sender: { name: 'Claude' }, text: '[weather] {"month":"March"}\n\n[Result of weather] Frost until the 20th\n\nPeas and spinach.', extra: { model: 'claude-opus-5-6' } });
    expect(items.get('clsm_2')).toMatchObject({ account: 'user_pat', sender: { name: 'Claude' }, recipients: [{ address: 'pat@example.com' }], title: 'Claude Code', conversation: { id: 'clls_1', name: 'Claude Code, 2026-02-09' }, text: 'I read the file first.\n\n[Read] {"file_path":"timer.txt"}' });
    expect(items.get('clsm_3')).toMatchObject({ sender: { name: 'Tool' } });
    expect(items.get('clsm_4')).toMatchObject({ text: "(Claude doesn't give out this message: client_aborted.)" });
    expect(items.get('csev_1')).toMatchObject({ account: 'Claude Tag', sender: { address: 'kim@example.com' } });
    expect(items.get('claude_proj_1')).toMatchObject({ account: 'user_kim', sender: { address: 'kim@example.com' }, kind: 'post', text: 'Letters to neighbours\n\nKeep it short.' });
    expect(items.get('claude_proj_doc_1')).toMatchObject({ kind: 'file', text: 'Dear neighbours', conversation: { name: 'Letters' } });
  },
};
describeConnector(import.meta.dirname, spec);

const find = (b: Bench<Claude>, id: string) => b.items().filter((i) => i.sourceId === id);

it('copies made files and artifacts, and names a document that is only text as text', async () => {
  const b = new Bench(spec, new Claude());
  const k = await b.connect();
  await b.runToEnd(k.id);
  const [question] = find(b, 'claude_chat_msg_1');
  expect(Buffer.from(b.file(question, 'beds.docx.txt')!).toString()).toBe('Bed 1: peas');
  const [answer] = find(b, 'claude_chat_msg_2');
  expect(Buffer.from(b.file(answer, 'plan.csv')!).toString()).toBe('week,bed\n');
  expect(Buffer.from(b.file(answer, 'Plan March.md')!).toString()).toBe('# March');
});

it.each([['has a fault', () => error(500, 'api_error', 'made up')], ['can\'t be reached', (): never => { throw new Error('made-up break'); }]] as const)('gives a document its right name also when its first look %s', async (_what, fault) => {
  const b = new Bench(spec, new Claude());
  const k = await b.connect();
  let looked = 0;
  // Only the look at the first bytes is in trouble. The next try would work.
  b.disturb = (r) => (r.path.endsWith('/claude_file_2/content') && looked++ < 5 ? fault() : undefined);
  await b.runToEnd(k.id);
  expect(find(b, 'claude_chat_msg_1')[0].files.map((f) => f.name)).not.toContain('beds.docx');
  b.disturb = undefined;
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  const files = find(b, 'claude_chat_msg_1').at(-1)!;
  expect(Buffer.from(b.file(files, 'beds.docx.txt')!).toString()).toBe('Bed 1: peas');
});

it('finds new messages in an old session, also after a break of more than 30 days', async () => {
  const b = new Bench(spec, new Claude());
  const k = await b.connect();
  await b.runToEnd(k.id);
  const say = (where: 'local' | 'remote', id: string) => {
    const s = b.world.sessions[where][0];
    s.messages.push({ ...s.messages[where === 'local' ? 1 : 0], id, created_at: b.world.now.toISOString() });
    s.updated_at = b.world.now.toISOString();
  };
  b.pass(3_600_000);
  say('local', 'clsm_5');
  say('remote', 'csev_2');
  await b.runToEnd(k.id);
  expect(find(b, 'clsm_5')).toHaveLength(1);
  expect(find(b, 'csev_2')).toHaveLength(1);
  b.pass(86_400_000);
  say('remote', 'csev_3');
  b.pass(40 * 86_400_000);
  await b.runToEnd(k.id);
  expect(find(b, 'csev_3')).toHaveLength(1);
  expect(find(b, 'csev_1')).toHaveLength(1);
});

it('finds once a week what was said in a cloud session whose time was never noted, and reads only that session whole', async () => {
  const b = new Bench(spec, new Claude());
  const quiet = structuredClone(b.world.sessions.remote[0]);
  quiet.messages[0].id = 'csev_quiet';
  quiet.id = 'cse_quiet';
  b.world.sessions.remote.push(quiet);
  const k = await b.connect();
  await b.runToEnd(k.id);
  // Three pages of them, and the service leaves the session's time as it was.
  for (let n = 1; n <= 5; n++) quiet.messages.push({ ...structuredClone(quiet.messages[0]), id: `csev_late${n}`, created_at: b.world.now.toISOString() });
  b.pass(86_400_000);
  await b.runToEnd(k.id);
  expect(find(b, 'csev_late1')).toHaveLength(0);
  b.pass(7 * 86_400_000);
  b.world.read = [];
  await b.runToEnd(k.id);
  for (let n = 1; n <= 5; n++) expect(find(b, `csev_late${n}`)).toHaveLength(1);
  expect(new Set(b.world.read)).toEqual(new Set(['cse_1 newest', 'cse_quiet newest', 'cse_quiet']));
  b.world.read = [];
  b.pass(86_400_000);
  await b.runToEnd(k.id);
  expect(b.world.read).toEqual([]);
});

it('finds once a week what was said in a cloud session that is too large to be read from its end', async () => {
  const b = new Bench(spec, new Claude());
  const k = await b.connect();
  await b.runToEnd(k.id);
  const [s] = b.world.sessions.remote;
  for (let n = 1; n <= 5; n++) s.messages.push({ ...structuredClone(s.messages[0]), id: `csev_late${n}`, created_at: b.world.now.toISOString() });
  b.world.tooLongFromEnd = s.id;
  for (let week = 0; week < 2; week++) {
    b.pass(8 * 86_400_000);
    await b.runToEnd(k.id);
    for (let n = 1; n <= 5; n++) expect(find(b, `csev_late${n}`)).toHaveLength(1);
    expect(find(b, 'csev_1')).toHaveLength(1);
    expect(find(b, `${s.id} rest`)).toHaveLength(0);
  }
  b.world.read = [];
  b.pass(86_400_000);
  await b.runToEnd(k.id);
  expect(b.world.read).toEqual([]);
});

it('ends the weekly look in small runs too', async () => {
  const b = new Bench(spec, new Claude());
  const k = await b.connect();
  await b.runToEnd(k.id);
  const [s] = b.world.sessions.remote;
  for (let n = 1; n <= 9; n++) s.messages.push({ ...structuredClone(s.messages[0]), id: `csev_late${n}`, created_at: b.world.now.toISOString() });
  b.pass(8 * 86_400_000);
  b.requestMs = 9000;
  let runs = 0;
  while ((await b.run(k.id, 60_000)).state === 'more') expect(++runs).toBeLessThan(40);
  expect(runs).toBeGreaterThan(0);
  for (let n = 1; n <= 9; n++) expect(find(b, `csev_late${n}`)).toHaveLength(1);
});

it('keeps the account of a person whose address is gone', async () => {
  const b = new Bench(spec, new Claude());
  const k = await b.connect();
  await b.runToEnd(k.id);
  const s = b.world.sessions.local[0];
  s.user.email_address = null;
  b.pass(3_600_000);
  s.updated_at = b.world.now.toISOString();
  const r = await b.runToEnd(k.id);
  expect(r.stored).toBe(0);
});

it('looks at projects once a day and keeps a saved-over file as a second version', async () => {
  const b = new Bench(spec, new Claude());
  const k = await b.connect();
  await b.runToEnd(k.id);
  b.world.projects[1].attachments[0].id = 'claude_proj_file_2';
  b.world.projects[0].deleted_at = b.world.now.toISOString();
  b.pass(3_600_000);
  expect((await b.runToEnd(k.id)).stored).toBe(0);
  b.pass(86_400_000);
  await b.runToEnd(k.id);
  expect(find(b, 'chan_1 notes/list.md')).toHaveLength(2);
  expect(find(b, 'claude_proj_1').map((i) => i.kind).sort()).toEqual(['deletion', 'post']);
});

it('copies only chosen people, and leaves out what is switched off', async () => {
  const b = new Bench(spec, new Claude());
  const k = await b.connect({ key: KEY, people: 'Kim@example.com', sessions: 'no', projects: 'no' });
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toEqual(['claude_chat_msg_3']);
  expect(b.requests.some((r) => /sessions|projects/.test(r))).toBe(false);

  const c = new Bench(spec, new Claude());
  const j = await c.connect({ key: KEY, projects: 'no', tools: 'no' });
  await c.runToEnd(j.id);
  expect(find(c, 'clsm_3')).toHaveLength(0);
  expect(find(c, 'claude_chat_msg_2')[0].text).toBe('Peas and spinach.');
});

it('goes on without sessions on computers, and with the beginning of one that is too long', async () => {
  const b = new Bench(spec, new Claude());
  b.world.noLocal = true;
  const k = await b.connect();
  expect((await b.test(k.id)).message).toBe("Works. This key can read chats, but no sessions on people's computers.");
  await b.runToEnd(k.id);
  expect(find(b, 'csev_1')).toHaveLength(1);
  b.world.noLocal = false;
  b.world.tooLong = 'clls_1';
  await b.runToEnd(k.id);
  expect(find(b, 'clsm_1')).toHaveLength(1);
  expect(find(b, 'clsm_3')).toHaveLength(0);
  // It says so in the conversation itself, once.
  expect(find(b, 'clls_1 rest')).toHaveLength(1);
  expect(find(b, 'clls_1 rest')[0]).toMatchObject({ conversation: { id: 'clls_1' }, text: expect.stringContaining('too long'), extra: { incomplete: true } });
  b.pass(86_400_000);
  b.world.sessions.local[0].updated_at = b.world.now.toISOString();
  await b.runToEnd(k.id);
  expect(find(b, 'clls_1 rest')).toHaveLength(1);
});

it('goes on in the middle of a very long session, also when the mark of its page has run out', async () => {
  const world = new Claude();
  const say = world.sessions.local[0].messages[1];
  world.sessions.local[0].messages = Array.from({ length: 300 }, (_, n) => ({ ...say, id: `long${n}` }));
  const b = new Bench(spec, world);
  const k = await b.connect({ key: KEY, projects: 'no' });
  b.requestMs = 1000;
  let r = await b.run(k.id, 60_000);
  for (let i = 0; i < 6 && r.state === 'more'; i++) r = await b.run(k.id, 60_000);
  const half = b.items().filter((i) => i.sourceId.startsWith('long')).length;
  expect(half).toBeGreaterThan(10);
  expect(half).toBeLessThan(290);
  b.requests.length = 0;
  await b.run(k.id, 60_000);
  // Not from its start.
  expect(b.requests.find((x) => x.includes('/messages'))).toContain('page=');
  b.pass(86_400_000);
  world.forgets = 'page_2';
  b.requestMs = 0;
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId.startsWith('long'))).toHaveLength(300);
});

it('stores a message and a project file without a file that can\'t be had now, and fetches it later', async () => {
  const b = new Bench(spec, new Claude());
  const k = await b.connect();
  b.disturb = (r) => (r.path.endsWith('/content') ? error(400, 'invalid_request_error', 'made up') : undefined);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
  b.disturb = undefined;
  b.pass(2 * 86_400_000);
  await b.runToEnd(k.id);
  expect(Buffer.from(b.file(find(b, 'claude_chat_msg_1').at(-1)!, 'seeds.csv')!).toString()).toBe('pea,12\n');
  expect(Buffer.from(b.file(find(b, 'claude_chat_msg_2').at(-1)!, 'Plan March.md')!).toString()).toBe('# March');
  expect(Buffer.from(b.file(find(b, 'chan_1 notes/list.md').at(-1)!, 'notes/list.md')!).toString()).toBe('beans');
  expect(find(b, 'claude_proj_1')).toHaveLength(1);
});

it('says what is wrong with a key', async () => {
  const cases: Array<[FakeAnswer, RegExp]> = [
    [error(404, 'not_found_error', 'Not found'), /has to be a Compliance Access Key/],
    [error(403, 'permission_error', "Missing required scopes. Got: ['read:compliance_activities'] Needed one of: ['read:compliance_user_data']"), /read:compliance_user_data/],
    [error(400, 'invalid_request_error', 'Compliance API is not enabled for this organization'), /switched off/],
  ];
  for (const [answer, says] of cases) {
    const b = new Bench(spec, new Claude());
    const k = await b.connect();
    b.disturb = () => answer;
    const t = await b.test(k.id);
    expect(t.ok).toBe(false);
    expect(t.message).toMatch(says);
  }
});
