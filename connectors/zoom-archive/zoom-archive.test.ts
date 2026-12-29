import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { forgetsThePage, zoomAsks, zoomError, zoomList, zoomTime, zoomValues } from '../_shared/zoom.test-help.js';
import connector from './index.js';

type Meeting = Record<string, any> & { complete_time: string; archive_files: Array<Record<string, any>> };
const FILES: Record<string, string> = { video: 'a video', chat: '10:01:00 From Kim to Everyone: Hello', single: 'sounds', cc: 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nKim: Early ones.\n', old: '{}' };
const b64 = (s: string) => Buffer.from(s).toString('base64');

class Zoom implements World {
  now = new Date(0);
  meetings = fixtureJson<Meeting[]>(import.meta.dirname, 'meetings.json');
  off = false;
  real = false;
  gone = false;
  /** Files that aren't there yet. */
  missing = new Set<string>();
  private n = 0;

  add(): string {
    const id = `file-new-${++this.n}`;
    this.meetings.unshift({ ...structuredClone(this.meetings[0]), uuid: `uuid-new-${this.n}`, start_time: this.now.toISOString(), complete_time: this.now.toISOString(), archive_files: [{ ...this.meetings[0].archive_files[0], id, participant_join_time: this.now.toISOString() }] });
    return id;
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    const own = zoomAsks(r);
    if (own) return own;
    const file = /^us02web\.zoom\.us\/rec\/archive\/download\/(\w+)$/.exec(r.at.replace('/attached/', '/'))?.[1];
    if (file) return this.missing.has(file) ? zoomError(404, 3301) : answerFile(FILES[file], 'application/octet-stream');
    if (r.at !== 'api.zoom.us/v2/archive_files') return undefined;
    if (this.off) return zoomError(403, 200);
    expect(r.query.query_date_type).toBe('archive_complete_time');
    const inTime = zoomTime(r, 7);
    return inTime ? zoomList(r, 'meetings', this.meetings.filter((m) => inTime(m.complete_time)), this) : zoomError(400, 300);
  }
}

const first = ['file-video', 'file-chat', 'file-single', 'file-cc', 'file-old'];
const spec: ConnectorSpec<Zoom> = {
  connector,
  fields: zoomValues,
  world: () => new Zoom(),
  items: first,
  real: () => {
    const world = new Zoom();
    world.real = true;
    for (let i = 0; i < 400; i++) {
      world.now = new Date(Date.parse('2025-12-01T08:00:00Z') + i * 3_600_000);
      world.add();
    }
    return { world, items: 405 };
  },
  addNew: (w) => w.add(),
  edit: { none: 'An archive file never changes.' },
  remove: { none: 'Zoom doesn\'t report deletions.' },
  attachment: { item: 'file-video', name: 'shared screen with speaker view.mp4', data: 'a video' },
  look: (items) => {
    expect(items.get('file-chat')).toMatchObject({ kind: 'message', text: '10:01:00 From Kim to Everyone: Hello', title: 'Plans (chat file)', conversation: { id: 'uuid-1==', name: 'Plans' } });
    expect(items.get('file-cc')).toMatchObject({ kind: 'recording', text: 'Kim: Early ones.' });
    expect(items.get('file-single')).toMatchObject({ recipients: [{ address: 'kim@example.com' }], extra: { onePerson: true } });
  },
};
describeConnector(import.meta.dirname, spec);

it('waits for a file that isn\'t ready, and says what to do when archiving is off', async () => {
  const w = new Zoom();
  w.meetings[0].archive_files[0].status = 'processing';
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(4);
  w.meetings[0].archive_files[0].status = 'completed';
  w.meetings[0].complete_time = b.deps.now().toISOString();
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(5);
  w.off = true;
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringMatching(/Zoom Support/) });
});

it('names the setup step with the scopes when one is missing', async () => {
  const b = new Bench(spec, new Zoom());
  const k = await b.connect();
  b.world.off = true;
  const off = (await b.test(k.id)).message;
  b.world.off = false;
  b.disturb = (r) => (r.path === '/v2/archive_files' ? zoomError(400, 4711) : undefined);
  await b.run(k.id);
  for (const said of [off, (await b.connection(k.id)).lastError?.message ?? (await b.connection(k.id)).partError?.message]) {
    const step = /the setup step that begins with "([^"]+)"/.exec(said ?? '')?.[1];
    expect(step, said).toBeDefined();
    expect(connector.setup.filter((s) => s.text.startsWith(step!))).toEqual([{ text: expect.stringContaining('archiving:read:archived_files:admin') }]);
  }
});

it('reads older weeks again from their start when Zoom has forgotten the page', async () => {
  const w = new Zoom();
  for (let i = 0; i < 30; i++) {
    w.now = new Date(Date.parse('2026-02-10T08:00:00Z') + i * 3_600_000);
    w.add();
  }
  const b = new Bench(spec, w);
  const k = await b.connect();
  await forgetsThePage(b, k.id, /archive_files$/);
  expect(b.items()).toHaveLength(35);
});

it('keeps a chat that can\'t be had yet, says so, and fetches it later', async () => {
  const w = new Zoom();
  w.missing.add('chat');
  w.meetings.find((m) => m.archive_files.some((f) => f.id === 'file-chat'))!.complete_time = '2026-03-01T12:00:00Z';
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(5);
  expect(b.items().find((i) => i.sourceId === 'file-chat')!.text ?? '').toBe('');
  w.missing.clear();
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === 'file-chat').some((i) => i.text === '10:01:00 From Kim to Everyone: Hello')).toBe(true);
});

/** A meeting an hour old with these files, and what became of them. */
async function meetingWith(set: Record<string, any>, files: Record<string, string> = {}) {
  Object.assign(FILES, files);
  const w = new Zoom();
  w.meetings = [{ ...w.meetings[0], complete_time: '2026-03-02T11:00:00Z', ...set } as Meeting];
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  return { w, b, id: k.id, of: (sourceId: string) => b.items().filter((i) => i.sourceId === sourceId) };
}
const archived = (id: string, file_type: string, file_extension: string, status = 'completed') => ({ id, download_url: `https://us02web.zoom.us/rec/archive/download/${id}`, file_type, file_extension, status, recording_type: file_type.toLowerCase(), individual: false, participant_join_time: '2026-03-02T10:00:00Z' });

it('copies the files that people sent in the chat', async () => {
  const { b, id, of } = await meetingWith({ archive_files: [], physical_files: [{ file_id: 'sent-1', file_name: 'Plan of the garden.PDF', file_size: 6, download_url: 'https://us02web.zoom.us/rec/archive/attached/download/plan' }] }, { plan: 'a plan' });
  const [item] = of('sent-1');
  expect(item).toMatchObject({ kind: 'file', title: 'Plans (Plan of the garden)', conversation: { id: 'uuid-1==' } });
  expect(b.file(item, 'Plan of the garden.PDF')?.toString()).toBe('a plan');
  // The meeting is in the list again for a day, and the file is fetched once.
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(of('sent-1')).toHaveLength(1);
  expect(b.requests.filter((r) => r.endsWith('/plan'))).toHaveLength(1);
});

it('notes a file that Zoom couldn\'t archive, once, and takes it if it comes after all', async () => {
  const { w, b, id, of } = await meetingWith({ archive_files: [archived('broken', 'MP4', 'MP4', 'failed')] }, { broken: 'a video' });
  expect(of('broken')).toMatchObject([{ missing: [{ name: 'mp4.mp4', reason: 'Zoom couldn\'t archive this file.' }] }]);
  expect(b.requests.some((r) => r.endsWith('/broken'))).toBe(false);
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(of('broken')).toHaveLength(1);
  w.meetings[0].archive_files[0].status = 'completed';
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(of('broken').at(-1)!.files.map((f) => f.name)).toContain('mp4.mp4');
});

it('finds the words of the full chat and of the transcript', async () => {
  const chat = JSON.stringify({
    uuid: 'uuid-1==',
    messages: [
      { msg_type: 1, e_time: '00:01:00', e_archive_time: '00:01:00', s_id: '1', s_name: b64('Kim'), s_email: '', msg_id: b64('m1'), msg_content: b64('The roses are blue – nearly.'), files: [{ fileId: 'f', fileName: 'roses.png', fileSize: 1 }] },
      { msg_type: 2, e_time: '00:02:00', e_archive_time: '00:02:00', s_id: '1', s_name: '', s_email: b64('kim@example.com'), r_id: '2', r_name: b64('Pat'), r_email: '', msg_id: b64('m2'), msg_content: b64('Only for you') },
      { msg_type: 3, e_time: '00:03:00', e_archive_time: '00:03:00', s_id: '1', s_name: b64('Kim'), s_email: '', msg_id: b64('m3'), original_msg_id: b64('m1') },
      { msg_type: 5, e_time: '00:04:00', e_archive_time: '00:04:00', s_id: '2', s_name: b64('Pat'), s_email: '', msg_content: '1' },
    ],
  });
  const lines = ['00:01:00 From Kim to Everyone: The roses are blue – nearly. roses.png', '00:02:00 From kim@example.com to Pat: Only for you', '00:03:00 From Kim to Everyone: (deleted a message)', '00:04:00 From Pat to Everyone: (raised a hand or gave another sign)'].join('\n');
  const { b, of } = await meetingWith(
    { archive_files: [archived('chatOpen', 'CHAT_MESSAGE', 'JSON'), archived('chatWhole', 'CHAT_MESSAGE', 'JSON'), archived('said', 'TRANSCRIPT', 'JSON'), archived('strange', 'TRANSCRIPT', 'JSON'), archived('bad', 'TRANSCRIPT', 'JSON')] },
    { chatOpen: chat, chatWhole: b64(chat), said: '{"ver":1,"timeline":[{"ts":"00:00:01.000","users":[{"username":"Kim"}],"text":"Water the tulips."}]}', strange: '{"a":[{"b":"Cut the hedge."},{"c":"00:01"}]}', bad: '{"timeline":[' },
  );
  expect(of('chatOpen')[0]).toMatchObject({ kind: 'message', text: lines });
  expect(of('chatWhole')[0].text).toBe(lines);
  expect(of('said')[0]).toMatchObject({ kind: 'recording', text: 'Kim: Water the tulips.' });
  expect(of('strange')[0].text).toBe('Cut the hedge.');
  // The files stay as they came, also one that can't be read.
  expect(b.file(of('chatWhole')[0], 'chat message.json')?.toString()).toBe(b64(chat));
  expect(of('bad')[0].text ?? '').toBe('');
  expect(b.file(of('bad')[0], 'transcript.json')?.toString()).toBe('{"timeline":[');
});

it('writes nothing made up for a meeting of another company', async () => {
  const { b, id, of } = await meetingWith({ id: undefined, host_id: undefined, topic: undefined, meeting_type: 'external', archive_files: [archived('sound', 'M4A', 'M4A')] }, { sound: 'sounds' });
  expect(JSON.stringify(of('sound')[0])).not.toContain('undefined');
  expect(of('sound')[0].extra).not.toHaveProperty('meetingNumber');
  expect((await b.test(id)).found).toEqual(['A meeting of another company']);
});
