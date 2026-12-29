import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import archiver from 'archiver';
import { describe, expect, it } from 'vitest';
import { Problem, type Captured, type Cursor, type Json } from './contract.js';
import { csvRecords, CsvReader, parseCsv } from './csv.js';
import { isoDate, randomId, stableJson, versionOf } from './ids.js';
import { atOnce, nextLink, walkTime } from './paging.js';
import { htmlToText, safeName, tidyText, typeOfName } from './text.js';
import { dateOrderOf, readLength, readTime } from './time.js';
import { childText, inside, xmlElements } from './xml.js';
import { openZip } from './zip.js';
import { readTar } from './tar.js';
import { collect } from './store/memory.js';
import { makeTar, makeZip } from './parts.test-help.js';

/** A ZIP with one file, which may say a wrong checksum or length. */
function zipOf(data: Buffer, method: 0 | 8, says: { readonly crc?: number; readonly size?: number } = {}): Buffer {
  const name = Buffer.from('notes/a.txt');
  const packed = method ? deflateRawSync(data) : data;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(name.length, 26);
  const dir = Buffer.alloc(46);
  dir.writeUInt32LE(0x02014b50, 0);
  dir.writeUInt16LE(method, 10);
  dir.writeUInt32LE(says.crc ?? crc32(data), 16);
  dir.writeUInt32LE(packed.length, 20);
  dir.writeUInt32LE(says.size ?? data.length, 24);
  dir.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + name.length, 12);
  end.writeUInt32LE(30 + name.length + packed.length, 16);
  return Buffer.concat([local, name, packed, dir, name, end]);
}

describe('fingerprints and dates', () => {
  it('give the same version whatever the order and without the changing parts', () => {
    expect(stableJson({ b: 1, a: [{ d: undefined, c: 'x' }] })).toBe('{"a":[{"c":"x"}],"b":1}');
    expect(versionOf({ a: 1, read: true }, ['read'])).toBe(versionOf({ read: false, a: 1 }, ['read']));
    expect(versionOf({ a: 1 })).not.toBe(versionOf({ a: 2 }));
    expect(randomId(40)).toMatch(/^[a-z2-9]{40}$/);
  });
  it('understand what services send', () => {
    const t = '2026-03-02T12:00:00.000Z';
    for (const v of [t, 1772452800, 1772452800000, 1772452800000000, '1772452800', '1772452800.000100', new Date(t)]) expect(isoDate(v), String(v)).toBe(t);
    for (const v of ['', undefined, null, 'yesterday']) expect(isoDate(v)).toBeUndefined();
  });
});

describe('times in files', () => {
  const ny = 'America/New_York';
  it('reads them in the zone of the file, summer and winter', () => {
    expect(readTime('3/2/26, 3:15 PM', ny)).toBe('2026-03-02T20:15:00.000Z');
    expect(readTime('7/4/2026 12:05 AM', ny)).toBe('2026-07-04T04:05:00.000Z');
    expect(readTime('02.03.2026 15:15:30', 'Europe/Berlin', 'dmy')).toBe('2026-03-02T14:15:30.000Z');
    expect(readTime('2026-03-02 15:15:30.250', ny)).toBe('2026-03-02T20:15:30.250Z');
    expect(readTime('2026-03-02T15:15:30+01:00', ny)).toBe('2026-03-02T14:15:30.000Z');
    expect(readTime('March 2, 2026 3:15 PM', ny)).toBe('2026-03-02T20:15:00.000Z');
    expect(readTime('[2/3/26, 15:15:30]'.replace(/[[\]]/g, ''), 'UTC', 'dmy')).toBe('2026-03-02T15:15:30.000Z');
    expect(readTime('1772452800123', ny)).toBe('2026-03-02T12:00:00.123Z');
    for (const bad of ['', 'soon', '13/13/2026', '2026-02-02 25:00']) expect(readTime(bad, ny), bad).toBeUndefined();
  });
  it('is right in the hour in which the clock changes', () => {
    expect(readTime('2026-03-08 01:59:59', ny)).toBe('2026-03-08T06:59:59.000Z');
    expect(readTime('2026-03-08 03:00:00', ny)).toBe('2026-03-08T07:00:00.000Z');
  });
  it('finds out whether day or month comes first, and reads lengths', () => {
    expect(dateOrderOf(['1/2/26', '13/2/26'])).toBe('dmy');
    expect(dateOrderOf(['1/2/26', '2/13/26'])).toBe('mdy');
    expect(dateOrderOf(['1/2/26'])).toBeUndefined();
    expect(['62', '1:02', '1:02:03', '1h 2m 3s', '45s', 'x'].map(readLength)).toEqual([62, 62, 3723, 3723, 45, undefined]);
    // As some phone systems write it.
    expect(['PT3H27M1S', 'PT45S', 'pt2m', 'P1DT1H', 'PT1.5S', 'PT0S', 'P', 'PT', 'PT5X'].map(readLength)).toEqual([12_421, 45, 120, 90_000, 1.5, 0, undefined, undefined, undefined]);
  });
});

describe('CSV', () => {
  const text = '\ufeffName;Text;When\r\n"Kim; M.";"Two\r\nlines and ""quotes""";1\r\n\r\nPat;;2';
  it('reads quotes, line breaks and the raw row', () => {
    const rows = csvRecords(text);
    expect(rows.map((r) => r.record)).toEqual([{ Name: 'Kim; M.', Text: 'Two\r\nlines and "quotes"', When: '1' }, { Name: 'Pat', Text: '', When: '2' }]);
    expect(rows[0].raw).toBe('"Kim; M.";"Two\r\nlines and ""quotes""";1');
  });
  it('gives the same in pieces of any size', () => {
    const all = parseCsv(text).map((r) => r.values);
    for (const size of [1, 2, 3, 7]) {
      const r = new CsvReader(';');
      const got = [];
      for (let i = 0; i < text.length; i += size) got.push(...r.push(text.slice(i, i + size)));
      got.push(...r.end());
      expect(got.map((x) => x.values), `pieces of ${size}`).toEqual(all);
    }
  });
  it('gives the same rows, word for word, however the pieces are cut', () => {
    const odd = '\ufeffa;b\r\n"x""";"";y"z\r\r\n;\n\n"open\r\n""and";"shut"\r"last;"";1\r\n"never closed;2\r\n3';
    const whole = parseCsv(odd, ';');
    expect(whole.map((r) => r.values)).toEqual([['a', 'b'], ['x"', '', 'y"z'], ['', ''], ['open\r\n"and', 'shut'], ['last;";1\r\nnever closed', '2'], ['3']]);
    expect(whole.map((r) => r.raw).join('|')).toBe('a;b|"x""";"";y"z|;|"open\r\n""and";"shut"|"last;"";1\r\n"never closed;2|3');
    for (let size = 1; size <= odd.length; size++) {
      const r = new CsvReader(';');
      const got = [];
      for (let i = 0; i < odd.length; i += size) got.push(...r.push(odd.slice(i, i + size)));
      got.push(...r.end());
      expect(got, `pieces of ${size}`).toEqual(whole);
    }
  });
  it('reads a file whose quote never closes in the time its length takes', () => {
    // 12 MB in pieces of 64 KB, as a large file comes in. Read from the start of the open row at every piece, this took minutes.
    const piece = `${'made-up words, and more of them; '.repeat(2000)}\n`.slice(0, 65_536);
    const r = new CsvReader(',');
    const began = Date.now();
    let rows = [...r.push('id,text\n1,"it begins')].length;
    for (let i = 0; i < 190; i++) rows += [...r.push(piece)].length;
    const last = [...r.end()];
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(rows).toBe(1);
    expect(last).toHaveLength(1);
    expect(last[0].values[1]).toHaveLength('it begins'.length + 190 * 65_536);
  });
  it('goes over the words between two quotes in one step, so that 60 MB behind an open quote are no work', () => {
    const piece = 'made-up words, and more; '.repeat(2622);
    const r = new CsvReader(',');
    const began = Date.now();
    for (const _row of r.push('id,text\n1,"it begins'));
    for (let i = 0; i < 920; i++) for (const _row of r.push(piece));
    const last = [...r.end()];
    expect(Date.now() - began).toBeLessThan(3000);
    expect(last[0].values[1]).toHaveLength('it begins'.length + 920 * piece.length);
  });
});

describe('XML', () => {
  it('gives elements with what is in them, without loading anything from outside', async () => {
    const xml = '<?xml version="1.0"?><a xmlns:x="u"><x:m id="1"><from>K &amp; P</from><t><![CDATA[<b>]]></t></x:m><m id="2"><from>Z</from><m2><from>deep</from></m2></m></a>';
    const out = [];
    for (let size = 1; size < 40; size += 13) {
      out.length = 0;
      const pieces = (async function* () {
        for (let i = 0; i < xml.length; i += size) yield Buffer.from(xml.slice(i, i + size));
      })();
      for await (const e of xmlElements(pieces, ['m'])) out.push(e);
      expect(out.map((e) => [e.attributes.id, childText(e, 'from')])).toEqual([['1', 'K & P'], ['2', 'Z']]);
      expect(childText(out[0], 't')).toBe('<b>');
      expect(inside(out[1], 'from').map((e) => e.text)).toEqual(['Z', 'deep']);
    }
  });
  it('stops at the first fault and at a depth that no service writes', async () => {
    const seconds = async (text: string): Promise<number> => {
      const from = performance.now();
      await expect((async () => { for await (const _e of xmlElements(text, ['m'])); })()).rejects.toMatchObject({ kind: 'format' });
      return (performance.now() - from) / 1000;
    };
    for (const text of ['<a>'.repeat(500_000), `<m>${'</'.repeat(500_000)}`, `<m>${'<a>'.repeat(200)}${'</a>'.repeat(200)}</m>`]) expect(await seconds(text)).toBeLessThan(1);
  });
  it('says when a file is damaged', async () => {
    const read = async (x: string) => { for await (const _ of xmlElements(x, ['m'])); };
    await expect(read('<a><m></a>')).rejects.toMatchObject({ kind: 'format' });
    await expect(read('<a><m>')).rejects.toMatchObject({ kind: 'format' });
  });
});

describe('packages', () => {
  it('opens a ZIP and gives single files, whole and in pieces', async () => {
    const big = Buffer.alloc(300_000, 'abcdefg ');
    const zip = await makeZip({ 'a/one.txt': 'one', 'Grüße.txt': 'zwei', 'big.bin': big });
    const list = await openZip(zip);
    expect(list.map((e) => [e.name, e.size])).toEqual([['a/one.txt', 3], ['Grüße.txt', 6 - 2], ['big.bin', 300_000]].map(([n, s]) => [n, n === 'Grüße.txt' ? 4 : s]));
    expect(Buffer.from(await list[0].bytes()).toString()).toBe('one');
    expect(Buffer.from(await list[2].bytes()).equals(big)).toBe(true);
    expect(Buffer.from(await collect(list[2].stream())).equals(big)).toBe(true);
    await expect(list[2].bytes(1000)).rejects.toMatchObject({ kind: 'format' });
  });
  it('stops at damage and at a file that unpacks to more than it says', async () => {
    await expect(openZip(Buffer.from('not a zip at all, really'))).rejects.toMatchObject({ kind: 'format' });
    const zip = await makeZip({ 'x.txt': 'hello hello hello hello hello' });
    await expect(openZip(zip.subarray(0, zip.length - 30))).rejects.toBeInstanceOf(Problem);
    const bomb = deflateRawSync(Buffer.alloc(5_000_000));
    const name = Buffer.from('b');
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt16LE(1, 26);
    const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(8, 10); dir.writeUInt32LE(bomb.length, 20); dir.writeUInt32LE(10, 24); dir.writeUInt16LE(1, 28);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 10); end.writeUInt32LE(47, 12); end.writeUInt32LE(31 + bomb.length, 16);
    const [e] = await openZip(Buffer.concat([local, name, bomb, dir, name, end]));
    await expect(e.bytes()).rejects.toMatchObject({ kind: 'format' });
    await expect(collect(e.stream())).rejects.toMatchObject({ kind: 'format' });
  });
  it.each([['packed', 8], ['not packed', 0]] as const)('gives out no byte of a file whose checksum or length is wrong: %s', { timeout: 120_000 }, async (_name, method) => {
    // More than is held at a time, and less.
    for (const size of [40_000, 5_000_000]) {
      const all = Buffer.from('line '.repeat(size / 5));
      const zip = zipOf(all, method);
      const [whole] = await openZip(zip);
      expect(Buffer.from(await whole.bytes()).equals(all)).toBe(true);
      expect(Buffer.from(await collect(whole.stream())).equals(all)).toBe(true);
      await expect(whole.check()).resolves.toBeUndefined();
      const wrong: Buffer[] = [zipOf(all, method, { crc: 5 }), ...(method ? [zipOf(all, method, { size: size + 1 }), zipOf(all, method, { size: size - 1 })] : [])];
      if (!method) (wrong.push(Buffer.from(zip)), (wrong.at(-1)![size / 2] ^= 1));
      for (const z of wrong) {
        const [e] = await openZip(z);
        let given = 0;
        const read = async () => { for await (const p of e.stream()) given += p.length; };
        await expect(read()).rejects.toMatchObject({ kind: 'format', message: '"notes/a.txt" in the ZIP file is damaged.' });
        expect(given).toBe(0);
        await expect(e.bytes()).rejects.toMatchObject({ kind: 'format' });
        await expect(e.check()).rejects.toMatchObject({ kind: 'format' });
        // Looking at the beginning is possible all the same.
        expect(Buffer.from(await e.start(10)).toString()).toBe('line line ');
      }
    }
  });
  it('says of a short file at once that it is damaged, also when somebody only looks at it', async () => {
    const [e] = await openZip(zipOf(Buffer.from('hello'), 8, { crc: 5 }));
    await expect(e.start(65_536)).rejects.toMatchObject({ kind: 'format' });
  });
  it('calls a ZIP damaged only when it is: a fault of the place it comes from stays what it is', async () => {
    const big = Buffer.from(Array.from({ length: 40_000 }, (_x, i) => `line ${i * 7919}`).join('\n'));
    const zip = await makeZip({ 'big.txt': big });
    const down = Object.assign(new Error('Please reduce your request rate.'), { name: 'SlowDown', $metadata: { httpStatusCode: 503 } });
    let reads = 0;
    let failFrom = Number.POSITIVE_INFINITY;
    const store = { size: zip.length, read: async (a: number, b: number) => (++reads >= failFrom ? Promise.reject(down) : zip.subarray(a, b)) };
    const [e] = await openZip(store);
    expect(Buffer.from(await collect(e.stream())).equals(big)).toBe(true);
    failFrom = reads + 2; // the list is read, the start of the file too; then the store stops answering
    await expect(collect(e.stream())).rejects.toBe(down);
    // Bytes that are really wrong are still called damage.
    const spoiled = Buffer.from(zip);
    spoiled.fill(0xff, 60, 400);
    const [bad] = await openZip(spoiled);
    await expect(collect(bad.stream())).rejects.toMatchObject({ kind: 'format' });
    await expect(bad.bytes()).rejects.toMatchObject({ kind: 'format' });
  });
  it('reads a TAR', async () => {
    const t = archiver('tar');
    t.append('one', { name: 'a/one.txt' });
    t.append(Buffer.alloc(1500, 'x'), { name: `${'long/'.repeat(30)}two.txt` });
    void t.finalize();
    const data = await collect(t as unknown as AsyncIterable<Uint8Array>);
    const got = [];
    for await (const f of readTar((async function* () { for (let i = 0; i < data.length; i += 700) yield data.subarray(i, i + 700); })())) got.push([f.name, f.data.length]);
    expect(got).toEqual([['a/one.txt', 3], [`${'long/'.repeat(30)}two.txt`, 1500]]);
    await expect((async () => { for await (const _ of readTar((async function* () { yield gzipSync(data); })())); })()).rejects.toMatchObject({ kind: 'format' });
  });
  it('leaves a file of a TAR out that is too large, names it, and gives the ones behind it', async () => {
    const data = await makeTar({ 'one.txt': 'one', 'large.bin': Buffer.alloc(5000, 'x'), 'two.txt': 'two' });
    const source = () => (async function* () { for (let i = 0; i < data.length; i += 700) yield data.subarray(i, i + 700); })();
    const large: unknown[] = [];
    const got: string[] = [];
    for await (const f of readTar(source(), 1000, (name, size) => large.push([name, size]))) got.push(`${f.name} ${Buffer.from(f.data)}`);
    expect(got).toEqual(['one.txt one', 'two.txt two']);
    expect(large).toEqual([['large.bin', 5000]]);
    await expect((async () => { for await (const _ of readTar(source(), 1000)); })()).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('too large') });
  });
});

describe('text', () => {
  it('makes readable text of a web page', () => {
    expect(htmlToText('<html><head><title>x</title><style>a{}</style></head><body><h1>Hello</h1><p>One &amp; two<br>three</p><script>bad()</script><ul><li>a</li><li>b</li></ul></body></html>')).toBe('Hello\n\nOne & two\nthree\n\na\n\nb');
  });
  it('stays quick with deep and long input', () => {
    const t0 = performance.now();
    htmlToText('<div>'.repeat(200_000) + 'x');
    tidyText(' '.repeat(3_000_000) + 'x');
    expect(performance.now() - t0).toBeLessThan(5000);
  });
  it('makes safe names', () => {
    expect(safeName('../../etc/pass:wd?.txt')).toBe('pass_wd_.txt');
    expect(safeName('C:\\x\\Grüße 1.PDF')).toBe('Grüße 1.PDF');
    expect(safeName('invoice\u202efdp.exe')).toBe('invoicefdp.exe');
    expect(safeName('...')).toBe('file');
    expect(safeName(`${'a'.repeat(300)}.pdf`)).toHaveLength(84);
    expect(typeOfName('A.JPEG')).toBe('image/jpeg');
  });
});

describe('page by page', () => {
  it('finds the next page in a Link header', () => {
    expect(nextLink(new Headers({ link: '<https://a.example.com/?p=1>; rel="prev", <https://a.example.com/?p=3,4>; rel="next"' }))).toBe('https://a.example.com/?p=3,4');
    expect(nextLink(new Headers())).toBeUndefined();
  });
  it('runs calls side by side and keeps the order', async () => {
    let now = 0, most = 0;
    const out = [];
    for await (const x of atOnce(3, [30, 5, 20, 1, 1], async (ms) => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, ms)); now--; return ms; })) out.push(x);
    expect(out).toEqual([30, 5, 20, 1, 1]);
    expect(most).toBe(3);
  });

  const walk = async (cursor: Json, o: { since?: string; now: string; page: Parameters<typeof walkTime<string>>[2]['page'] }) => {
    const items: string[] = [];
    let last: Cursor | undefined;
    const ctx = { now: () => new Date(o.now), since: o.since } as never;
    for await (const x of walkTime<string>(ctx, cursor, { page: o.page, each: (s) => ({ sourceId: s }) as Captured })) 'cursor' in x ? (last = x) : items.push(x.sourceId);
    return { items, last };
  };
  it('walks back to the start, faster through empty times', async () => {
    const ranges: string[] = [];
    const r = await walk(null, { now: '2026-03-02T00:00:00Z', page: async ({ from, to }) => (ranges.push(`${from.slice(0, 10)} ${to.slice(0, 10)}`), { items: from <= '2025-01-05' && to > '2025-01-05' ? ['old'] : [] }) });
    expect(r.items).toEqual(['old']);
    expect(r.last?.done).toBe(true);
    expect(ranges.length).toBeLessThan(20);
    expect(ranges[0]).toBe('2026-01-31 2026-03-02');
    expect(ranges.at(-1)).toMatch(/^2000-01-01/);
    for (let i = 1; i < ranges.length; i++) expect(ranges[i].slice(11), 'no gap').toBe(ranges[i - 1].slice(0, 10));
  });
  it('stops at the chosen date, and later asks only for what is new', async () => {
    const first = await walk(null, { now: '2026-03-02T00:00:00.000Z', since: '2026-02-20T00:00:00.000Z', page: async () => ({ items: [] }) });
    expect(first.last?.done).toBe(true);
    const ranges: unknown[] = [];
    const second = await walk(first.last!.cursor, { now: '2026-03-03T00:00:00.000Z', page: async (r) => (ranges.push(r), { items: ['n'] }) });
    expect(second.items).toEqual(['n']);
    expect(ranges).toEqual([{ from: '2026-03-01T23:50:00.000Z', to: '2026-03-03T00:00:00.000Z' }]);
  });
  it('starts a step again when a saved page mark has run out', async () => {
    const cursor = { newTo: '2026-03-01T00:00:00.000Z', run: { from: '2026-03-01T00:00:00.000Z', to: '2026-03-02T00:00:00.000Z', next: 'old mark' } };
    const r = await walk(cursor, { now: '2026-03-02T01:00:00Z', page: async ({ next }) => { if (next === 'old mark') throw new Problem('service', 'x', { status: 400 }); return { items: ['a'] }; } });
    expect(r.items).toEqual(['a']);
    expect(r.last?.done).toBe(true);
  });
});
