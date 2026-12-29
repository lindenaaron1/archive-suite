/** Two things happen to every delivery one day: the connection breaks while it is read, or a file arrives damaged. */
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { Problem, type Captured } from '../../core/contract.js';
import { makeZip } from '../../core/parts.test-help.js';
import type { InFile, Reader } from '../../core/readers/_reader.js';
import { fixture, madeUpFile, readerCtx } from '../../core/testkit.js';
import bloomberg from '../bloomberg/reader.js';
import calabrio from '../calabrio/reader.js';
import cisco from '../cisco-cucm/reader.js';
import iceChat from '../ice-chat/reader.js';
import lseg from '../lseg-messenger/reader.js';
import verba from '../verint-verba/reader.js';
import { makeTarGz } from './feeds.test-help.js';

const from = (service: string, name: string) => fixture(path.join(import.meta.dirname, '..', service), name);
const CDR = 'cdr_StandAloneCluster_01_202603021412_1';
const vtr = (word: string) => makeZip({ 'c1.json': JSON.stringify({ words: [{ word, speaker: 'Pat', time: 0.1 }] }) });
const deliveries: ReadonlyArray<{ readonly reader: Reader; readonly files: Readonly<Record<string, Buffer>>; readonly packed?: boolean }> = [
  { reader: bloomberg, files: {
    'f123.ib19.260302.xml': from('bloomberg', 'f123.ib19.260302.xml'), 'f123.ib19.att.260302.tar.gz': await makeTarGz({ '5E3F00A1B2C3.pdf': 'made-up runs' }),
    'f123.msg.260302.xml': from('bloomberg', 'f123.msg.260302.xml'), 'f123.msg.att.260302.0.tar.gz': await makeTarGz({ 'att/65A0F1C2.pdf': 'made-up offer', 'att/65A0F1C3.txt': 'made-up text' }) } },
  { reader: lseg, files: { 'feed.jsonl': from('lseg-messenger', 'feed.jsonl') } },
  { reader: iceChat, files: { 'ice.xml': from('ice-chat', 'ice.xml') } },
  { reader: verba, files: { 'c1.xml': from('verint-verba', 'call.xml'), 'c1.wav': Buffer.from('RIFF'), 'c1.vtr': await vtr('Good'), 'm1.xml': from('verint-verba', 'chat-details.xml'), 'm1.im': from('verint-verba', 'chat.im'), 's1.xml': from('verint-verba', 'sms.xml'), 'alone.vtr': await vtr('Hello') } },
  { reader: verba, packed: true, files: { 'm1.xml': from('verint-verba', 'chat-details.xml'), 'm1.im': await makeZip({ 'm1.xml': from('verint-verba', 'chat.im') }) } },
  { reader: calabrio, files: { 'x/contacts.csv': from('calabrio', 'contacts.csv'), 'x/2000101.wav': Buffer.from('RIFF'), 'x/2000101.json': from('calabrio', 'transcript.json'), 'x/9999.json': from('calabrio', 'transcript.json') } },
  { reader: cisco, files: { [CDR]: from('cisco-cucm', CDR) } },
];

/** Reads everything, and gives the items and what went wrong. */
async function readThem(reader: Reader, files: readonly InFile[], final: boolean): Promise<{ readonly items: readonly Captured[]; readonly fault: unknown }> {
  const items: Captured[] = [];
  try {
    for await (const c of reader.read(readerCtx({ final }), files)) items.push(c);
    return { items, fault: undefined };
  } catch (fault) {
    return { items, fault };
  }
}

describe('a connection that breaks while a delivery is read', () => {
  /** The file as before, but `step` is told of every access to it. */
  const watched = (name: string, data: Buffer, step: (what: string) => void): InFile => ({
    ...madeUpFile(name, data),
    bytes: async () => (step(`${name}, all`), data),
    random: { size: data.length, read: async (a, b) => (step(`${name}, from ${a}`), data.subarray(a, b)) },
    stream: async () => (async function* () {
      for (let i = 0; i < data.length; i += 700) {
        step(`${name}, piece ${i}`);
        yield data.subarray(i, i + 700);
      }
    })(),
  });
  it.each([['a fault the archive knows', () => new Problem('network', 'made-up fault')], ['any other fault', () => new Error('socket hang up')]])('is never taken for a damaged file: %s', async (which, fault) => {
    const wrong: string[] = [];
    for (const { reader, files, packed } of deliveries) {
      if (packed && which !== 'a fault the archive knows') continue;
      for (let at = 1; ; at++) {
        let n = 0;
        let hit = '';
        const step = (what: string) => {
          if (++n !== at) return;
          hit = what;
          throw fault();
        };
        const { fault: got } = await readThem(reader, Object.entries(files).map(([name, data]) => watched(name, data, step)), true);
        if (!hit) break;
        if (!got || (got instanceof Problem && got.kind === 'format')) wrong.push(`${reader.id}: ${hit}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('damaged files of every kind', () => {
  let seed = 7;
  const chance = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  const SPICE = ['<', '>', '&', '"', '\u0000', '\ufeff', '\n', ',', '{', ']', '99999999999999', '-1', '2026-13-45', '</', '\\'];
  function harm(data: Buffer): Buffer {
    let d = data;
    for (let k = chance(3); k >= 0; k--) {
      const i = chance(d.length + 1);
      const until = i + 1 + chance(200);
      const spice = Buffer.from(SPICE[chance(SPICE.length)]);
      d = [
        () => d.subarray(0, i),
        () => Buffer.concat([d.subarray(0, i), d.subarray(until)]),
        () => Buffer.concat([d.subarray(0, until), d.subarray(i)]),
        () => Buffer.concat([d.subarray(0, i), spice, d.subarray(i)]),
        () => Buffer.concat([d.subarray(0, i), spice, d.subarray(until)]),
      ][chance(5)]();
    }
    return d;
  }
  it('only ever lead to a clear sentence, and no message takes the place of another', async () => {
    const wrong: string[] = [];
    for (const { reader, files } of deliveries) {
      for (let k = 0; k < 60; k++) {
        const name = Object.keys(files)[chance(Object.keys(files).length)];
        const bad = name.endsWith('.gz') && chance(2) ? gzipSync(harm(gunzipSync(files[name]))) : harm(files[name]);
        const { items, fault } = await readThem(reader, Object.entries({ ...files, [name]: bad }).map(([n, d]) => madeUpFile(n, d)), chance(2) === 1);
        if (fault && !(fault instanceof Problem && fault.kind === 'format')) wrong.push(`${reader.id}, ${name}: ${String(fault)}`);
        const seen = new Map<string, string>();
        for (const c of items) {
          const number = JSON.stringify([c.account, c.sourceId, c.version]);
          const what = typeof c.original.data === 'function' ? c.original.name : String(c.original.data);
          if (!c.sourceId || !c.account || /undefined|NaN|\[object/.test(`${c.sourceId} ${c.title ?? ''}`)) wrong.push(`${reader.id}, ${name}: ${number} ${c.title}`);
          if ((seen.get(number) ?? what) !== what) wrong.push(`${reader.id}, ${name}: ${number} stands for two`);
          seen.set(number, what);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});
