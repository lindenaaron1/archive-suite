/**
 * The part in the background, with a made-up browser around it: what the person is told, when the browser ends this part
 * or is closed, when the archive says no, and when the connection goes. What the archive really answers is in sending.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Made } from '../src/capture.js';
import type { ItemResult } from '../src/archive.js';
import type { Now } from '../src/state.js';
import { OtherArchive } from '../src/store.js';
import { Memory } from './memory.js';

const HOME = 'chrome-extension://button/';
const ADDRESS = 'https://archive.example.com';
const PAGE = 'https://social.example.com/pat';

/** The browser: what it keeps between two lives of the background part. */
function madeUpBrowser() {
  const area = (kept: Record<string, unknown>) => ({
    kept,
    get: async (keys: string | string[]) => Object.fromEntries([keys].flat().filter((k) => k in kept).map((k) => [k, structuredClone(kept[k])])),
    set: async (values: Record<string, unknown>) => void Object.assign(kept, structuredClone(values)),
    remove: async (keys: string | string[]) => [keys].flat().forEach((k) => delete kept[k]),
  });
  const alarms = new Map<string, object>();
  const notices: Array<{ id: string; title: string; message: string }> = [];
  const heard: Record<string, (...a: never[]) => unknown> = {};
  const hears = (name: string) => ({ addListener: (f: (...a: never[]) => unknown) => void (heard[name] = f), removeListener: () => undefined });
  const chrome = {
    runtime: { getManifest: () => ({ version: '1.0.0' }), getURL: (p: string) => HOME + p, getPlatformInfo: async () => ({ os: 'win' }), getContexts: async () => [], openOptionsPage: async () => undefined, onMessage: hears('message'), onInstalled: hears('installed'), onStartup: hears('startup') },
    tabs: { get: async () => ({ id: 7, url: PAGE }), create: async () => ({ id: 8 }), update: async () => ({}) },
    storage: { local: area({}), session: area({}) },
    alarms: { onAlarm: hears('alarm'), create: async (n: string, o: object) => void alarms.set(n, o), get: async (n: string) => alarms.get(n), clear: async (n: string) => alarms.delete(n) },
    notifications: { onClicked: hears('clicked'), onButtonClicked: hears('button'), create: async (id: string, o: { title: string; message: string }) => (notices.push({ id, title: o.title, message: o.message }), id), clear: async () => true },
    action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined },
  };
  return { chrome, alarms, notices, heard };
}

let browser: ReturnType<typeof madeUpBrowser>;
let store: Memory;
let picture: () => Promise<Made>;
/** What the archive answers for a page. */
let answers: () => Promise<Partial<ItemResult> & { result: ItemResult['result'] }>;
let settings: () => Promise<{ paused: boolean }>;
let clockAhead = 0;
let asked = 0;
let reports = 0;
/** What the sending code throws when the archive doesn't take the key. */
let Gone: new () => Error;
const items: Array<{ id: string; extra: Record<string, unknown> }> = [];

const made = (o: Partial<Made> = {}): Made => ({ url: PAGE, title: 'Pat', takenAt: '2026-02-07T10:00:00.000Z', text: 'Words', pictures: [{ name: 'page.png', data: new Blob(['picture']) }], width: 10, rows: 10, frames: false, ...o });
const never = <T>() => new Promise<T>(() => undefined);

/** Starts the background part, as the browser does. What the one before had begun never goes on. */
async function begin(ready = true): Promise<void> {
  vi.resetModules();
  vi.stubGlobal('chrome', browser.chrome);
  const real = await vi.importActual<typeof import('../src/archive.js')>('../src/archive.js');
  vi.doMock('../src/archive.js', () => ({
    ...real,
    Archive: class {
      settings = () => (asked++, settings());
      item = async (i: { id: string; extra: Record<string, unknown> }) => (items.push(i), { id: i.id, ...(await answers()) });
      askForFiles = async () => [];
      upload = async () => undefined;
      report = async () => void reports++;
      get clockAhead() {
        return clockAhead;
      }
    },
  }));
  Gone = real.NotConnected;
  vi.doMock('../src/store.js', () => ({ OtherArchive, Store: { open: async () => store } }));
  vi.doMock('../src/capture.js', () => ({ capturePage: () => picture() }));
  await import('../src/worker.js');
  if (ready) await say({ do: 'hello' });
}

/** A message from the button's window. Gives the answer, or nothing if the message was not taken. */
function say(m: object, sender: { url?: string } = { url: `${HOME}popup.html` }): Promise<unknown> {
  return new Promise((done) => {
    const waits = (browser.heard.message as unknown as (m: object, s: object, r: (a: unknown) => void) => boolean | undefined)(m, sender, done);
    if (waits !== true) setTimeout(() => done(undefined), 20);
  });
}
const now = () => browser.chrome.storage.session.kept.now as Now | undefined;
const until = (what: () => boolean) => vi.waitFor(() => { if (!what()) throw new Error(`not yet: ${JSON.stringify(now())}`); }, { timeout: 8000, interval: 5 });
async function click(): Promise<Now> {
  expect(await say({ do: 'archive', tabId: 7 })).toEqual({ taken: true });
  await until(() => now()?.state !== undefined && now()?.state !== 'working');
  const answer = now()!;
  await until(() => !browser.alarms.has('watch'));
  await new Promise((r) => setTimeout(r, 5));
  return answer;
}

beforeEach(async () => {
  browser = madeUpBrowser();
  store = new Memory({ address: ADDRESS, device: 'abcdefghij12', key: {} as CryptoKey });
  picture = async () => made();
  answers = async () => ({ result: 'stored' });
  settings = async () => ({ paused: false });
  clockAhead = 0;
  asked = 0;
  reports = 0;
  items.length = 0;
  await begin();
});
afterEach(() => {
  vi.doUnmock('../src/archive.js');
  vi.doUnmock('../src/store.js');
  vi.doUnmock('../src/capture.js');
});

describe('the answer to a click', () => {
  it('is "Kept" when all of the page is there, and nothing is left behind', async () => {
    expect(await click()).toMatchObject({ state: 'kept', text: 'Kept', part: false, more: '1 picture of the whole length, with the words, the address and the time.' });
    expect(store.list.size).toBe(0);
    expect(browser.chrome.storage.local.kept).not.toHaveProperty('atWork');
    expect(browser.notices.map((n) => n.title)).toEqual(['Kept']);
  });
  it('never says "Kept" alone or "the whole length" when something is missing', async () => {
    picture = async () => made({ cut: 'A part is missing.' });
    expect(await click()).toMatchObject({ state: 'kept', text: 'Kept, but not all of it', part: true, more: 'A part is missing.' });
    expect(items[0].extra.cut).toBe('A part is missing.');
  });
  it('lets the archive read the picture when words stand in a frame that can\'t be read', async () => {
    await click();
    picture = async () => made({ frames: true });
    await browser.chrome.storage.session.remove('now');
    await click();
    expect(items.map((i) => i.extra.pagePicture)).toEqual([true, undefined]);
  });
  it('says when the computer has no room', async () => {
    store.add = () => Promise.reject(Object.assign(new Error('full'), { name: 'QuotaExceededError' }));
    expect(await click()).toMatchObject({ state: 'problem', text: 'Not kept', more: expect.stringMatching(/no room left/) });
  });
  it('is not "Not kept" when a note fails after the page was stored', async () => {
    store.note = () => Promise.reject(new Error('full'));
    settings = () => Promise.reject(new TypeError('Failed to fetch'));
    expect(await click()).toMatchObject({ state: 'waits', text: 'Not in the archive yet' });
    expect(store.list.size).toBe(1);
  });
  it('names a wrong clock, and the archive gets the difference, the same at each try', async () => {
    clockAhead = 5 * 86_400;
    answers = async () => ({ result: items.length < 2 ? 'failed' : 'stored' });
    expect((await click()).state).toBe('waits');
    clockAhead = 5 * 86_400 + 3;
    await say({ do: 'send' });
    expect(items.map((i) => i.extra.clockWrongBySeconds)).toEqual([432_000, 432_000]);
    expect(now()).toMatchObject({ state: 'kept', more: expect.stringMatching(/at least 5 days ahead/) });
  });
  it('is right when another run has sent the page', async () => {
    answers = async () => ({ result: items.length < 2 ? 'later' : 'known' });
    const answer = click();
    await until(() => /putting them away/.test(now()?.text ?? ''));
    await say({ do: 'send' });
    expect(store.list.size).toBe(0);
    expect(await answer).toMatchObject({ state: 'kept', text: 'Kept' });
  });
});

describe('when the browser ends the part in the background', () => {
  it('has set an alarm that starts it again, and says that nothing was kept', async () => {
    picture = never;
    await say({ do: 'archive', tabId: 7 });
    await until(() => browser.alarms.has('watch'));
    await begin();
    expect(now()).toMatchObject({ state: 'problem', text: 'Not kept', more: expect.stringMatching(/ended the work before the picture was ready/) });
    expect(browser.notices.map((n) => n.title)).toEqual(['Not kept']);
    expect(browser.alarms.has('watch')).toBe(false);
  });
  it('says that the page waits if it was stored, and "Kept" when it is sent', async () => {
    settings = never;
    await say({ do: 'archive', tabId: 7 });
    await until(() => asked > 0);
    // The next try is planned before the first one begins.
    expect(browser.alarms.has('send')).toBe(true);
    settings = async () => ({ paused: false });
    await begin();
    expect(now()).toMatchObject({ state: 'waits', text: 'Not in the archive yet' });
    await say({ do: 'send' });
    expect(now()).toMatchObject({ state: 'kept', text: 'Kept' });
    expect(store.list.size).toBe(0);
  });
  it('says "Kept" if the archive had it already', async () => {
    store.remove = never;
    await say({ do: 'archive', tabId: 7 });
    await until(() => 'last' in browser.chrome.storage.session.kept);
    await begin();
    expect(now()).toMatchObject({ state: 'kept', text: 'Kept' });
  });
});

describe('when the browser is closed and opened again', () => {
  it('tells of a picture that was not finished, without its address on the disk', async () => {
    picture = never;
    await say({ do: 'archive', tabId: 7 });
    await until(() => 'atWork' in browser.chrome.storage.local.kept);
    expect(JSON.stringify(browser.chrome.storage.local.kept)).not.toContain('example.com');
    for (const k of Object.keys(browser.chrome.storage.session.kept)) delete browser.chrome.storage.session.kept[k];
    await begin();
    expect(browser.notices).toEqual([{ id: 'answer', title: 'Not kept', message: expect.stringMatching(/was not finished .* because the browser was closed/) }]);
    await begin();
    expect(browser.notices).toHaveLength(1);
  });
  it('sends nothing before it is known what became of the work before', async () => {
    store.page(PAGE, '2026-02-07T10:00:00.000Z', [Buffer.from('a')]);
    const { session } = browser.chrome.storage;
    const { get } = session;
    let open = (): void => undefined;
    const gate = new Promise<void>((r) => (open = r));
    session.get = async (keys) => (await gate, get(keys));
    await begin(false);
    (browser.heard.startup as () => void)();
    await new Promise((r) => setTimeout(r, 30));
    expect(asked).toBe(0);
    open();
    await until(() => store.list.size === 0);
  });
  it('sends what waits', async () => {
    store.page(PAGE, '2026-02-07T10:00:00.000Z', [Buffer.from('a')]);
    (browser.heard.startup as () => void)();
    await until(() => store.list.size === 0);
  });
});

describe('what the archive never takes', () => {
  it('stays, marked, with a notice, and is sent again only when the person says so', async () => {
    const id = store.page(PAGE, '2026-02-07T10:00:00.000Z', [Buffer.from('a')]);
    answers = async () => ({ result: 'refused', message: 'It is too old.' });
    await say({ do: 'send' });
    expect(store.list.get(id)!.w).toMatchObject({ refused: true, why: 'It is too old.' });
    expect(browser.notices).toEqual([{ id: 'refused', title: 'The archive did not take a page that waited', message: expect.stringMatching(/^It is too old\. The page is still on this computer/) }]);
    expect(browser.alarms.has('send')).toBe(false);
    await say({ do: 'send' });
    expect(items).toHaveLength(1);
    answers = async () => ({ result: 'stored' });
    await say({ do: 'send', again: true });
    expect(store.list.size).toBe(0);
  });
  it('is told in the answer to the click', async () => {
    answers = async () => ({ result: 'refused', message: 'No.' });
    expect(await click()).toMatchObject({ state: 'problem', text: 'Not kept', more: expect.stringMatching(/^No\. The picture is still on this computer/) });
    expect(store.list.size).toBe(1);
  });
});

describe('the connection', () => {
  it('gone while the picture is made: nothing is stored, and the person hears it', async () => {
    let go = (_m: Made): void => undefined;
    picture = () => new Promise((r) => (go = r));
    await say({ do: 'archive', tabId: 7 });
    await until(() => browser.alarms.has('watch'));
    await store.forget();
    // The settings hear at once that it is done; they don't wait for the picture.
    await say({ do: 'disconnected' });
    expect(now()?.state).toBe('working');
    await vi.waitFor(() => { go(made()); if (now()) throw new Error('not yet'); });
    expect(browser.notices).toEqual([{ id: 'answer', title: 'Not kept', message: expect.stringMatching(/was disconnected/) }]);
    expect(store.list.size).toBe(0);
    expect([browser.chrome.storage.session.kept, browser.chrome.storage.local.kept]).toEqual([{}, {}]);
  });
  it('gone while a page is sent: nothing of it is left, whatever the archive answers', async () => {
    for (const end of ['kept', 'no key'] as const) {
      store.c = { address: ADDRESS, device: 'abcdefghij12', key: {} as CryptoKey };
      let go = (): void => undefined;
      const gate = new Promise<void>((r) => (go = r));
      let reached = false;
      const at = async (): Promise<void> => {
        reached = true;
        await gate;
      };
      if (end === 'kept') answers = async () => (await at(), { result: 'stored' });
      else settings = () => at().then(() => Promise.reject(new Gone()));
      await say({ do: 'archive', tabId: 7 });
      await until(() => reached);
      // As the settings do it.
      await store.forget();
      await browser.chrome.storage.local.remove(['refused', 'reported', 'reminder', 'remindAt']);
      await say({ do: 'disconnected' });
      const n = browser.notices.length;
      go();
      await until(() => browser.notices.length > n);
      await until(() => !now());
      await new Promise((r) => setTimeout(r, 20));
      expect([browser.chrome.storage.session.kept, browser.chrome.storage.local.kept], end).toEqual([{}, {}]);
      expect([...browser.alarms.keys()], end).toEqual([]);
    }
    expect(reports).toBe(1);
  });
  it('gone while the page is sent: it is not told as waiting', async () => {
    let go = (_e: Error): void => undefined;
    settings = () => new Promise((_, bad) => (go = bad));
    const answer = click();
    await until(() => asked > 0);
    await store.forget();
    go(new TypeError('Failed to fetch'));
    expect(await answer).toMatchObject({ state: 'problem', text: 'Not kept', more: expect.stringMatching(/deleted on this computer/) });
  });
  it('says once that the key was taken back', async () => {
    store.page(PAGE, '2026-02-07T10:00:00.000Z', [Buffer.from('a')]);
    settings = () => Promise.reject(new Gone());
    await say({ do: 'send' });
    await say({ do: 'send' });
    expect(browser.notices).toEqual([{ id: 'key', title: 'Pages wait: this browser needs a new line', message: expect.stringMatching(/press Add a browser/) }]);
    expect(browser.chrome.storage.local.kept.refused).toBe(true);
    // Without a page that waits the archive isn't asked, and that proves nothing.
    store.list.clear();
    await say({ do: 'send' });
    expect(browser.chrome.storage.local.kept.refused).toBe(true);
  });
  it('tells the newest reason of a page that waits, so that two answers never contradict each other', async () => {
    settings = () => Promise.reject(new TypeError('Failed to fetch'));
    expect(await click()).toMatchObject({ state: 'waits', more: expect.stringMatching(/can't be reached now.* is sent by itself/) });
    settings = () => Promise.reject(new Gone());
    await say({ do: 'send' });
    expect(now()).toMatchObject({ state: 'waits', text: 'Not in the archive yet', more: expect.stringMatching(/^The archive doesn't take the key of this browser any more.* Until then the page waits/) });
    settings = async () => ({ paused: false });
    await say({ do: 'send' });
    expect(now()).toMatchObject({ state: 'kept', text: 'Kept', more: '1 picture of the whole length, with the words, the address and the time.' });
  });
  it('taken away by the person: the address of the last page and the list are forgotten', async () => {
    await click();
    await browser.chrome.storage.session.set({ round: { pages: [PAGE], at: 0, tabId: 7 } });
    await store.forget();
    await say({ do: 'disconnected' });
    expect(browser.chrome.storage.session.kept).toEqual({});
    expect([...browser.alarms.keys()]).toEqual([]);
  });
});

it('takes no word from a web page', async () => {
  for (const sender of [{ url: 'https://social.example.com/' }, { url: 'https://button/popup.html' }, {}]) expect(await say({ do: 'archive', tabId: 7 }, sender)).toBeUndefined();
  expect(now()).toBeUndefined();
  expect(items).toHaveLength(0);
});
