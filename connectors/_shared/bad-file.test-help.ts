/** A single file that can't be had must never stop a connection, and must come once the service has it again. */
import { expect, it } from 'vitest';
import { breaking } from '../../core/careful/breaking.test-help.js';
import { answerJson, Bench, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';

export interface BadFile<W extends World> {
  /** The requests for this one file. */
  readonly is: (r: FakeRequest) => boolean;
  /** What is stored although the file can't be had: every `sourceId` of the world. Left out: `items` of the kit. */
  readonly items?: readonly string[];
  /** Where the file belongs, its name, and its bytes. Left out: the `attachment` of the kit. */
  readonly item?: string;
  readonly name?: string;
  readonly data?: string | Uint8Array;
  /** The world, if it isn't the usual one. */
  readonly world?: () => W;
  /** How this service answers with a status. */
  readonly answer?: (status: number) => FakeAnswer;
  /** Beside the usual ones. */
  readonly statuses?: readonly number[];
  /** So long the service is in trouble, and so long after it the file is there at the latest, in hours. */
  readonly trouble?: number;
  readonly within?: number;
}

const HOUR = 3_600_000;

/** The same data so many days earlier. What is old can only come by the list of files in trouble, not by a second look. */
export const older = <T>(data: T, days = 30): T => JSON.parse(JSON.stringify(data).replace(/\b20\d\d-\d\d-\d\d(?=[T ])/g, (d) => new Date(Date.parse(d) - days * 24 * HOUR).toISOString().slice(0, 10))) as T;

export function describeBadFile<W extends World>(what: string, spec: ConnectorSpec<W>, o: BadFile<W>): void {
  const answer = o.answer ?? ((status: number) => answerJson({ message: 'Not now.' }, status));
  const start = async () => {
    const b = new Bench(spec, (o.world ?? spec.world)());
    return { b, k: await b.connect() };
  };
  const ids = (b: Bench<W>) => [...new Set(b.items().map((i) => i.sourceId))].sort();
  const all = [...new Set(o.items ?? spec.items)].sort();
  const file = { ...spec.attachment, ...o } as { item: string; name: string; data: string | Uint8Array };

  it.each([401, 403, 404, 500, ...(o.statuses ?? [])])(`${what}: copies everything else when it answers %i, for days`, async (status) => {
    const { b, k } = await start();
    let asked = 0;
    b.disturb = (r) => (o.is(r) ? (asked++, answer(status)) : undefined);
    // A run that fails ends the test here.
    await b.runToEnd(k.id);
    expect(asked).toBeGreaterThan(0);
    expect(ids(b)).toEqual(all);
    for (let d = 0; d < 3; d++) {
      b.pass(24 * HOUR);
      await b.runToEnd(k.id);
    }
    expect((await b.connection(k.id)).lastError).toBeUndefined();
    expect(b.mails.filter((m) => /doesn't work|works again/i.test(m.subject))).toEqual([]);
  });

  it(`${what}: copies everything else when its server doesn't answer`, async () => {
    const { b, k } = await start();
    const fetch = b.world.answer.bind(b.world);
    b.world.answer = (r) => {
      if (o.is(r)) throw new TypeError('fetch failed');
      return fetch(r);
    };
    await b.runToEnd(k.id);
    expect(ids(b)).toEqual(all);
    expect((await b.connection(k.id)).lastError).toBeUndefined();
  });

  it(`${what}: stops nothing when it breaks off in the middle each time, and comes later`, async () => {
    const { b, k } = await start();
    const paths = new Set<string>();
    b.disturb = (r) => void (o.is(r) && paths.add(decodeURIComponent(r.path)));
    const cut = breaking(b, (path) => paths.has(path));
    const files = () => b.items().filter((i) => i.sourceId === file.item).filter((i) => i.files.some((f) => f.name === file.name));
    const days = async (n: number) => {
      for (let d = 0; d < n; d++) {
        b.pass(24 * HOUR);
        await b.runToEnd(k.id);
        const c = await b.connection(k.id);
        expect([c.lastError, c.failures ?? 0]).toEqual([undefined, 0]);
      }
    };
    await b.runToEnd(k.id);
    expect(cut.times).toBeGreaterThan(0);
    expect(ids(b)).toEqual(all);
    expect(files()).toEqual([]);
    await days(2);
    // Where the file is an item of its own, or all there is of it, the item itself comes later.
    const without = b.items().filter((i) => i.sourceId === file.item);
    if (without.length) expect(JSON.stringify(without.map((i) => i.missing))).toMatch(/again/);
    expect(b.items().filter((i) => i.completes)).toEqual([]);
    const [before, had] = [new Set(b.items().map((i) => i.id)), new Set(ids(b))];
    cut.when = () => false;
    await days(3);
    expect(files()).toHaveLength(1);
    expect(Buffer.from(b.file(files()[0], file.name)!).equals(Buffer.from(file.data))).toBe(true);
    // Only this one, or what was in it, came. Nothing came twice.
    const came = b.items().filter((i) => !before.has(i.id)).map((i) => i.sourceId);
    expect(new Set(came).size).toBe(came.length);
    expect(came.filter((id) => had.has(id) && id !== file.item)).toEqual([]);
    await days(3);
    expect(files()).toHaveLength(1);
  });

  it(`${what}: is fetched later when the service had a fault for some hours`, async () => {
    const { b, k } = await start();
    b.disturb = (r) => (o.is(r) ? answer(503) : undefined);
    const has = () => b.items().filter((i) => i.sourceId === file.item).some((i) => {
      const f = b.file(i, file.name);
      return f !== undefined && Buffer.from(f).equals(Buffer.from(file.data));
    });
    for (let h = 0; h <= (o.trouble ?? 2); h++) {
      await b.runToEnd(k.id);
      b.pass(HOUR);
    }
    expect(has()).toBe(false);
    b.disturb = undefined;
    for (let h = 0; h < (o.within ?? 48) && !has(); h += 3) {
      b.pass(3 * HOUR);
      await b.runToEnd(k.id);
    }
    expect(has(), 'the file came in the end').toBe(true);
    // Nothing is stored again and again.
    const n = b.items().length;
    for (let d = 0; d < 3; d++) {
      b.pass(24 * HOUR);
      await b.runToEnd(k.id);
    }
    expect(b.items()).toHaveLength(n);
  });
}
