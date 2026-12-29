/** What the button really writes into the browser's store, with a small store in memory in place of the browser's. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection } from '../src/archive.js';
import { signingKey } from '../src/sign.js';
import { OtherArchive, type PageFacts, Store } from '../src/store.js';

/** So much of IndexedDB as store.ts uses. A work is over when none of its requests is left, and `abort` takes back what it wrote. */
function madeUpStore() {
  const stores = new Map<string, Map<string, unknown>>();
  const paths = new Map<string, string | undefined>();
  type Request = { result?: unknown; onsuccess?: () => void; onupgradeneeded?: () => void };
  const transaction = (names: string | string[]) => {
    const t = { oncomplete: undefined as (() => void) | undefined, onabort: undefined as (() => void) | undefined, objectStore, abort };
    const before = new Map([names].flat().map((n) => [n, new Map(stores.get(n))]));
    let open = 0;
    let over = false;
    const rest = () => setTimeout(() => {
      if (over || open) return;
      over = true;
      t.oncomplete?.();
    });
    function abort() {
      over = true;
      for (const [n, s] of before) stores.set(n, s);
      setTimeout(() => t.onabort?.());
    }
    function objectStore(name: string) {
      if (!before.has(name)) throw new Error(`The work doesn't name "${name}".`);
      const does = (work: (s: Map<string, unknown>) => unknown): Request => {
        if (over) throw new Error('The work is over.');
        const r: Request = {};
        open++;
        setTimeout(() => {
          open--;
          if (over) return;
          r.result = work(stores.get(name)!);
          r.onsuccess?.();
          rest();
        });
        return r;
      };
      return {
        get: (k: string) => does((s) => s.get(k)),
        getAll: () => does((s) => [...s.values()]),
        put: (v: unknown, k?: string) => does((s) => s.set(k ?? String((v as Record<string, unknown>)[paths.get(name)!]), structuredClone(v))),
        delete: (k: string | { from: string; to: string }) => does((s) => [...s.keys()].filter((x) => (typeof k === 'string' ? x === k : x >= k.from && x <= k.to)).forEach((x) => s.delete(x))),
        clear: () => does((s) => s.clear()),
      };
    }
    rest();
    return t;
  };
  const createObjectStore = (n: string, o?: { keyPath: string }) => (stores.set(n, new Map()), paths.set(n, o?.keyPath));
  vi.stubGlobal('IDBKeyRange', { bound: (from: string, to: string) => ({ from, to }) });
  vi.stubGlobal('indexedDB', {
    open: () => {
      const r: Request = { result: { createObjectStore, transaction, close: () => undefined } };
      setTimeout(() => {
        if (!stores.size) r.onupgradeneeded?.();
        r.onsuccess?.();
      });
      return r;
    },
  });
  return (name: string) => [...stores.get(name)!.keys()].sort();
}

const facts: PageFacts = { url: 'https://social.example.com/pat', title: 'Pat', takenAt: '2026-02-07T10:00:00.000Z', text: 'otter in the reeds', files: [], extra: {} };
const files = ['first', 'second'].map((t) => new TextEncoder().encode(t).buffer as ArrayBuffer);
const to = async (address = 'https://archive.example.com'): Promise<Connection> => ({ address, device: 'abcdefghij12', key: await signingKey('aMadeUpKeyForTheTests1234567890') });

let keys: ReturnType<typeof madeUpStore>;
let store: Store;
beforeEach(async () => {
  keys = madeUpStore();
  store = await Store.open();
  await store.connect(await to());
});

describe('the store', () => {
  it('gives a page back as it was put in, and leaves nothing of it once it is removed', async () => {
    await store.add('one', 'https://archive.example.com', facts, files);
    await store.add('two', 'https://archive.example.com', facts, files.slice(1));
    expect(await store.facts('one')).toEqual(facts);
    expect(new TextDecoder().decode(await store.file('one', 1))).toBe('second');
    expect(keys('sealed')).toEqual(['one/0', 'one/1', 'one/2', 'two/0', 'two/1']);
    await store.remove('one');
    expect([keys('waiting'), keys('sealed')]).toEqual([['two'], ['two/0', 'two/1']]);
    await store.remove('two');
    expect([keys('waiting'), keys('sealed'), keys('keys')]).toEqual([[], [], ['connection', 'lock']]);
  });
  it('forgets the keys, the pages and their locked pictures', async () => {
    await store.add('one', 'https://archive.example.com', facts, files);
    await store.forget();
    expect([keys('keys'), keys('waiting'), keys('sealed')]).toEqual([[], [], []]);
  });
  it('locks the pages with a key that can\'t be read out', async () => {
    const made = vi.spyOn(crypto.subtle, 'generateKey');
    await store.add('one', 'https://archive.example.com', facts, files);
    const lock = (await made.mock.results[0].value) as CryptoKey;
    made.mockRestore();
    expect(lock.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', lock)).rejects.toThrow();
  });
  it('keeps nothing, not even a new key, if the connection went away meanwhile', async () => {
    await store.forget();
    await expect(store.add('one', 'https://archive.example.com', facts, files)).rejects.toThrow(OtherArchive);
    expect([keys('keys'), keys('waiting'), keys('sealed')]).toEqual([[], [], []]);
  });
  it('keeps no page that was made for another archive', async () => {
    await store.add('one', 'https://archive.example.com', facts, files);
    expect(await store.connect(await to('https://other.example.com'), true)).toBe(0);
    await expect(store.add('two', 'https://archive.example.com', facts, files)).rejects.toThrow(OtherArchive);
    expect([keys('waiting'), keys('sealed'), keys('keys')]).toEqual([['one'], ['one/0', 'one/1', 'one/2'], ['connection', 'lock']]);
    expect(await store.facts('one')).toEqual(facts);
  });
  it('moves pages that wait to another archive only when the person says so', async () => {
    await store.add('one', 'https://archive.example.com', facts, files);
    expect(await store.connect(await to('https://other.example.com'))).toBe(1);
    expect([(await store.connection())?.address, (await store.waiting())[0].to]).toEqual(['https://archive.example.com', 'https://archive.example.com']);
    expect(await store.connect(await to('https://other.example.com'), true)).toBe(0);
    expect([(await store.connection())?.address, (await store.waiting())[0].to]).toEqual(['https://other.example.com', 'https://other.example.com']);
  });
});
