import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job, UploadPlan } from '../../core/client/types.js';
import { LARGEST_UPLOAD } from '../../core/uploads.js';
import { ApiError, call, signedIn, SIGNED_OUT, useTokensOf, waitsForSignIn } from '../src/lib/api';
import { addFiles, asksForDay, bothDays, dropShared, FileGone, filesOf, LARGEST, MOST, namesOf, newUpload, otherAccounts, readChoices, SendError, sendFile, startReading, takeShared, withAccount, withDayFirst, workOf, worthATry, type Arrived, type Known, type Send } from '../src/lib/upload';

const file = (name: string, size: number, lastModified = 1): File => ({ name, size, lastModified, type: '', slice: (a: number, b: number) => new Blob([new Uint8Array(Math.max(0, Math.min(b, size) - a))]) }) as unknown as File;

describe('the list of files', () => {
  it('refuses empty and too large files with a sentence, and takes each file once', () => {
    const r = addFiles([], [file('a.txt', 3), file('a.txt', 3), file('empty.txt', 0), file('film.mov', LARGEST + 1), file('b.txt', 4)]);
    expect(r.files.map((c) => c.file.name)).toEqual(['a.txt', 'b.txt']);
    expect(r.refused).toHaveLength(2);
    expect(r.refused[1]).toContain('5 GB');
    // What the sentence says is what counts, here and in the archive.
    expect([LARGEST, LARGEST_UPLOAD]).toEqual([5 * 1024 ** 3, 5 * 1024 ** 3]);
    expect(addFiles([], [file('film.mov', LARGEST)]).refused).toEqual([]);
  });
  it('gives a number that stays when another file is taken away', () => {
    const { files } = addFiles([], [file('a', 1), file('b', 2)]);
    expect(addFiles([files[1]!], [file('c', 3)]).files.map((c) => c.id)).toEqual([1, 2]);
  });
  it('stops at the most files the archive takes at a time', () => {
    const r = addFiles([], Array.from({ length: MOST + 2 }, (_, i) => file(`f${i}`, 1)));
    expect(r.files).toHaveLength(MOST);
    expect(r.refused).toHaveLength(1);
  });
  it('sends only what was filled in', () => {
    const { files } = addFiles([], [file('a', 1, 0)]);
    expect(newUpload({ what: 'text', who: ' ', note: ' hi ' }, files)).toEqual({ form: { what: 'text', note: 'hi' }, files: [{ name: 'a', size: 1 }] });
    expect(namesOf('Pat, (555) 555-0100;Pat\nme@example.com')).toEqual(['Pat', '(555) 555-0100', 'me@example.com']);
  });
});

describe('the work that keeps an upload, when the answer to Keep was lost', () => {
  const work = (id: string, names: readonly string[] = [], more: Partial<Job> = {}): Job => ({ id, kind: 'upload', state: 'working', createdAt: '', done: names.length, message: '', results: names.map((name, n) => ({ n, name, item: '', known: false })), ...more });
  it('is the new one with the same files', () => {
    const mine = work('mine', ['a.txt', 'b.txt'], { total: 2 });
    expect(workOf([work('zip', [], { kind: 'zip' }), work('other', ['c.txt']), mine, work('old', ['a.txt', 'b.txt'])], new Set(['old']), ['a.txt', 'b.txt'])).toBe(mine);
    // It has just begun: nothing is known of its files yet.
    expect(workOf([work('new')], new Set(), ['a.txt'])?.id).toBe('new');
  });
  it('is never an older one, and never one with other files', () => {
    expect(workOf([work('old', ['a.txt'])], new Set(['old']), ['a.txt'])).toBeNull();
    expect(workOf([work('other', ['a.txt'], { total: 3 })], new Set(), ['a.txt'])).toBeNull();
    expect(workOf([], new Set(), ['a.txt'])).toBeNull();
  });
});

describe('sending', () => {
  const asked: Array<{ path: string; body: any }> = [];
  beforeEach(() => {
    asked.length = 0;
    useTokensOf({ token: async () => 'made-up' } as never);
    vi.stubGlobal('window', { dispatchEvent: () => true });
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { parts?: number[] };
      asked.push({ path, body });
      return new Response(path.endsWith('/parts') ? JSON.stringify({ parts: body.parts!.map((part) => ({ part, url: `link ${part} of ${asked.length}` })) }) : null, { status: path.endsWith('/parts') ? 200 : 204 });
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); useTokensOf(null); });
  const options = (send: Send, onSent = (_: number) => undefined as void) => ({ signal: new AbortController().signal, onSent, send, wait: 1 });
  const large: UploadPlan['files'][number] = { n: 2, parts: { size: 10, count: 7 } };

  it('sends a small file in one piece and says it is whole', async () => {
    const send = vi.fn<Send>(async () => 'tag');
    await sendFile('u1', { n: 0, put: { url: 'link', headers: { 'content-type': 'text/plain' } } }, file('a', 3), new Map(), options(send));
    expect(send).toHaveBeenCalledTimes(1);
    expect(asked).toEqual([{ path: '/api/uploads/u1/finish', body: { file: 0 } }]);
  });
  it('sends a large file in parts, tries a failed part again with a new link, and keeps their order', async () => {
    let failed = false;
    const sent: number[] = [];
    const send: Send = async (url, _h, body) => {
      const part = Number(/link (\d+)/.exec(url)![1]);
      if (part === 3 && !failed) { failed = true; throw new SendError(403, 'too old'); }
      sent.push(body.size);
      return `tag ${part}`;
    };
    const far: number[] = [];
    await sendFile('u1', large, file('a', 65), new Map(), options(send, (b) => void far.push(b)));
    const finish = asked.at(-1)!;
    expect(finish.path).toBe('/api/uploads/u1/finish');
    expect(finish.body.parts).toEqual([1, 2, 3, 4, 5, 6, 7].map((part) => ({ part, etag: `tag ${part}` })));
    expect(sent.sort((a, b) => a - b)).toEqual([5, 10, 10, 10, 10, 10, 10]);
    expect(far.at(-1)).toBe(65);
    expect(asked.filter((a) => a.path.endsWith('/parts')).length).toBeGreaterThan(1);
  });
  it('sends only the missing parts when it is tried again', async () => {
    const arrived: Arrived = new Map();
    await expect(sendFile('u1', large, file('a', 70), arrived, options(async (url) => { if (url.startsWith('link 5 ')) throw new SendError(400, 'no'); return 'x'; }))).rejects.toThrow('no');
    const before = arrived.size;
    expect(before).toBeGreaterThan(3);
    const send = vi.fn<Send>(async () => 'y');
    await sendFile('u1', large, file('a', 70), arrived, options(send));
    expect(send).toHaveBeenCalledTimes(7 - before);
  });
  it('asks for a new link when the one of a small file is too old', async () => {
    const used: string[] = [];
    await sendFile('u1', { n: 4, put: { url: 'old link', headers: {} } }, file('a', 3), new Map(), options(async (url) => { used.push(url); if (url === 'old link') throw new SendError(403, 'too old'); return 'tag'; }));
    expect(used).toEqual(['old link', 'link 1 of 1']);
    expect(asked.map((a) => [a.path, a.body])).toEqual([['/api/uploads/u1/parts', { file: 4, parts: [1] }], ['/api/uploads/u1/finish', { file: 4 }]]);
  });
  it('tells a file that is gone from a lost connection, at once and not after all tries', async () => {
    const gone = { ...file('a', 3), slice: () => ({ arrayBuffer: async () => { throw new DOMException('gone', 'NotReadableError'); } }) } as unknown as File;
    const send = vi.fn<Send>(async () => { throw new SendError(0, 'no connection'); });
    const one = { n: 0, put: { url: 'link', headers: {} } };
    await expect(sendFile('u1', one, gone, new Map(), options(send))).rejects.toThrow(FileGone);
    expect(send).toHaveBeenCalledTimes(1);
    await expect(sendFile('u1', large, { ...gone, size: 65 } as File, new Map(), options(send))).rejects.toThrow('The file can no longer be read.');
    await expect(sendFile('u1', one, file('a', 3), new Map(), options(send))).rejects.toThrow('no connection');
  });
  it('waits for the next sign-in when the sign-in ends on the way, and goes on', async () => {
    const page = new EventTarget();
    vi.stubGlobal('window', page);
    let token: string | undefined;
    useTokensOf({ token: async () => token } as never);
    let ended = 0;
    page.addEventListener(SIGNED_OUT, () => { ended += 1; });
    const send = vi.fn<Send>(async () => 'tag');
    const done = sendFile('u1', { n: 0, put: { url: 'link', headers: {} } }, file('a', 3), new Map(), options(send));
    await vi.waitFor(() => expect(ended).toBe(1));
    token = 'made-up';
    signedIn();
    await done;
    expect(send).toHaveBeenCalledTimes(1);
    expect(asked.map((a) => a.path)).toEqual(['/api/uploads/u1/finish']);
  });
  it('tells a refusal that only waits for the next sign-in from one that stands', async () => {
    vi.stubGlobal('window', new EventTarget());
    useTokensOf({ token: async () => undefined } as never);
    signedIn();
    expect(waitsForSignIn(new ApiError(401, ''))).toBe(false);
    const refused: unknown = await call('GET', '/api/items').catch((e: unknown) => e);
    expect(waitsForSignIn(refused)).toBe(true);
    expect(waitsForSignIn(new ApiError(500, ''))).toBe(false);
    signedIn();
    expect(waitsForSignIn(refused)).toBe(false);
  });
  it('knows which refusals pass by themselves', () => {
    expect([new SendError(0, ''), new SendError(403, ''), new SendError(503, ''), new ApiError(0, ''), new ApiError(500, '')].every(worthATry)).toBe(true);
    expect([new SendError(400, ''), new ApiError(400, ''), new Error('x')].some(worthATry)).toBe(false);
  });
  it('stops when the person cancels', async () => {
    const c = new AbortController();
    c.abort();
    await expect(sendFile('u1', large, file('a', 70), new Map(), { ...options(async () => 'x'), signal: c.signal })).rejects.toThrow();
  });
});

describe('dates that may mean two days', () => {
  const look = (n: number, more: object = {}): Known => ({ n, name: `${n}`, reader: { id: 'chat', name: 'chat', what: 'chat', needsColumns: false, ...more } });
  const looks = [look(0, { unclearDate: '3/4/2026' }), look(1), look(2, { unclearDate: '5/6/2026' })];
  const start = Object.fromEntries(looks.map((l) => [l.n, startReading(l)]));
  it('are asked about, and nothing is chosen beforehand', () => {
    expect(looks.map((l) => asksForDay(l, start[l.n]))).toEqual([true, false, true]);
    expect(readChoices(looks, start).every((c) => c.mapping === undefined)).toBe(true);
    // A file that is only kept needs no answer.
    expect(asksForDay(looks[0]!, { ...start[0]!, on: false })).toBe(false);
  });
  it('one answer counts for all of them, and only for them', () => {
    const said = withDayFirst(looks, { ...start, 2: { ...start[2]!, account: 'me' } }, true);
    expect(looks.some((l) => asksForDay(l, said[l.n]))).toBe(false);
    const day = { columns: {}, options: { dateOrder: 'dmy' } };
    expect(readChoices(looks, said)).toEqual([{ n: 0, reader: 'chat', mapping: day }, { n: 1, reader: 'chat' }, { n: 2, reader: 'chat', account: 'me', mapping: day }]);
    expect(readChoices(looks, withDayFirst(looks, said, false))[0]!.mapping).toEqual({ columns: {}, options: { dateOrder: 'mdy' } });
  });
  it('are named as both days', () => {
    expect(bothDays('3/4/2026')).toEqual({ dayFirst: 'April 3', monthFirst: 'March 4' });
    expect(bothDays('12/11/26')).toEqual({ dayFirst: 'November 12', monthFirst: 'December 11' });
    for (const other of ['', '2026-03-04', '13/4/2026', '0/4/2026']) expect(bothDays(other), other).toBeNull();
  });
});

describe('two people in one upload', () => {
  it('each list goes with its own account and its own dates', () => {
    const look = (n: number, more: object = {}): Known => ({ n, name: `${n}`, reader: { id: 'chat', name: 'chat', what: 'chat', needsColumns: false, ...more } });
    const looks = [look(0, { unclearDate: '3/4/2026' }), look(1), look(2, { beside: true })];
    const start = Object.fromEntries(looks.map((l) => [l.n, startReading(l)]));
    const said = withDayFirst(looks, { ...start, 0: { ...start[0]!, account: 'pat' }, 1: { ...start[1]!, account: 'lee', mapping: { columns: { text: 'Was' } } } }, false);
    expect(readChoices(looks, said)).toEqual([{ n: 0, reader: 'chat', account: 'pat', mapping: { columns: {}, options: { dateOrder: 'mdy' } } }, { n: 1, reader: 'chat', account: 'lee', mapping: { columns: { text: 'Was' } } }, { n: 2, reader: 'chat' }]);
  });
});

describe('one account for all files of a service', () => {
  const look = (n: number, reader: string, more: object = {}): Known => ({ n, name: `${n}`, reader: { id: reader, name: reader, what: reader, needsColumns: false, ...more } });
  const looks = [look(0, 'chat'), look(1, 'chat'), look(2, 'mail'), look(3, 'chat', { beside: true }), look(4, 'chat'), look(5, 'chat')];
  const start = Object.fromEntries(looks.map((l) => [l.n, startReading(l)]));
  const said = { ...start, 1: { ...start[1]!, account: ' pat ' }, 4: { ...start[4]!, on: false }, 5: { ...start[5]!, account: 'lee', own: 'Lee' } };
  it('is offered only when one is entered and another file of the service has a different one', () => {
    expect(otherAccounts(looks, said, 1).map((l) => l.n)).toEqual([0, 5]);
    expect(otherAccounts(looks, said, 0), 'nothing is entered here').toEqual([]);
    expect(otherAccounts(looks, { ...said, 2: { ...start[2]!, account: 'pat' } }, 2), 'the only file of its service').toEqual([]);
    expect(otherAccounts(looks, { ...said, 1: { ...said[1]!, on: false } }, 1), 'this file is only kept').toEqual([]);
  });
  it('goes to the files of the same service that are read, and changes nothing else', () => {
    const all = withAccount(looks, said, 1);
    expect(all).toEqual({ ...said, 0: { ...start[0]!, account: 'pat' }, 5: { ...said[5], account: 'pat' } });
    expect(otherAccounts(looks, all, 1)).toEqual([]);
  });
  it('is named after the service, or after nothing where the files belong to none', () => {
    for (const [name, want] of [['WhatsApp chat (ZIP or .txt)', 'WhatsApp'], ['Telegram export (ZIP or JSON)', 'Telegram'], ['X data archive (ZIP)', 'X'], ['Calls of Cloud9 (ZIP)', 'Cloud9'], ['LSEG Messenger: User Message Feed', 'LSEG Messenger'], ['SMS Backup & Restore (.xml)', 'SMS Backup & Restore']])
      expect(filesOf({ id: 'x', name: name! })).toBe(`all files of ${want}`);
    expect(filesOf({ id: 'csv', name: 'Table (.csv)' })).toBe('all files of this kind');
  });
});

describe('what is read into single messages', () => {
  const look = (n: number, reader: string, more: object = {}): Known => ({ n, name: `${n}`, reader: { id: reader, name: reader, what: reader, needsColumns: false, ...more } });
  const looks = [look(0, 'csv'), look(1, 'csv', { unsure: true }), look(2, 'recordings'), look(3, 'recordings', { beside: true })];
  const start = Object.fromEntries(looks.map((l) => [l.n, startReading(l)]));
  it('a table nobody knows only when the person says yes, and sound with its list', () => {
    expect(readChoices(looks, start)).toEqual([{ n: 0, reader: 'csv' }, { n: 2, reader: 'recordings' }, { n: 3, reader: 'recordings' }]);
    expect(readChoices(looks, { ...start, 1: { ...start[1]!, on: true, account: ' me ', own: 'Pat; Lee', mapping: { columns: { text: 'Was' } } }, 2: { ...start[2]!, on: false } })).toEqual([{ n: 0, reader: 'csv' }, { n: 1, reader: 'csv', account: 'me', own: ['Pat', 'Lee'], mapping: { columns: { text: 'Was' } } }]);
  });
});

describe('what another app or web page handed over', () => {
  it('is marked, and what the person chose is not', () => {
    const { files } = addFiles(addFiles([], [file('mine.txt', 1)]).files, [file('not mine.txt', 2)], true);
    expect(files.map((c) => Boolean(c.handed))).toEqual([false, true]);
  });
});

describe('without a connection', () => {
  const page = async (address: string): Promise<string> => {
    let answer: ((e: unknown) => void) | undefined;
    const self = { location: new URL(address), addEventListener: (name: string, f: (e: unknown) => void) => { if (name === 'fetch') answer = f; } };
    vm.runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), { self, URL, Response, fetch: async () => { throw new Error('off'); } });
    let r: Promise<Response> | undefined;
    answer!({ request: { url: address, mode: 'navigate', method: 'GET' }, respondWith: (x: Promise<Response>) => { r = x; } });
    return (await r!).text();
  };
  it('the page says that copying goes on only where that is so', async () => {
    expect(await page('https://archive.example.com/')).toContain('Nothing is lost: copying goes on without this page.');
    for (const here of ['http://127.0.0.1:4630/', 'http://localhost:4630/']) {
      const said = await page(here);
      expect(said).toContain('Archive Suite isn\'t running');
      expect(said).toContain('Nothing is copied until then.');
      expect(said).not.toMatch(/internet|goes on/);
    }
  });
});

describe('what the phone shared', () => {
  it('is taken with its names', async () => {
    const kept = new Map([['/shared/0', new Response('abc', { headers: { 'content-type': 'image/png', 'x-name': encodeURIComponent('Bild für Pat.png'), 'x-modified': '5' } })], ['/shared/1', new Response('d', { headers: { 'x-name': '%E0%A4%A' } })]]);
    const store = { open: async () => ({ keys: async () => [...kept.keys()], match: async (k: string) => kept.get(k) }) } as unknown as CacheStorage;
    const files = await takeShared(store);
    expect(files.map((f) => [f.name, f.size, f.type])).toEqual([['Bild für Pat.png', 3, 'image/png'], ['file 2', 1, expect.any(String)]]);
    expect(files[0]!.lastModified).toBe(5);
  });
  it('stays when something else is shared before the page has taken it', async () => {
    const kept = new Map<string, Response>();
    const cache = { keys: async () => [...kept.keys()], match: async (k: string) => kept.get(k)?.clone(), put: async (k: string, r: Response) => void kept.set(k, r), delete: async (k: string) => kept.delete(k) };
    const store = { open: async () => cache } as unknown as CacheStorage;
    // The service worker itself, with a made-up browser around it.
    let answer: ((e: unknown) => void) | undefined;
    const self = { location: new URL('https://archive.example.com/'), crypto: globalThis.crypto, addEventListener: (name: string, f: (e: unknown) => void) => { if (name === 'fetch') answer = f; } };
    class Reply extends Response { static override redirect(to: string | URL, status = 302) { return new Response(null, { status, headers: { location: String(to) } }); } }
    vm.runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), { self, caches: store, Response: Reply, File, URL, fetch });
    const share = async (...names: string[]) => {
      const body = new FormData();
      for (const n of names) body.append('files', new File([n], n));
      let r: Promise<Response> | undefined;
      answer!({ request: new Request('https://archive.example.com/upload/shared', { method: 'POST', body }), respondWith: (x: Promise<Response>) => { r = x; } });
      return (await r!).headers.get('location');
    };
    expect(await share('my message.jpg', 'my second.jpg')).toBe('/upload?shared=1');
    expect(await share('from another page.pdf')).toBe('/upload?shared=1');
    expect((await takeShared(store)).map((f) => f.name)).toEqual(['my message.jpg', 'my second.jpg', 'from another page.pdf']);
    // What is shared while the page takes the others stays for the next time.
    const taken: Request[] = [];
    await takeShared(store, taken);
    expect(await share('later.jpg')).toBe('/upload?shared=1');
    await dropShared(store, taken);
    expect((await takeShared(store)).map((f) => f.name)).toEqual(['later.jpg']);
  });
});
