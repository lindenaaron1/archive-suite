import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector, { wordsIn } from './index.js';

type Stored = Record<string, any>;

/** A made-up storage of 8x8 with two regions. Two objects a page; with `real` as many as are asked for, 100 at most. */
class Storage implements World {
  now = new Date(0);
  objects: Stored[] = fixtureJson<Stored[]>(import.meta.dirname, 'objects.json').map((o) => ({ ...o, region: o.id === 'cc-1' ? 'uk' : 'us-east' }));
  refused = new Set<string>();
  broken = '';
  real = false;
  private n = 0;

  private time = () => this.now.toISOString().slice(0, 19);
  add(): string {
    const id = `new-${++this.n}`;
    this.objects.push({ ...structuredClone(this.objects[0]), id, objectName: `${id}.mp3`, checksum: `md5-${id}`, createdTime: this.time(), updatedTime: this.time() });
    return id;
  }
  change(id: string, set: Stored): string {
    Object.assign(this.objects.find((o) => o.id === id)!, set, { updatedTime: this.time() });
    return id;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.url.host !== 'api.8x8.com') return undefined;
    if (r.path === '/oauth/v2/token') {
      const good = r.headers.authorization === `Basic ${Buffer.from('made-up-key-1:made-up-secret-1').toString('base64')}` && r.form.grant_type === 'client_credentials';
      return good ? answerJson({ access_token: '8x8-token-1', token_type: 'BearerToken', expires_in: '1799', status: 'approved' }) : answerJson({ error: 'invalid_client' }, 401);
    }
    if (r.method !== 'GET' || r.headers.authorization !== 'Bearer 8x8-token-1') return answerJson({}, 401);
    const [, , region, version, what, id, content] = r.path.split('/');
    if (version !== 'v3') return answerJson({}, 404);
    if (what === 'regions') return answerJson(['us-east', 'uk']);
    if (region === this.broken) return answerJson({}, 403);
    const show = ({ content: _c, region: _r, ...o }: Stored) => o;
    if (id) {
      const o = this.objects.find((x) => x.id === id && x.region === region);
      if (!o) return answerJson({}, 404);
      if (!content) return answerJson(show(o));
      return o.objectState === 'ARCHIVED' || this.refused.has(id) ? answerJson({}, 403) : answerFile(o.content, o.mimeType);
    }
    const f = (name: string, op: string) => Number(new RegExp(`${name}=${op}=(\\d+)`).exec(r.query.filter)?.[1] ?? (op === 'ge' ? 0 : Infinity));
    const inside = (t: string, name: string) => Date.parse(`${t}Z`) >= f(name, 'ge') && Date.parse(`${t}Z`) <= f(name, 'le');
    if (!r.query.filter.includes('objectState=in=(ARCHIVED,AVAILABLE)') || r.query.sortDirection !== 'DESC') return answerJson({}, 400);
    const all = this.objects.filter((o) => o.region === region && inside(o.updatedTime, 'updatedTime') && inside(o.createdTime, 'createdTime')).sort((a, b) => b.createdTime.localeCompare(a.createdTime));
    const size = this.real ? Math.min(Number(r.query.limit ?? 20), 100) : 2;
    const from = Number(r.query.pageKey) * size;
    return answerJson({ content: all.slice(from, from + size).map(show), pageKey: Number(r.query.pageKey) + 1, pageSize: size, lastPage: from + size >= all.length });
  }
}

/** 260 recordings, one every ten minutes. */
function large(): Storage {
  const w = new Storage();
  w.real = true;
  const first = Date.parse('2026-02-20T00:00:00Z');
  w.objects = Array.from({ length: 260 }, (_x, i) => {
    const at = new Date(first + i * 600_000).toISOString().slice(0, 19);
    return { ...structuredClone(w.objects[0]), id: `many-${i}`, objectName: `many-${i}.mp3`, checksum: `md5-many-${i}`, createdTime: at, updatedTime: at };
  });
  return w;
}

const spec: ConnectorSpec<Storage> = {
  connector,
  fields: { key: 'made-up-key-1', secret: 'made-up-secret-1' },
  world: () => new Storage(),
  items: ['rec-1', 'txt-1', 'vm-1', 'cc-1', 'old-1'],
  addNew: (w) => w.add(),
  edit: (w) => w.change('txt-1', { checksum: 'md5-corrected', content: '{"text":"Hello, this is Pat Example."}', storedBytes: 38 }),
  remove: { none: '8x8 doesn\'t say that a file was deleted.' },
  attachment: { item: 'vm-1', name: 'vm-1.mp3', data: 'made-up sound vm-1' },
  real: () => ({ world: large(), items: 260 }),
  look: (items) => {
    expect(items.get('rec-1')).toMatchObject({ account: '0012J00002EXAMPLE', kind: 'recording', direction: 'out', sentAt: '2026-02-27T21:20:00.000Z', sender: { name: 'Pat Example', address: 'pat@example.com' }, recipients: [{ address: '+15555550123' }], conversation: { id: 'call-1' }, extra: { seconds: 63 } });
    expect(items.get('txt-1')).toMatchObject({ kind: 'file', text: 'Hello, this is Pat.\nWe bring the plants.', title: 'Transcript, Pat Example', conversation: { id: 'call-1' } });
    expect(items.get('vm-1')).toMatchObject({ direction: 'in', sentAt: '2026-02-28T08:00:00.000Z', sender: { name: 'Kim Example', address: '+15555550124' } });
    expect(items.get('cc-1')).toMatchObject({ title: 'Call recording (contact center), Garden help', extra: { region: 'uk' } });
    expect(items.get('old-1')!.missing?.[0].reason).toContain('cold storage');
  },
};
describeConnector(import.meta.dirname, spec);

describeBadFile('a file', spec, { is: (r) => r.path.includes('/objects/vm-1/'), item: 'vm-1', name: 'vm-1.mp3', data: 'made-up sound vm-1' });
describeBadFile('a transcript', spec, { is: (r) => r.path.includes('/objects/txt-1/'), item: 'txt-1', name: 'call-1-owner.json', data: new Storage().objects.find((o) => o.id === 'txt-1')!.content });

it('always asks for a list with a range of createdTime, because large ones fail without it', async () => {
  const { b, id, world } = await begin();
  await b.runToEnd(id);
  world.add();
  b.pass(20 * 60_000);
  await b.runToEnd(id);
  const lists = b.requests.filter((r) => /\/objects\?/.test(r)).map((r) => new URL(r.split(' ')[1]).searchParams.get('filter')!);
  expect(lists.length).toBeGreaterThan(3);
  for (const f of lists) expect(f).toMatch(/(^|;)createdTime=le=\d+;/);
});

async function begin(set?: (w: Storage) => void) {
  const world = new Storage();
  set?.(world);
  const b = new Bench(spec, world);
  const { id } = await b.connect();
  const of = (sourceId: string) => b.items().filter((i) => i.sourceId === sourceId).sort((x, y) => x.versionNumber - y.versionNumber);
  return { b, id, world, of };
}

it('copies a recording when it was restored, and makes no new version when one goes to cold storage', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  world.change('old-1', { objectState: 'AVAILABLE' });
  world.change('rec-1', { objectState: 'ARCHIVED' });
  b.pass(20 * 60_000);
  expect((await b.runToEnd(id)).stored).toBe(1);
  expect(of('old-1').map((i) => i.files.length)).toEqual([1, 2]);
  expect(of('rec-1')).toHaveLength(1);
});

it('loses nothing when files are deleted while it reads, or many are from the same second', async () => {
  const { b, id, world } = await begin((w) => {
    const one = w.objects[0];
    w.objects = Array.from({ length: 9 }, (_x, i) => ({ ...structuredClone(one), id: `n${i}`, createdTime: i < 5 ? '2026-02-20T10:00:00' : `2026-02-1${i}T10:00:00`, updatedTime: '2026-02-20T10:00:00' }));
  });
  let asked = 0;
  b.disturb = (r) => {
    // The second page of the list.
    if (r.path.endsWith('us-east/v3/objects') && ++asked === 2) world.objects = world.objects.filter((o) => o.id !== 'n0');
    return undefined;
  };
  await b.runToEnd(id);
  expect(asked).toBeGreaterThan(1);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(['n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8']);
});

it('goes on with the other region, and with the other files, when one is refused', async () => {
  const { b, id, world, of } = await begin((w) => {
    w.broken = 'uk';
    w.refused.add('vm-1');
  });
  expect(await b.run(id)).toMatchObject({ state: 'done', parts: 2 });
  expect((await b.connection(id)).partError).toMatchObject({ part: 'Region uk', kind: 'permission' });
  expect(b.items()).toHaveLength(4);
  world.broken = '';
  world.refused.clear();
  b.pass(2 * 3_600_000);
  expect((await b.run(id)).state).toBe('done');
  expect(of('vm-1').map((i) => i.files.length)).toEqual([1, 2]);
  expect(of('vm-1')[1].completes).toBe(of('vm-1')[0].id);
  expect((await b.connection(id)).partError).toBeUndefined();
  expect(b.items()).toHaveLength(6);
});

it('says in Test that the files can\'t be opened, and not only later', async () => {
  const { b, id, world } = await begin();
  for (const o of world.objects) world.refused.add(o.id);
  const r = await b.test(id);
  expect(r.ok).toBe(false);
  expect(r.message).toContain('Call Recording & Storage');
});

it('finds the words of a transcript in any layout', () => {
  expect(wordsIn([{ channel: 1, words: [{ w: 'x' }], transcript: ' Good morning. ' }, { alternatives: [{ text: 'Good morning.' }, { text: 'Bye.' }] }])).toBe('Good morning.\nBye.');
  expect(wordsIn('text')).toBe('');
});

it('says how long 8x8 keeps recordings, and how chats and texts can be had by hand', () => {
  const about = JSON.parse(readFileSync(new URL('./about.json', import.meta.url), 'utf8'));
  expect(about.limits).toContain('storage policy');
  expect(about.misses).toContain('Audit Management');
});
