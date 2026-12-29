import { afterEach, describe, expect, it, vi } from 'vitest';
import { get, useTokensOf } from '../src/lib/api';
import { plainName, withPlainNames } from '../src/lib/names';

const TURNED = 'invoice\u202efdp.exe';

afterEach(() => vi.unstubAllGlobals());

describe('names of files', () => {
  it('hold no sign that turns the writing direction', () => {
    expect(plainName(TURNED)).toBe('invoicefdp.exe');
    for (const sign of ['\u061c', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069']) expect(plainName(`a${sign}b.txt`)).toBe('ab.txt');
    // Letters of every language stay, and so does what joins the parts of an emoji or a word.
    for (const name of ['חשבונית.pdf', 'فاتورة 3.pdf', 'नमस्\u200dते.txt', 'résumé (2).docx', '']) expect(plainName(name)).toBe(name);
    expect(plainName('\u202e\u2066')).toBe('file');
  });
  it('are plain in every answer of the archive, and what goes back to it stays as it came', () => {
    const answer = {
      item: { title: TURNED, text: `As written: \u202babc\u202c`, files: [{ name: TURNED, path: `files/${TURNED}` }], missing: [{ name: TURNED, reason: `${TURNED} is gone` }], extra: { file: TURNED } },
      results: [{ n: 0, name: TURNED }],
      guess: { columns: { title: 'Titel\u200f' } },
      columns: ['Titel\u200f'],
      nothing: null,
    };
    expect(withPlainNames(answer)).toEqual({
      item: { title: 'invoicefdp.exe', text: `As written: \u202babc\u202c`, files: [{ name: 'invoicefdp.exe', path: `files/${TURNED}` }], missing: [{ name: 'invoicefdp.exe', reason: 'invoicefdp.exe is gone' }], extra: { file: 'invoicefdp.exe' } },
      results: [{ n: 0, name: 'invoicefdp.exe' }],
      guess: { columns: { title: 'Titel\u200f' } },
      columns: ['Titel\u200f'],
      nothing: null,
    });
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ name: TURNED })));
    useTokensOf({ token: async () => 'made-up' } as never);
    return expect(get('/api/items/1/file')).resolves.toEqual({ name: 'invoicefdp.exe' });
  });
  it('and what holds none stays as it is', () => {
    expect([withPlainNames(null), withPlainNames('a'), withPlainNames(3)]).toEqual([null, 'a', 3]);
  });
});
