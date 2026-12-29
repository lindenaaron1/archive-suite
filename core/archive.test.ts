import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { shownInBrowser } from './api/archive.js';
import { checkItem, isKnown, keep, readItem, seenAgain, versionsOf } from './archive.js';
import { Problem, type Captured } from './contract.js';
import { sourceKey } from './item.js';
import { restoreRows } from './search/indexer.js';
import { MemoryFiles, MemoryTable } from './store/memory.js';
import type { Change, NewRow } from './store/types.js';

const hash = async (s: AsyncIterable<Uint8Array>) => { const h = createHash('sha256'); for await (const p of s) h.update(p); return h.digest('hex'); };
const origin = { connector: 'example', service: 'Example', connection: { id: 'c1', name: 'My example' }, way: 'connection' as const };
const message = (o: Partial<Captured> = {}): Captured => ({ sourceId: 'm1', version: '1', kind: 'message', account: 'pat@example.com', sentAt: '2026-03-01T10:00:00Z', text: 'Lunch?', original: { name: 'm1.json', type: 'application/json', data: '{"id":"m1"}' }, ...o });

let archive: MemoryFiles, table: MemoryTable, deps: { archive: MemoryFiles; table: MemoryTable; now: () => Date };
beforeEach(() => {
  archive = new MemoryFiles();
  table = new MemoryTable();
  deps = { archive, table, now: () => new Date('2026-03-02T12:00:00Z') };
});

describe('keeping an item', () => {
  it('stores the original, the files, item.json and the rows, once', async () => {
    const m = message({ attachments: [{ name: 'a.txt', data: Buffer.from('one') }, { name: 'A.txt', data: Buffer.from('two') }] });
    const r = await keep(deps, origin, m);
    expect(r).toMatchObject({ result: 'stored', versionNumber: 1 });
    const folder = `items/example/2026/03/01/${r.id}/`;
    expect([...archive.all.keys()].sort()).toEqual([`${folder}files/2-A.txt`, `${folder}files/a.txt`, `${folder}item.json`, `${folder}original/m1.json`].sort());
    expect(await keep(deps, origin, m)).toEqual({ result: 'known', id: r.id, versionNumber: 1 });
    expect(archive.all.size).toBe(4);
    expect(await isKnown(deps, 'example', m)).toBe(true);
    expect(await isKnown(deps, 'example', message({ version: '2' }))).toBe(false);
    const { item } = (await readItem(deps, r.id))!;
    expect(item).toMatchObject({ format: 1, kind: 'message', sentAt: '2026-03-01T10:00:00.000Z', sentAtKnown: true, capturedAt: '2026-03-02T12:00:00.000Z', byHand: false });
    expect(JSON.stringify([...table.rows.values()])).not.toContain('Lunch');
  });

  it('writes down a media type only, whatever the sender wrote in its place', async () => {
    const sent = ['image/пнг', 'video/mp4, text/html', 'image/png\r\nx-made-up: 1', 'TEXT/Plain; Charset="UTF-8"; name="x"', '', undefined];
    const r = await keep(deps, origin, message({ original: { name: 'm1.json', type: 'application/json\u0000', data: '{}' }, attachments: sent.map((type, i) => ({ name: `f${i}.png`, type, data: Buffer.from(String(i)) })) }));
    const { item } = (await readItem(deps, r.id))!;
    const files = item.files.filter((x) => x.role === 'attachment');
    expect(files.map((x) => x.type)).toEqual(['image/png', 'image/png', 'image/png', 'text/plain; charset=utf-8', 'image/png', 'image/png']);
    expect(files.map((x) => x.typeAsSent)).toEqual(['image/пнг', 'video/mp4, text/html', 'image/png\r\nx-made-up: 1', undefined, undefined, undefined]);
    expect(item.files[0]).toMatchObject({ role: 'original', type: 'application/json', typeAsSent: 'application/json\u0000' });
    // Every type that reaches the store can stand in a header.
    for (const [key, x] of archive.all) expect(x.type, key).toMatch(/^[a-z0-9!#$&^_.+\/-]+(; charset=[a-z0-9._:-]+)?$/);

    // Only a whole, plain type is shown by the browser; everything else is downloaded.
    expect(['image/png', 'application/pdf', 'video/mp4', 'audio/mpeg; codecs=mp3'].map(shownInBrowser)).toEqual([true, true, true, true]);
    expect(['video/mp4, text/html', 'video/mp4 text/html', 'image/svg+xml', 'text/html', 'image/pngx', 'application/pdf+html', 'video/', ''].map(shownInBrowser)).toEqual([false, false, false, false, false, false, false, false]);
  });

  it('makes versions out of edits and only writes a deletion down', async () => {
    const a = await keep(deps, origin, message());
    const b = await keep(deps, origin, message({ version: '2', text: 'Dinner?' }));
    const c = await keep(deps, origin, message({ version: undefined, kind: 'deletion', sentAt: '2026-03-02T09:00:00Z', text: undefined }));
    expect([a, b, c].map((x) => x.versionNumber)).toEqual([1, 2, 3]);
    expect((await readItem(deps, b.id))!.item).toMatchObject({ kind: 'edit', previousVersion: a.id });
    expect((await readItem(deps, a.id))!.item.text).toBe('Lunch?');
    expect(await versionsOf(deps, sourceKey('example', 'pat@example.com', 'm1'))).toMatchObject({ deletedAt: '2026-03-02T09:00:00.000Z', versions: [{ kind: 'message' }, { kind: 'edit' }, { kind: 'deletion' }] });
  });

  it('gives every version its own number when many come at once', async () => {
    const all = await Promise.all(['1', '2', '3', '4'].map((version) => keep(deps, origin, message({ version }))));
    expect(all.map((x) => x.versionNumber).sort()).toEqual([1, 2, 3, 4]);
    // What each item.json says is what the rows say, so the history can be made again from the archive alone.
    const items = await Promise.all(all.map(async (x) => (await readItem(deps, x.id))!.item));
    expect(items.map((i) => i.versionNumber)).toEqual(all.map((x) => x.versionNumber));
    const source = sourceKey('example', items[0].account, items[0].sourceId);
    const numbers = async (table: MemoryTable) => (await table.query<{ pk: string; sk: string; id: string }>(`SRC#${source}`, { begins: 'V#' })).rows.map((r) => [r.sk, r.id]);
    const before = (await versionsOf(deps, source)).versions.map((v) => v.id);
    expect(before).toHaveLength(4);
    expect(await numbers(table)).toEqual([1, 2, 3, 4].map((n) => [`V#00000${n}`, items.find((i) => i.versionNumber === n)!.id]));
    const again = { archive, table: new MemoryTable(), now: deps.now };
    for (const key of [...archive.all.keys()].filter((k) => k.endsWith('/item.json')).reverse()) await restoreRows(again, key);
    expect((await versionsOf(again, source)).versions.map((v) => v.id).sort()).toEqual([...before].sort());
    expect(await numbers(again.table)).toEqual(await numbers(table));
    const newest = items.find((i) => i.versionNumber === 4)!;
    expect(await again.table.get(`SRC#${source}`, 'HEAD')).toMatchObject({ n: 4, latest: newest.id });
  });

  it('counts as kept only when all of it is there, and finishes a broken run', async () => {
    let fail = true;
    const m = message({ attachments: [{ name: 'a.txt', data: async () => { if (fail) throw new Problem('network', 'x'); return Buffer.from('one'); } }] });
    await expect(keep(deps, origin, m)).rejects.toThrow();
    expect(await isKnown(deps, 'example', m)).toBe(false);
    fail = false;
    expect((await keep(deps, origin, m)).result).toBe('stored');
    // Broke off after item.json and before the rows: the first item.json counts.
    table.rows.clear();
    const later = { ...deps, now: () => new Date('2026-03-05T12:00:00Z') };
    const r = await keep(later, origin, m);
    expect(r.result).toBe('stored');
    expect((await readItem(deps, r.id))!.row.capturedAt).toBe('2026-03-02T12:00:00.000Z');
    expect((await checkItem(deps, r.id, hash))!.ok).toBe(true);
  });

  it('keeps an item without a file the service has lost, and says so', async () => {
    const r = await keep(deps, origin, message({ attachments: [{ name: 'old.png', data: async () => { throw new Problem('gone', 'The service no longer has this file.'); } }] }));
    expect((await readItem(deps, r.id))!.item.missing).toEqual([{ name: 'old.png', reason: 'The service no longer has this file.' }]);
  });

  it('keeps what was copied before a run broke off, also when the service has deleted the message by the next try', async () => {
    let broken = true;
    const gone = async (): Promise<never> => { throw new Problem('gone', 'The service no longer has it.'); };
    const m = (o: Partial<Captured>) => message({ version: '1', ...o });
    const files = [{ name: 'a.txt', data: async () => Buffer.from('one') }, { name: 'b.txt', data: async () => { if (broken) throw new Problem('network', 'x'); return gone(); } }];
    await expect(keep(deps, origin, m({ original: { name: 'm1.eml', type: 'message/rfc822', data: async () => Buffer.from('the mail') }, attachments: files }))).rejects.toThrow();
    expect([...archive.all.keys()].filter((k) => k.endsWith('m1.eml'))).toHaveLength(1);

    broken = false;
    const r = await keep(deps, origin, m({ original: { name: 'm1.eml', type: 'message/rfc822', data: gone }, attachments: [{ name: 'a.txt', data: gone }, files[1]] }));
    expect(r.result).toBe('stored');
    const { item } = (await readItem(deps, r.id))!;
    expect(item.files.map((f) => [f.path, f.type])).toEqual([['original/m1.eml', 'message/rfc822'], ['files/a.txt', 'text/plain']]);
    expect(item.missing).toEqual([{ name: 'b.txt', reason: 'The service no longer has it.' }]);
    expect((await checkItem(deps, r.id, hash))!.ok).toBe(true);

    // Nothing was copied before: there is nothing to keep, and the number is free again.
    expect(await keep(deps, origin, m({ version: '2', original: { name: 'm1.eml', type: 'message/rfc822', data: gone } }))).toMatchObject({ result: 'gone', versionNumber: 0 });
    expect((await table.query(`SRC#${sourceKey('example', 'pat@example.com', 'm1')}`, { begins: 'V#' })).rows).toHaveLength(1);
  });

  it('the row about the whole message never goes back when two versions are stored at the same moment', async () => {
    await keep(deps, origin, message({ version: '1' }));
    const source = sourceKey('example', 'pat@example.com', 'm1');
    // While version 2 is between reading and writing that row, a deletion is stored from beginning to end.
    let between: (() => Promise<unknown>) | undefined = () => keep(deps, origin, message({ version: 'deleted', kind: 'deletion', sentAt: '2026-03-02T11:00:00Z' }));
    class Slow extends MemoryTable {
      override readonly rows = table.rows;
      override get = async <T>(pk: string, sk: string): Promise<T | undefined> => {
        const row = await table.get<T>(pk, sk);
        if (sk === 'HEAD' && between) {
          const other = between;
          between = undefined;
          await other();
        }
        return row;
      };
      override put = table.put.bind(table);
      override putAll = (rows: readonly NewRow[]) => table.putAll(rows);
      override change = (pk: string, sk: string, c: Change) => table.change(pk, sk, c);
      override query = table.query.bind(table);
    }
    const second = await keep({ ...deps, table: new Slow() }, origin, message({ version: '2', text: 'Dinner?' }));
    expect(second).toMatchObject({ result: 'stored', versionNumber: 2 });
    const { versions } = await versionsOf(deps, source);
    expect(versions.map((v) => v.kind)).toEqual(['message', 'edit', 'deletion']);
    expect(await table.get(`SRC#${source}`, 'HEAD')).toEqual({ pk: `SRC#${source}`, sk: 'HEAD', n: 3, latest: versions[2].id, deletedAt: '2026-03-02T11:00:00.000Z' });
  });

  it('uses the time of the copy when the service gives none', async () => {
    const r = await keep(deps, origin, message({ sentAt: undefined }));
    expect((await readItem(deps, r.id))!.item).toMatchObject({ sentAtKnown: false, sentAt: '2026-03-02T12:00:00.000Z' });
  });
});

describe('making the rows again from the archive alone', () => {
  const rowsOf = (t: MemoryTable) => [...t.rows.values()].filter((r) => r.pk !== 'INDEXQ').sort((a, b) => (`${a.pk} ${a.sk}` < `${b.pk} ${b.sk}` ? -1 : 1));
  const jsons = () => [...archive.all.keys()].filter((k) => k.endsWith('/item.json')).sort();

  it('comes to the same rows wherever it broke off before', async () => {
    await keep(deps, origin, message({ version: '1' }));
    await keep(deps, origin, message({ version: '2', text: 'Dinner?' }));
    await keep(deps, origin, message({ version: 'deleted', kind: 'deletion', sentAt: '2026-03-02T09:00:00Z' }));
    const whole = rowsOf(table);
    /** Breaks down when it is to write for the (n+1)th time. */
    class Breaks extends MemoryTable {
      left = Infinity;
      private one(): void {
        if (this.left <= 0) throw new Error('broke off');
        this.left -= 1;
      }
      override async putAll(rows: readonly NewRow[]) { this.one(); return super.putAll(rows); }
      override async change(pk: string, sk: string, c: Change) { this.one(); return super.change(pk, sk, c); }
    }
    let breaks = 0;
    for (let n = 0; ; n++) {
      const again = new Breaks();
      again.left = n;
      let whole1 = true;
      for (const key of jsons()) await restoreRows({ archive, table: again }, key).catch(() => (whole1 = false));
      again.left = Infinity;
      for (const key of jsons()) await restoreRows({ archive, table: again }, key);
      expect(rowsOf(again), `broke off after ${n} writes`).toEqual(whole);
      if (whole1) break;
      breaks += 1;
    }
    // At the least: a row for each of the three versions, one for the whole message, and the three items' own rows.
    expect(breaks).toBeGreaterThanOrEqual(7);
  });

  it('finishes an item whose run broke off between its item.json and its rows', async () => {
    const first = await keep(deps, origin, message());
    const source = sourceKey('example', 'pat@example.com', 'm1');
    // As the broken run left it: the number is taken, and nothing else is written.
    const { folder } = (await table.get<{ folder: string }>(`ITEM#${first.id}`, 'META'))!;
    table.rows.clear();
    await table.put({ pk: `SRC#${source}`, sk: 'V#000001', id: first.id, folder, capturedAt: '2026-03-02T12:00:00.000Z', pending: true });
    await restoreRows(deps, `${folder}item.json`);
    expect((await versionsOf(deps, source)).versions.map((v) => v.id)).toEqual([first.id]);
  });

  it('still knows that a deleted message is there again, and that it was deleted once more', async () => {
    const at = (time: string) => ({ ...deps, now: () => new Date(time) });
    const source = sourceKey('example', 'pat@example.com', 'm1');
    const restored = async () => {
      const again = new MemoryTable();
      for (const key of jsons()) await restoreRows({ archive, table: again }, key);
      expect(rowsOf(again)).toEqual(rowsOf(table));
      return versionsOf({ table: again }, source);
    };
    await keep(at('2026-03-02T10:00:00Z'), origin, message());
    await keep(at('2026-03-02T11:00:00Z'), origin, message({ version: 'deleted', kind: 'deletion', sentAt: '2026-03-02T10:59:00Z' }));
    expect(await restored()).toMatchObject({ deletedAt: '2026-03-02T10:59:00.000Z' });
    await seenAgain(at('2026-03-02T12:00:00Z'), 'example', message());
    expect((await restored()).backAt).toBe('2026-03-02T12:00:00.000Z');
    expect((await restored()).deletedAt).toBeUndefined();
    await seenAgain(at('2026-03-02T13:00:00Z'), 'example', message({ kind: 'deletion' }));
    expect(await restored()).toMatchObject({ deletedAt: '2026-03-02T10:59:00.000Z' });
    expect((await restored()).backAt).toBeUndefined();
    // A row that was made before the note was known takes it over.
    await seenAgain(at('2026-03-02T14:00:00Z'), 'example', message());
    const deletion = (await versionsOf(deps, source)).versions[1].id;
    const { folder } = (await readItem(deps, deletion))!.row;
    await table.change(`SRC#${source}`, 'V#000002', { remove: ['backAt'] });
    await restoreRows(deps, `${folder}item.json`);
    expect((await versionsOf(deps, source)).backAt).toBe('2026-03-02T14:00:00.000Z');

    // It came back in a newer state and is deleted once more. The deletion is the same one, so it is only sent again.
    await keep(at('2026-03-02T15:00:00Z'), origin, message({ version: 'v2', text: 'Changed' }));
    expect(await restored()).toMatchObject({ backAt: '2026-03-02T15:00:00.000Z' });
    await seenAgain(at('2026-03-02T16:00:00Z'), 'example', message({ kind: 'deletion' }));
    const once = await restored();
    expect(once).toMatchObject({ deletedAt: '2026-03-02T16:00:00.000Z' });
    expect(once.backAt).toBeUndefined();
    expect(once.versions.map((v) => v.kind)).toEqual(['message', 'deletion', 'edit']);
    // Sent once more, nothing changes. Back again, as it was or in a newer state, the mark goes.
    await seenAgain(at('2026-03-02T17:00:00Z'), 'example', message({ kind: 'deletion' }));
    expect(await restored()).toEqual(once);
    await seenAgain(at('2026-03-02T18:00:00Z'), 'example', message());
    expect((await restored()).backAt).toBe('2026-03-02T18:00:00.000Z');
    await seenAgain(at('2026-03-02T19:00:00Z'), 'example', message({ kind: 'deletion' }));
    expect(await restored()).toMatchObject({ deletedAt: '2026-03-02T19:00:00.000Z' });
    await keep(at('2026-03-02T20:00:00Z'), origin, message({ version: 'v3', text: 'Changed again' }));
    expect((await restored()).backAt).toBe('2026-03-02T20:00:00.000Z');
    expect((await restored()).deletedAt).toBeUndefined();
  });
});

describe('checking an item', () => {
  it('finds a changed, a missing and a changed item.json', async () => {
    const r = await keep(deps, origin, message({ attachments: [{ name: 'a.txt', data: Buffer.from('one') }] }));
    expect((await checkItem(deps, r.id, hash))!).toMatchObject({ ok: true, files: [{ ok: true }, { ok: true }, { ok: true }] });
    const key = [...archive.all.keys()].find((k) => k.endsWith('a.txt'))!;
    await archive.put(key, Buffer.from('two'), { type: 'text/plain' });
    expect((await checkItem(deps, r.id, hash))!.files.filter((f) => !f.ok).map((f) => f.path)).toEqual(['files/a.txt']);
    await archive.remove(key);
    expect((await checkItem(deps, r.id, hash))!.files.find((f) => !f.ok)).toMatchObject({ found: null });
    await archive.put([...archive.all.keys()].find((k) => k.endsWith('item.json'))!, Buffer.from('{broken'), { type: 'application/json' });
    expect((await checkItem(deps, r.id, hash))!).toMatchObject({ ok: false, files: [{ path: 'item.json', ok: false }] });
    expect(await checkItem(deps, '../x', hash)).toBeUndefined();
  });
});
