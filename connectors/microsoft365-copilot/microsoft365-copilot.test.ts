import { expect, it } from 'vitest';
import { Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { appValues, between, graphError, microsoft, pageOf, realSize } from '../_shared/microsoft.test-help.js';
import connector from './index.js';

type Interaction = Record<string, any> & { of: string; id: string; createdDateTime: string };

/** A made-up Copilot: Pat has a licence, Kim has none. */
class Copilot implements World {
  now = new Date(0);
  all = fixtureJson<Interaction[]>(import.meta.dirname, 'interactions.json');
  /** Pages as large as at Microsoft. */
  real = false;

  answer(r: FakeRequest): FakeAnswer | undefined {
    const own = microsoft(r);
    if (own) return own;
    const m = /^\/v1\.0\/copilot\/users\/([\w-]+)\/interactionHistory\/getAllEnterpriseInteractions$/.exec(r.path);
    if (!m) return undefined;
    if (m[1] === 'user-kim') return graphError(403, 'Forbidden', 'CopilotLicenseRequired');
    if (r.query.$filter) expect(r.query.$filter).toMatch(/gt .* and createdDateTime lt /);
    const inTime = between(r, 'createdDateTime');
    return pageOf(r, this.all.filter((i) => i.of === m[1] && inTime(i.createdDateTime)).map(({ of: _of, ...i }) => i), this.real ? realSize(r, 10, 100) : 2);
  }
}

const spec: ConnectorSpec<Copilot> = {
  connector,
  fields: appValues,
  world: () => new Copilot(),
  items: ['19:s1@thread.v2 1772359200001', '19:s1@thread.v2 1772359203001', '19:s0@thread.v2 1764547200001'],
  addNew: (w) => {
    const id = String(w.now.getTime());
    w.all.push({ ...structuredClone(w.all[0]), id, createdDateTime: w.now.toISOString() });
    return `19:s1@thread.v2 ${id}`;
  },
  real: () => {
    const world = new Copilot();
    world.real = true;
    for (let i = 0; i < 640; i++) world.all.push({ ...structuredClone(world.all[0]), id: `r${i}`, createdDateTime: new Date(Date.parse('2026-01-10T08:00:00Z') + i * 3_600_000).toISOString() });
    return { world, items: 643 };
  },
  edit: { none: 'Microsoft gives each question and answer once; they don\'t change.' },
  remove: { none: 'The interface doesn\'t report deletions.' },
  attachment: { none: 'Copilot names its sources by link and sends no files.' },
  look: (items) => {
    expect(items.get('19:s1@thread.v2 1772359200001')).toMatchObject({ account: 'user-pat', extra: { person: 'pat@example.com', app: 'BizChat' }, direction: 'out', text: 'What should I plant in March?', sender: { name: 'Pat Example' } });
    expect(items.get('19:s1@thread.v2 1772359203001')).toMatchObject({ direction: 'in', text: 'Peas and spinach.', sender: { name: 'Microsoft 365 Chat' }, extra: { sources: 'seeds.csv' } });
    expect(items.get('19:s0@thread.v2 1764547200001')).toMatchObject({ extra: { app: 'Word', context: 'letter.docx' } });
  },
};
describeConnector(import.meta.dirname, spec);

it('names a chosen person without a licence, and copies the others', async () => {
  const b = new Bench(spec, new Copilot());
  const k = await b.connect({ ...appValues, people: 'kim@example.com, pat@example.com' });
  expect(await b.run(k.id)).toMatchObject({ state: 'done', parts: 1 });
  expect(b.items()).toHaveLength(3);
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'kim@example.com', message: expect.stringContaining('This person has no Microsoft 365 Copilot licence.') });
});

it('finds an answer that Microsoft shows hours after it was given', async () => {
  const w = new Copilot();
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  b.pass(6 * 3_600_000);
  await b.runToEnd(k.id);
  w.all.push({ ...structuredClone(w.all[0]), id: 'late', createdDateTime: new Date(w.now.getTime() - 5 * 3_600_000).toISOString() });
  b.pass(3_600_000);
  expect((await b.runToEnd(k.id)).stored).toBe(1);
});
