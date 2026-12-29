import { expect, it } from 'vitest';
import { answerFile, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { forgetsThePage, zoomAsks, zoomError, zoomList, zoomTime, zoomValues } from '../_shared/zoom.test-help.js';
import connector from './index.js';

type Meeting = Record<string, any> & { host: string; start_time: string; recording_files: Array<Record<string, any>> };
const FILES: Record<string, string> = { video: 'a video', words: 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nPat: Early ones.\n', chat: 'Hello', sound: 'sounds', single: 'one voice' };
const USERS = [{ id: 'user-pat', email: 'Pat@example.com', display_name: 'Pat Example', status: 'active' }, { id: 'user-kim', email: 'kim@example.com', first_name: 'Kim', last_name: 'Example', status: 'inactive' }];

class Zoom implements World {
  now = new Date(0);
  meetings = fixtureJson<Meeting[]>(import.meta.dirname, 'meetings.json');
  real = false;
  refused = new Set<string>();
  private n = 0;

  add(): string {
    const id = `rec-new-${++this.n}`;
    this.meetings.push({ ...structuredClone(this.meetings[0]), uuid: id, start_time: this.now.toISOString(), recording_files: [{ ...this.meetings[0].recording_files[0], id, recording_start: this.now.toISOString() }] });
    return id;
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    const own = zoomAsks(r);
    if (own) return own;
    const file = /^us02web\.zoom\.us\/rec\/download\/(\w+)$/.exec(r.at)?.[1];
    if (file) return this.refused.has(file) ? zoomError(403, 200) : FILES[file] ? answerFile(FILES[file], 'application/octet-stream') : zoomError(404, 3301);
    if (r.at === 'api.zoom.us/v2/users') return zoomList(r, 'users', USERS.filter((u) => u.status === r.query.status), this);
    const m = /^api\.zoom\.us\/v2\/users\/([\w-]+)\/recordings$/.exec(r.at);
    if (!m) return undefined;
    const inTime = zoomTime(r, 30);
    return inTime ? zoomList(r, 'meetings', this.meetings.filter((x) => x.host === m[1] && inTime(x.start_time)).map(({ host: _h, ...x }) => x), this) : zoomError(400, 300);
  }
}

const first = ['rec-video', 'rec-words', 'rec-chat', 'rec-sound', 'rec-single'];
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
  edit: { none: 'A recording never changes; a transcript that comes later is a file of its own.' },
  remove: { none: 'Zoom doesn\'t report deletions.' },
  attachment: { item: 'rec-video', name: 'shared screen with speaker view(cc).mp4', data: 'a video' },
  look: (items) => {
    expect(items.get('rec-words')).toMatchObject({ account: 'user-pat', extra: { person: 'pat@example.com' }, sender: { name: 'Pat Example' }, text: 'Pat: Early ones.', conversation: { id: 'uuid-1==', name: 'Plans' }, title: 'Plans (audio transcript)' });
    expect(items.get('rec-single')).toMatchObject({ account: 'user-kim', sender: { name: 'Kim Example' }, title: 'Old (audio only - kim)' });
  },
};
describeConnector(import.meta.dirname, spec);

it('reads older weeks again from their start when Zoom has forgotten the page', async () => {
  const w = new Zoom();
  for (let i = 0; i < 30; i++) {
    w.now = new Date(Date.parse('2026-01-10T08:00:00Z') + i * 3_600_000);
    w.add();
  }
  const b = new Bench(spec, w);
  const k = await b.connect();
  await forgetsThePage(b, k.id, /\/recordings$/);
  expect(b.items()).toHaveLength(35);
});

it('takes a transcript that is ready 2 days later, and keeps no passcode', async () => {
  const w = new Zoom();
  const late = w.meetings[0].recording_files.pop()!;
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(4);
  w.meetings[0].recording_files.push(late);
  b.pass(2 * 86_400_000);
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...first].sort());
  expect(b.everythingWritten()).not.toContain('made-up-passcode');
});

it('copies only the people who were named, and names one Zoom doesn\'t know', async () => {
  const b = new Bench(spec, new Zoom());
  const k = await b.connect({ ...zoomValues, people: 'kim@example.com' });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(2);
  const wrong = await b.connect({ ...zoomValues, people: 'lee@example.com' });
  expect((await b.test(wrong.id)).message).toMatch(/lee@example\.com/);
});

it('copies the others when a video and a transcript are refused, and these two later', async () => {
  const w = new Zoom();
  w.refused = new Set(['video', 'words']);
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...first].sort());
  w.refused.clear();
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === 'rec-words').some((i) => i.text === 'Pat: Early ones.')).toBe(true);
  expect(b.items().filter((i) => i.sourceId === 'rec-video').some((i) => i.files.some((f) => f.name.endsWith('.mp4')))).toBe(true);
});

it('copies the others when the address of one transcript breaks off each time, and this one later', async () => {
  const b = new Bench(spec, new Zoom());
  const k = await b.connect();
  b.disturb = (r) => {
    if (r.path.endsWith('/words')) throw new Error('made-up break');
    return undefined;
  };
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...first].sort());
  expect(b.items().find((i) => i.sourceId === 'rec-words')!.missing).toHaveLength(1);
  b.disturb = undefined;
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === 'rec-words').some((i) => i.text === 'Pat: Early ones.')).toBe(true);
});

it('fetches nothing from an address that isn\'t Zoom\'s, and copies the rest', async () => {
  const w = new Zoom();
  w.meetings[0].recording_files[0].download_url = 'https://files.example.com/video';
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(first.length);
  expect(b.requests.some((r) => r.includes('files.example.com'))).toBe(false);
  expect(JSON.stringify(b.items().find((i) => i.sourceId === 'rec-video'))).toContain('isn\'t its own');
});
