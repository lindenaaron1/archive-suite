import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { breaking } from '../../core/careful/breaking.test-help.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector, { listIn } from './index.js';

type Row = Record<string, any>;
const KEY = 'made-up-bombbomb-key-1';

/** A made-up BombBomb. Two entries a page. */
class BombBomb implements World {
  now = new Date(0);
  data = fixtureJson<{ videos: Row[]; templates: Row[]; emails: Row[] }>(import.meta.dirname, 'world.json');
  /** Path: the status it answers with. */
  status = new Map<string, number>();
  /** How a list is packed. */
  pack: (name: string, list: Row[]) => unknown = (name, list) => ({ [name]: list });
  before?: (r: FakeRequest) => void;
  /** 100 entries a page, as at BombBomb. */
  real = false;
  private n = 0;

  /** A new one that is still being worked on. */
  video(): string {
    this.data.videos.unshift({ ...this.data.videos.at(-1)!, id: `new-${++this.n}`, name: `New ${this.n}`, status: 'processing', videoUrls: [], uploadDate: this.now.toISOString() });
    return `video new-${this.n}`;
  }
  drop(id: string): string {
    this.data.videos = this.data.videos.filter((v) => v.id !== id);
    return `video ${id}`;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    this.before?.(r);
    if (r.url.host === 'files.example.com') {
      if (r.headers.authorization) throw new Error('The key went to the wrong place.');
      if (this.status.has(r.path)) return answerJson({}, this.status.get(r.path));
      const v = this.data.videos.find((x) => x.id === r.path.split('/')[1])!;
      return r.path.endsWith('.vtt') ? answerFile(`WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n${v.words}\n`, 'text/vtt') : answerFile(`made-up film ${r.path}`, 'video/mp4');
    }
    if (r.url.host !== 'api.bombbomb.com' || r.method !== 'GET') return answerJson({}, 500);
    if (r.headers.authorization !== `Bearer ${KEY}`) return answerJson({ status: 'failure' }, 401);
    if (this.status.has(r.path)) return answerJson({ status: 'failure' }, this.status.get(r.path));
    const p = r.path.split('/').slice(2);
    if (p[0] === 'user') return answerJson({ id: 'user-1', firstName: 'Pat', lastName: 'Example', email: 'Pat@example.com' });
    const page = Number(r.query.pageNumber);
    const size = this.real ? 100 : 2;
    if (p[0] === 'videos') {
      const links = r.query.includeTranscriptionLinks === 'true';
      const show = ({ words, ...v }: Row) => ({ ...v, plays: ++this.n, ...(links && words ? { transcriptionLinks: [`https://files.example.com/${v.id}/words.vtt?sig=${this.now.getTime()}`] } : {}) });
      if (!p[1]) return answerJson(this.pack('videos', this.data.videos.slice(page * size - size, page * size).map(show)));
      const v = this.data.videos.find((x) => x.id === p[1]);
      return v ? answerJson(show(v)) : answerJson({ status: 'failure' }, 404);
    }
    if (p[0] === 'emails' && !p[1]) return answerJson(this.pack('emails', this.data.emails.slice(page * size - size, page * size).map((x) => ({ ...x, opens: ++this.n }))));
    if (p[0] === 'templates') {
      if (!p[1]) return answerJson(this.pack('templates', this.data.templates.map(({ html: _h, ...x }) => x)));
      const x = this.data.templates.find((t) => t.id === p[1]);
      return x ? answerJson(x) : answerJson({ status: 'failure' }, 404);
    }
    // The number of an e-mail is not that of a template.
    return answerJson({ status: 'failure' }, 404);
  }
}

/** 250 videos, 150 templates and 250 e-mails. */
function large(): BombBomb {
  const w = new BombBomb();
  w.real = true;
  const [video] = w.data.videos;
  const [template] = w.data.templates;
  const [email] = w.data.emails;
  w.data.videos = Array.from({ length: 250 }, (_x, i) => ({ ...video, id: `many-${i}`, videoUrls: [`https://files.example.com/many-${i}/film.mp4`] }));
  w.data.templates = Array.from({ length: 150 }, (_x, i) => ({ ...template, id: `tpl-${i}` }));
  w.data.emails = Array.from({ length: 250 }, (_x, i) => ({ ...email, id: `mail-${i}` }));
  return w;
}

const spec: ConnectorSpec<BombBomb> = {
  connector,
  fields: { key: KEY },
  world: () => new BombBomb(),
  items: ['video vid-1', 'video file vid-1', 'words vid-1', 'video vid-2', 'video file vid-2', 'video vid-3', 'video file vid-3', 'template tpl-1', 'template tpl-2', 'email mail-1', 'email mail-2'],
  addNew: (w) => w.video(),
  edit: (w) => {
    w.data.videos[0].name = 'Hello Kim and Lee';
    return 'video vid-1';
  },
  remove: (w) => w.drop('vid-2'),
  attachment: { item: 'video file vid-1', name: 'video.mp4', data: 'made-up film /vid-1/film.mp4' },
  real: () => ({ world: large(), items: 1150 }),
  look: (items) => {
    expect(items.get('video vid-1')).toMatchObject({ kind: 'post', account: 'user-1', title: 'Hello Kim', text: 'A greeting', sentAt: '2026-02-27T09:00:00.000Z', sender: { name: 'Pat Example', address: 'pat@example.com' } });
    expect(items.get('words vid-1')).toMatchObject({ text: 'Hello Kim, this is Pat.', conversation: { id: 'vid-1' } });
    expect(items.get('template tpl-1')).toMatchObject({ title: 'Spring', text: 'Spring\n\nWe plant for you.', extra: { type: 'E-mail template' } });
    expect(items.get('email mail-1')).toMatchObject({ title: 'Your garden in spring', text: '', extra: { name: 'Spring offer', withoutContent: expect.stringContaining('not its content') } });
  },
};
describeConnector(import.meta.dirname, spec);
describeBadFile('a video file', spec, { is: (r) => r.at === 'files.example.com/vid-1/film.mp4' });
describeBadFile('words', spec, { is: (r) => r.at === 'files.example.com/vid-1/words.vtt', items: spec.items.filter((i) => i !== 'words vid-1'), item: 'words vid-1', name: 'words.vtt', data: 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello Kim, this is Pat.\n' });

async function begin(set?: (w: BombBomb) => void, fields: Record<string, string> = {}) {
  const world = new BombBomb();
  set?.(world);
  const b = new Bench({ ...spec, fields: { ...spec.fields, ...fields } }, world);
  const { id } = await b.connect();
  const of = (sourceId: string) => b.items().filter((i) => i.sourceId === sourceId).sort((x, y) => x.versionNumber - y.versionNumber);
  return { b, id, world, of };
}

it('gets the file and the words of a new video when they come later', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  b.pass(3_600_000);
  world.video();
  b.pass(3_600_000);
  await b.runToEnd(id);
  const key = b.items().find((i) => i.sourceId.startsWith('video new-'))!.sourceId.slice(6);
  Object.assign(world.data.videos[0], { videoUrls: [`https://files.example.com/${key}/film.mp4`], words: 'A new one' });
  b.pass(2 * 3_600_000);
  await b.runToEnd(id);
  expect(of(`video file ${key}`).map((i) => i.files.length)).toEqual([2]);
  expect(of(`words ${key}`)[0].text).toBe('A new one');
});

it('looks at an old video each week, and finds corrected words', async () => {
  const { b, id, world, of } = await begin((w) => void (w.data.videos[0].uploadDate = '2025-02-27 09:00:00'));
  await b.runToEnd(id);
  // Nothing in the list tells of this.
  world.data.videos[0].words = 'Hello Kim, this is Pat Example.';
  b.pass(8 * 86_400_000);
  await b.runToEnd(id);
  expect(of('words vid-1').map((i) => i.text)).toEqual(['Hello Kim, this is Pat.', 'Hello Kim, this is Pat Example.']);
});

it('goes on when a file or a template is refused, and gets them later', async () => {
  const { b, id, world, of } = await begin((w) => {
    w.status.set('/vid-1/film.mp4', 403);
    w.status.set('/v2/templates/tpl-1', 403);
  });
  expect((await b.run(id)).state).toBe('done');
  expect((await b.connection(id)).partError).toMatchObject({ part: 'An e-mail template', message: expect.stringContaining('BombBomb doesn\'t allow this') });
  expect(of('template tpl-1')[0].extra!.withoutContent).toContain('BombBomb doesn\'t allow this');
  expect(b.items()).toHaveLength(spec.items.length);
  world.status.clear();
  b.pass(2 * 3_600_000);
  expect((await b.run(id)).state).toBe('done');
  expect(of('video file vid-1').map((i) => i.files.length)).toEqual([1, 2]);
  expect(of('template tpl-1').at(-1)!.text).toContain('We plant for you.');
});

it('says so when BombBomb doesn\'t find a template of its own list, and never asks for a template by the number of an e-mail', async () => {
  const { b, id, of } = await begin((w) => void w.status.set('/v2/templates/tpl-2', 404));
  expect(await b.run(id)).toMatchObject({ state: 'done', parts: 1 });
  expect((await b.connection(id)).partError).toMatchObject({ part: 'An e-mail template' });
  expect(of('template tpl-2')[0].extra!.withoutContent).toMatch(/^Its content couldn't be fetched/);
  expect(b.requests.some((r) => /templates\/mail/.test(r))).toBe(false);
});

it('copies the videos when e-mails are refused altogether', async () => {
  const { b, id } = await begin((w) => void w.status.set('/v2/emails', 403));
  expect(await b.run(id)).toMatchObject({ state: 'done', parts: 1 });
  expect((await b.connection(id)).partError?.part).toBe('E-mails');
  expect(b.items()).toHaveLength(spec.items.length - 2);
});

it('says so when a list has an unknown form, and doesn\'t take it for an empty one', async () => {
  const { b, id } = await begin((w) => void (w.pack = () => ({ status: 'success' })));
  expect((await b.run(id)).state).toBe('failed');
  expect((await b.connection(id)).lastError?.message).toContain('in a form that the archive doesn\'t know');
  expect(listIn([{ id: 1 }], 'videos')).toHaveLength(1);
  expect(listIn({ status: 'success', info: { videos: [{ id: 1 }] } }, 'videos')).toHaveLength(1);
  expect(listIn({ data: [] }, 'videos')).toEqual([]);
  expect(listIn('no', 'videos')).toBeUndefined();
});

it('misses nothing when a video is deleted between two pages, and keeps no link with a key', async () => {
  const { b, id, world } = await begin();
  let once = true;
  world.before = (r) => {
    if (once && r.path === '/v2/videos' && r.query.pageNumber === '2') {
      once = false;
      world.drop('vid-1');
    }
  };
  await b.runToEnd(id);
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(new Set(b.items().map((i) => i.sourceId))).toEqual(new Set(spec.items));
  expect(b.items().map((i) => b.file(i, i.files[0].name)!.toString()).join('')).not.toContain('sig=');
});

it.each([500, 403, 'cut'] as const)('tells of words that never come (%s), gives them up in time, and asks no more', async (how) => {
  const { b, id, of } = await begin();
  let asked = 0;
  b.disturb = (r) => (r.at !== 'files.example.com/vid-1/words.vtt' ? undefined : (asked++, typeof how === 'number' ? answerJson({}, how) : undefined));
  const cut = how === 'cut' ? breaking(b, (p) => p === '/vid-1/words.vtt') : undefined;
  await b.runToEnd(id);
  expect((await b.connection(id)).partError).toBeDefined();
  const told: string[] = [];
  for (let d = 0; d < 17; d++) {
    b.pass(86_400_000);
    await b.runToEnd(id);
    const c = await b.connection(id);
    expect([c.lastError, c.failures ?? 0]).toEqual([undefined, 0]);
    told.push(c.partError?.message ?? '');
  }
  if (cut) expect(cut.times).toBeGreaterThan(0);
  const given = told.filter((t) => /given up/.test(t));
  asked = 0;
  for (let d = 0; d < 5; d++) {
    b.pass(86_400_000);
    await b.runToEnd(id);
  }
  if (how === 403) {
    // Waits for the right, up to a year.
    expect(given).toEqual([]);
    expect(asked).toBeGreaterThan(0);
  } else {
    expect(given[0]).toMatch(/given up: Words of the video Hello Kim couldn't be fetched in 1[4-6] days/);
    expect(asked).toBeLessThanOrEqual(3);
  }
  expect(of('words vid-1')).toHaveLength(0);
});
