import { describe, expect, it } from 'vitest';
import { nothingLost, textOf, TextReader } from './encoding.js';

const WORDS = 'Grüße, 5 £ für Zoë';
const xml = (set: string) => `<?xml version="1.0" encoding="${set}"?><a>${WORDS}</a>`;
const utf16be = (s: string) => Buffer.from(s, 'utf16le').swap16();
const pieces = (b: Buffer, n: number) => {
  const r = new TextReader();
  let out = '';
  for (let i = 0; i < b.length; i += n) out += r.push(b.subarray(i, i + n));
  return { text: out + r.end(), lost: r.lost };
};

describe('text out of bytes', () => {
  const cases: ReadonlyArray<readonly [string, Buffer, string]> = [
    ['UTF-8', Buffer.from(WORDS), WORDS],
    ['UTF-8 with a mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(WORDS)]), WORDS],
    ['UTF-16 with a mark', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(WORDS, 'utf16le')]), WORDS],
    ['UTF-16 the other way round', Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be(WORDS)]), WORDS],
    ['UTF-16 without a mark', Buffer.from(WORDS, 'utf16le'), WORDS],
    ['the set of Windows, unnamed', Buffer.from(`Date,Text\n1,${WORDS}\n`, 'latin1'), `Date,Text\n1,${WORDS}\n`],
    ['the set an XML file names', Buffer.from(xml('ISO-8859-1'), 'latin1'), xml('ISO-8859-1')],
    ['an XML file that names UTF-8 and isn\'t', Buffer.from(xml('UTF-8'), 'latin1'), xml('UTF-8')],
    ['an XML file that names UTF-16 and isn\'t', Buffer.from(xml('UTF-16')), xml('UTF-16')],
    ['nothing at all', Buffer.alloc(0), ''],
    ['one sign', Buffer.from('a'), 'a'],
  ];
  it.each(cases)('%s, whole and byte by byte', (_name, bytes, text) => {
    expect(textOf(bytes)).toBe(text);
    for (const n of [1, 3, 7]) expect(pieces(bytes, n)).toEqual({ text, lost: 0 });
  });
  it('finds the set of Windows also when the first such sign stands far behind', () => {
    const long = `${'plain text\n'.repeat(20_000)}${WORDS}\n`;
    expect(pieces(Buffer.from(long, 'latin1'), 4096)).toEqual({ text: long, lost: 0 });
  });
  it('counts what is lost, and leaves alone what was lost before the file was written', () => {
    const spoiled = Buffer.concat([Buffer.from(`${WORDS} ${WORDS} `), Buffer.from([0xff]), Buffer.from(' end')]);
    expect(pieces(spoiled, 5)).toEqual({ text: `${WORDS} ${WORDS} \ufffd end`, lost: 1 });
    expect(pieces(Buffer.from(`${WORDS} \ufffd`), 5).lost).toBe(0);
    expect(() => nothingLost('a.csv', { lost: 0 })).not.toThrow();
    expect(() => nothingLost('a.csv', { lost: 1 })).toThrow('One sign in "a.csv" can\'t be read');
    expect(() => nothingLost('a.csv', { lost: 3 })).toThrow('3 signs in "a.csv" can\'t be read');
  });
});
