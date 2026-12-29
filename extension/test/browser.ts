/**
 * The browser button in a real browser, from the pasted line to the item in the archive: made-up pages from a server of
 * this test, and the repository's own local mode as the archive (the program that "npm run local" starts).
 *
 * The browser is the Chrome of this computer, or in GitHub Actions the Chromium of Playwright. BUTTON_BROWSER names another
 * one: "msedge", or the path of a program. It runs without a window, with an empty profile of its own that is deleted at the end.
 *
 * Two things differ from a person's browser. Its question whether the button may talk to the archive's address can't be
 * answered by a program. So the long story runs with a copy that has the right to 127.0.0.1 from the start, and the last
 * part ("packed") with the packed files as they are and with "no" as the answer. The made-up pages have another name, so the
 * button gets no right to them but by the click. And the click on the button in the bar comes from the browser's own
 * interface for tests, which gives the same right to the page as a hand does.
 *
 *   tsx extension/test/browser.ts [story|floats|dense|packed|weekly]
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { PNG } from 'pngjs';
import puppeteer, { type Browser, type Extension, type Page, type WebWorker } from 'puppeteer-core';
import type { DeviceKey, DeviceView, Item } from '../../core/client/types.js';
import { MOVED, OTHER_ADDRESS } from '../src/capture.js';
import { readLine } from '../src/line.js';
import { blockColour, COOKIES, END, FOOTER, HEADER, SIDE, startSite, type Site } from './site.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repository = path.join(here, '..', '..');
const shots = path.join(here, '..', '.cache', 'pages');
const root = mkdtempSync(path.join(tmpdir(), 'archive-button-browser-'));
const PASSWORD = 'a made-up password';

let checks = 0;
let failed = 0;
const ok = (what: string): void => {
  checks++;
  console.log(`ok   ${what}`);
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until<T>(what: string, look: () => Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await look();
    if (got) return got;
    if (Date.now() > end) throw new Error(`This never happened: ${what}`);
    await sleep(150);
  }
}

// --- The archive ---------------------------------------------------------------------------------------------------------

/** The way to the archive, which the test can cut and slow down. */
interface Way {
  readonly address: string;
  state: 'open' | 'cut';
  /** Milliseconds until a picture that was sent is answered. */
  slow: number;
  readonly asked: string[];
  close(): Promise<void>;
}
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}
/** `host`: the name the archive knows itself by, if this way has another one. */
async function startWay(to: () => number, host?: string): Promise<Way> {
  const server: Server = createServer((req, res) => {
    way.asked.push(`${req.method} ${(req.url ?? '').split('?')[0]}`);
    if (way.state === 'cut') return void req.socket.destroy();
    const on = request({ host: '127.0.0.1', port: to(), method: req.method, path: req.url, headers: { ...req.headers, ...(host ? { host } : {}) } }, (a) => {
      setTimeout(
        () => {
          res.writeHead(a.statusCode ?? 500, a.headers);
          a.pipe(res);
        },
        req.method === 'PUT' ? way.slow : 0,
      );
    });
    on.on('error', () => res.destroy());
    req.pipe(on);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const way: Way = {
    address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    state: 'open',
    slow: 0,
    asked: [],
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
  return way;
}

class TryArchive {
  private token = '';
  readonly folder = path.join(root, 'archive');
  private constructor(
    private readonly program: ChildProcess,
    readonly way: Way,
    private readonly port: number,
  ) {}
  /** The same archive at another address. */
  another = () => startWay(() => this.port, new URL(this.way.address).host);

  static async start(): Promise<TryArchive> {
    const port = await freePort();
    const way = await startWay(() => port);
    const folder = path.join(root, 'archive');
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const program = spawn(process.execPath, ['--import', tsx, 'core/local/main.ts'], {
      cwd: repository,
      env: { ...process.env, LOCAL_FOLDER: folder, LOCAL_PORT: String(port), LOCAL_MADE_UP_PORT: '0', LOCAL_PASSWORD: PASSWORD, LOCAL_ADDRESS: way.address, LOCAL_HOSTS: new URL(way.address).host, LOCAL_TICK: '1' },
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    });
    await new Promise<void>((started, bad) => {
      let said = '';
      program.stdout!.on('data', (d: Buffer) => {
        said = (said + d.toString()).slice(-2000);
        if (said.includes('Stop with Ctrl+C')) started();
      });
      program.on('exit', (code) => bad(new Error(`The local mode ended (${code}). ${said}`)));
      setTimeout(() => bad(new Error(`The local mode didn't start. ${said}`)), 120_000).unref();
    });
    const a = new TryArchive(program, way, port);
    a.token = ((await (await fetch(`${way.address}/api/local/signin`, { method: 'POST', body: JSON.stringify({ password: PASSWORD }) })).json()) as { token: string }).token;
    return a;
  }

  async owner<T>(method: string, p: string, body?: unknown): Promise<T> {
    const r = await fetch(`${this.way.address}${p}`, { method, headers: { authorization: `Bearer ${this.token}`, connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    assert.ok(r.ok, `${method} ${p}: ${r.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }
  addBrowser = () => this.owner<DeviceKey>('POST', '/api/devices', { type: 'browser', name: 'My browser', allowed: true });

  private folders(): string[] {
    const dir = path.join(this.folder, 'archive', 'items');
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.name === 'item.json').map((e) => e.parentPath);
  }
  kept(end = ''): Array<{ item: Item; file(name: string): Buffer; pictures(): PNG[] }> {
    return this.folders()
      .map((dir) => ({ dir, item: JSON.parse(readFileSync(path.join(dir, 'item.json'), 'utf8')) as Item }))
      .filter(({ item }) => item.sourceId.endsWith(end))
      .sort((a, b) => a.item.sentAt.localeCompare(b.item.sentAt))
      .map(({ dir, item }) => {
        const file = (name: string) => readFileSync(path.join(dir, ...item.files.find((f) => f.name === name)!.path.split('/')));
        const names = item.files.filter((f) => f.role === 'attachment' && f.name.startsWith('page')).map((f) => f.name).sort();
        return { item, file, pictures: () => names.map((n) => PNG.sync.read(file(n))) };
      });
  }
  async stop(): Promise<void> {
    const gone = new Promise((r) => this.program.once('exit', r));
    this.program.kill();
    await gone;
    await this.way.close();
  }
}

// --- The browser ---------------------------------------------------------------------------------------------------------

class Button {
  worker!: WebWorker;
  id = '';
  private extension!: Extension;
  private constructor(
    readonly browser: Browser,
    readonly site: Site,
    private readonly way: Way,
  ) {}

  static async start(site: Site, way: Way, profile: string, o: { readonly args?: string[]; readonly asItIs?: boolean } = {}): Promise<Button> {
    // The copy under test: the packed files, with the right to 127.0.0.1 that a person would give when asked.
    const copy = path.join(root, `${profile}-button`);
    cpSync(path.join(here, '..', 'dist', 'unpacked'), copy, { recursive: true });
    if (!o.asItIs) {
      const manifest = JSON.parse(readFileSync(path.join(copy, 'manifest.json'), 'utf8')) as Record<string, unknown>;
      writeFileSync(path.join(copy, 'manifest.json'), JSON.stringify({ ...manifest, host_permissions: ['http://127.0.0.1/*'] }));
    }
    const named = process.env.BUTTON_BROWSER;
    const program = named && /[\\/]/.test(named) ? { executablePath: named } : named === 'msedge' ? { executablePath: process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : '/usr/bin/microsoft-edge' } : process.env.CI ? { executablePath: chromium.executablePath() } : { channel: 'chrome' as const };
    const browser = await puppeteer.launch({
      ...program,
      headless: true,
      pipe: true,
      enableExtensions: true,
      userDataDir: path.join(root, profile),
      defaultViewport: null,
      args: ['--window-size=1000,800', '--no-first-run', '--host-resolver-rules=MAP *.example.com 127.0.0.1', '--lang=en-US', ...(process.env.CI && process.platform === 'linux' ? ['--no-sandbox'] : []), ...(o.args ?? [])],
    });
    const b = new Button(browser, site, way);
    b.id = await browser.installExtension(copy);
    b.extension = await until('the button is installed', async () => (await browser.extensions()).get(b.id));
    await b.wake();
    return b;
  }
  /** One part of the story. If it fails, the others are still tried, so that one run tells everything. */
  async part(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      failed++;
      console.log(`FAIL ${(err as Error).stack}\n     The button says: ${JSON.stringify(await this.now().catch(() => undefined))}`);
      this.way.state = 'open';
      this.way.slow = 0;
      await until('the button rests', async () => (await this.now())?.state !== 'working', 240_000).catch(() => undefined);
      for (const p of await this.browser.pages()) if (p.url() !== 'about:blank') await p.close().catch(() => undefined);
    }
  }
  async close(): Promise<void> {
    await this.browser.close();
  }
  async wake(): Promise<void> {
    const t = await this.browser.waitForTarget((x) => x.type() === 'service_worker' && x.url().includes(this.id), { timeout: 20_000 });
    this.worker = (await t.worker())!;
    this.worker.on('console', (m) => console.log(`     [button] ${m.text()}`));
  }
  /** Ends the background part, as the browser does when it wants its memory back. */
  async end(): Promise<void> {
    const old = this.browser.targets().find((x) => x.type() === 'service_worker' && x.url().includes(this.id));
    await this.worker.close();
    await until('the background part is gone', async () => !old || !this.browser.targets().includes(old));
  }
  at = (p: string) => `http://pages.example.com:${this.site.port}${p}`;
  own = (p: string) => `chrome-extension://${this.id}/${p}`;

  async open(p: string, wait: 'load' | 'networkidle0' = 'load'): Promise<Page> {
    const page = await this.browser.newPage();
    await page.goto(this.at(p), { waitUntil: wait });
    return page;
  }
  /** The click on the button in the bar of the browser. Gives its window. */
  async window(page: Page): Promise<Page> {
    await page.bringToFront();
    for (const t of this.browser.targets()) if (t.url() === this.own('popup.html')) await (await t.asPage()).close().catch(() => undefined);
    await page.triggerExtensionAction(this.extension);
    const t = await this.browser.waitForTarget((x) => x.url() === this.own('popup.html'), { timeout: 15_000 });
    const w = await t.asPage();
    await w.waitForSelector('#main button');
    return w;
  }
  /** Both clicks, and the answer. */
  async archive(page: Page, ms = 240_000): Promise<{ state: string; text: string; more: string; window: Page }> {
    const window = await this.window(page);
    await window.waitForSelector('#archive:not([disabled])').catch(async (err: Error) => {
      throw new Error(`${err.message}. The window says: ${await window.evaluate(() => document.body.innerText)}`);
    });
    await window.click('#archive');
    return { ...(await this.answer(ms)), window };
  }
  async now(): Promise<{ state: string; text: string; more?: string; at: string } | undefined> {
    return this.worker.evaluate(async () => (await chrome.storage.session.get('now')).now as never);
  }
  async answer(ms = 240_000): Promise<{ state: string; text: string; more: string }> {
    await until('the work begins', async () => (await this.now())?.state === 'working', 10_000).catch(() => undefined);
    const n = await until('an answer', async () => {
      const x = await this.now();
      return x && x.state !== 'working' && x;
    }, ms);
    return { state: n.state, text: n.text, more: n.more ?? '' };
  }
  /** `allowed`: false answers the browser's question about the address with no. */
  async connect(line: string, allowed = true, first?: RegExp): Promise<Page> {
    const page = await this.browser.newPage();
    await page.goto(this.own('setup.html'));
    await page.waitForSelector('#connect');
    if (!(await page.$('#line'))) await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Paste a new line')!.click());
    // As text: the functions of this file are changed on the way to the browser and would not run there.
    if (!allowed) assert.equal(await page.evaluate("Object.defineProperty(chrome, 'permissions', { value: { request: async () => false, remove: async () => false }, configurable: true }); chrome.permissions.request()"), false);
    await page.type('#line', line);
    if (first) {
      await press(page, 'Connect');
      assert.match((await until('a question', () => page.evaluate(() => document.querySelector('#connect .answer')?.textContent)))!, first);
    }
    await press(page, 'Connect');
    const said = await until('an answer to the line', () => page.evaluate(() => {
      const t = document.querySelector('#connect .answer')?.textContent;
      return t && !/If you press Connect again/.test(t) && t;
    }), 60_000);
    assert.match(said, /^Connected\./);
    return page;
  }
  waiting = (): Promise<number> => this.count('waiting');
  /** How much lies in one part of the button's store: "waiting", "sealed" (the locked pages and pictures) or "keys". */
  count = (part: string): Promise<number> =>
    this.worker.evaluate(
      (name) =>
        new Promise<number>((done, bad) => {
          const r = indexedDB.open('archive-suite');
          r.onerror = () => bad(new Error('no store'));
          r.onsuccess = () => {
            const c = r.result.transaction(name).objectStore(name).count();
            c.onsuccess = () => {
              r.result.close();
              done(c.result);
            };
          };
        }),
      part,
    );
}
const press = (page: Page, text: string) =>
  page.evaluate((t) => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent === t);
    if (!b) throw new Error(`There is no button "${t}".`);
    b.click();
  }, text);

/** Kept, and nothing is missing. */
const whole = (a: { state: string; text: string; more: string }) => assert.deepEqual([a.state, a.text], ['kept', 'Kept'], `${a.text} ${a.more}`);

// --- Looking at pictures -------------------------------------------------------------------------------------------------

type Colour = readonly number[];
/** The colours down one column of all pictures of a page, each with the number of rows it goes on for. */
function column(pictures: readonly PNG[], x: number): Array<{ colour: string; rows: number }> {
  const out: Array<{ colour: string; rows: number }> = [];
  for (const p of pictures) {
    for (let y = 0; y < p.height; y++) {
      const i = (y * p.width + x) * 4;
      const colour = `${p.data[i]},${p.data[i + 1]},${p.data[i + 2]}`;
      const last = out.at(-1);
      if (last?.colour === colour) last.rows++;
      else out.push({ colour, rows: 1 });
    }
  }
  // Where two blocks meet between two rows of a zoomed page, a row or two has a colour in between.
  return out.filter((r) => r.rows > 2);
}
function same(got: ReturnType<typeof column>, want: ReadonlyArray<readonly [Colour, number]>, what: string): void {
  assert.deepEqual(got.map((g) => g.colour), want.map(([c]) => c.join(',')), `${what}: the parts of the page, in order`);
  for (const [i, g] of got.entries()) assert.ok(Math.abs(g.rows - want[i][1]) <= 2, `${what}: part ${i + 1} has ${g.rows} rows, not ${want[i][1]}`);
}
const has = (p: PNG, c: Colour) => {
  for (let i = 0; i < p.data.length; i += 4) if (p.data[i] === c[0] && p.data[i + 1] === c[1] && p.data[i + 2] === c[2]) return true;
  return false;
};
const rowsOf = (pictures: readonly PNG[]) => pictures.reduce((n, p) => n + p.height, 0);

const WHITE = [255, 255, 255] as const;
async function longPage(b: Button, archive: TryArchive, what: string): Promise<void> {
  const page = await b.open('/long');
  await page.evaluate(() => scrollTo(0, 300));
  const before = await page.evaluate(() => ({ html: document.documentElement.outerHTML.length, styles: document.querySelectorAll('[style]').length, at: scrollY }));
  const n = archive.kept('/long').length;
  const a = await b.archive(page);
  whole(a);
  const kept = archive.kept('/long');
  assert.equal(kept.length, n + 1);
  const { item, file, pictures: read } = kept.at(-1)!;
  const facts = await page.evaluate(() => ({ s: devicePixelRatio, high: document.documentElement.scrollHeight, wide: innerWidth, at: scrollY, styles: document.querySelectorAll('[style]').length, img: document.images[0].getBoundingClientRect().height }));
  const pictures = read();
  const { s } = facts;
  assert.ok(Math.abs(rowsOf(pictures) - facts.high * s) <= 3, `${what}: ${rowsOf(pictures)} rows, and the page has ${facts.high * s}`);
  assert.ok(pictures.every((p) => p.width === pictures[0].width && Math.abs(p.width - facts.wide * s) <= 2));
  const parts: Array<[Colour, number]> = [[HEADER, 60 * s]];
  for (let i = 1; i <= 12; i++) parts.push([blockColour(i), 330 * s], [blockColour(i + 100), facts.img * s]);
  parts.push([WHITE, 40 * s], [END, 20 * s]);
  same(column(pictures, Math.round(5 * s)), parts, what);
  assert.ok(pictures.every((p) => !has(p, COOKIES)), `${what}: a bar that stays on the screen is in the long picture`);
  const screen = PNG.sync.read(file('screen-as-it-was.png'));
  assert.ok(has(screen, COOKIES), `${what}: the screen as it was doesn't show the bar`);
  assert.match(item.text ?? '', /Block number 1\b[\s\S]*Block number 12\b[\s\S]*The last words: heron at the pond/);
  assert.equal(item.title, 'A long page');
  assert.equal(item.account, 'pages.example.com');
  assert.deepEqual({ address: item.extra?.address, way: item.way, byHand: item.byHand }, { address: b.at('/long'), way: 'browser-button', byHand: true });
  assert.ok(Math.abs(Date.parse(item.sentAt) - Date.now()) < 300_000);
  assert.deepEqual({ at: facts.at, styles: facts.styles }, { at: before.at, styles: before.styles }, `${what}: the page is not as it was`);
  await page.close();
  ok(`${what}: ${rowsOf(pictures)} rows in ${pictures.length} picture(s) at ${s} dots a point; every part once and in order, the header once, the mark at the end, all lazy pictures; the page is as it was`);
}

// --- The story -----------------------------------------------------------------------------------------------------------

async function story(site: Site, archive: TryArchive): Promise<void> {
  const b = await Button.start(site, archive.way, 'profile');
  try {
    const { way } = archive;
    // The first page of a new button is its settings.
    const welcome = await (await b.browser.waitForTarget((t) => t.url() === b.own('setup.html'), { timeout: 15_000 })).asPage();
    await welcome.waitForSelector('#line');
    await welcome.screenshot({ path: path.join(shots, 'settings-new.png'), fullPage: true });
    await welcome.type('#line', 'AS1.this-is-not-a-line');
    await press(welcome, 'Connect');
    assert.match(await welcome.$eval('#connect .answer', (e) => e.textContent ?? ''), /cut off/);
    ok('a wrong line is answered in plain words');

    const short = await b.open('/short');
    const none = await b.window(short);
    assert.equal(await none.$('#archive'), null);
    assert.match(await none.$eval('#main', (e) => e.textContent ?? ''), /Connect this browser with your archive first/);
    ok('without a connection the button asks for one');

    await welcome.close();
    const first = await archive.addBrowser();
    const settings = await b.connect(first.line);
    assert.equal((await archive.owner<DeviceView>('GET', `/api/devices/${first.device.id}`)).state, 'on');
    assert.equal(await settings.evaluate(() => (document.body.innerHTML.match(/AS1\.[A-Za-z0-9]/) ?? []).length), 0, 'the line still stands on the page');
    await settings.screenshot({ path: path.join(shots, 'settings-connected.png'), fullPage: true });
    ok('the pasted line connects the browser; the web page shows it as connected');

    await b.part(async () => {
      // Nothing without a click.
      const unseen = await b.open('/other');
      const other = await b.browser.newPage();
      await other.goto(b.own('popup.html'));
      const seen = await b.worker.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url, title: t.title })));
      assert.equal(seen.filter((t) => t.url?.includes('/other') || t.title === 'Another page').length, 0, 'the button can read the address of a page it was not clicked on');
      const tabId = seen.find((t) => !t.url)?.id;
      assert.ok(tabId, JSON.stringify(seen));
      await b.worker.evaluate(() => chrome.storage.session.remove('now'));
      await other.evaluate((id) => chrome.runtime.sendMessage({ do: 'archive', tabId: id }), tabId);
      const no = await b.answer();
      assert.deepEqual([no.state, archive.kept().length], ['problem', 0]);
      assert.match(no.more, /in the bar of the browser/);
      await other.close();
      await unseen.close();
      ok('without the click on the button it sees no page, no address, and keeps nothing');
    });
    await b.part(async () => {

    // A page that fits on the screen.
    const s = await b.archive(short);
    assert.equal(s.state, 'kept', s.more);
    await s.window.waitForSelector('#answer.kept');
    await s.window.screenshot({ path: path.join(shots, 'button-kept.png') });
    const one = archive.kept('/short')[0];
    const size = await short.evaluate(() => [innerWidth * devicePixelRatio, innerHeight * devicePixelRatio]);
    assert.deepEqual([one.pictures()[0].width, one.pictures()[0].height], size);
    assert.match(one.item.text!, /The kingfisher came back\./);
    ok('a short page: one picture, its words, and the answer "Kept"');
    });

    await b.part(() => longPage(b, archive, 'a long page'));
    await b.part(async () => {
      const zoomed = await b.open('/other');
      const zoom = (by: number) => b.worker.evaluate(async (z) => (chrome.tabs as unknown as { setZoom(id: number, z: number): Promise<void> }).setZoom((await chrome.tabs.query({ active: true })).at(-1)!.id!, z), by);
      await zoom(1.25);
      try {
        await longPage(b, archive, 'a long page, zoomed to 125 percent');
      } finally {
        await zoomed.bringToFront();
        await zoom(1);
        await zoomed.close();
      }
    });
    await b.part(async () => {

    // A second click is a later state of the same page.
    const again = archive.kept('/long').map((k) => k.item);
    assert.equal(again.length, 2);
    assert.equal(new Set(again.map((i) => i.sourceId)).size, 1);
    assert.notEqual(again[0].version, again[1].version);
    ok('a second click later keeps a later state of the same page');
    });

    await b.part(async () => {
      const page = await b.open('/fixed');
      whole(await b.archive(page));
      const pictures = archive.kept('/fixed')[0].pictures();
      same(column(pictures, 5), [[HEADER, 60], ...Array.from({ length: 20 }, (_, i) => [blockColour(i + 1), 217] as const), [END, 20]], 'a fixed header');
      assert.ok(!pictures.some((p) => has(p, COOKIES)), 'the button that comes with the scrolling is in the picture');
      await page.close();
      ok('a header with position "fixed", gliding scrolling, and a button that comes later: every part once');
    });
    await b.part(async () => {
      const page = await b.open('/program');
      const high = await page.evaluate(() => innerHeight);
      whole(await b.archive(page));
      const pictures = archive.kept('/program')[0].pictures();
      const list = Array.from({ length: 16 }, (_, i) => [blockColour(i + 1), 180] as const);
      same(column(pictures, 155), [[HEADER, 50], ...list, [END, 20], [FOOTER, 40]], 'a list inside a program');
      same(column(pictures, 5), [[HEADER, 50], [SIDE, high - 90], [WHITE, 16 * 180 + 20 - (high - 90)], [FOOTER, 40]], 'the menu beside it');
      await page.close();
      ok('a page whose list scrolls by itself: the whole list, and the frame around it once');
    });
    await b.part(async () => {
      const page = await b.open('/body');
      whole(await b.archive(page));
      same(column(archive.kept('/body')[0].pictures(), 5), [...Array.from({ length: 12 }, (_, i) => [blockColour(i + 1), 251] as const), [END, 20]], 'a body that scrolls');
      await page.close();
      ok('a page whose body scrolls instead of the window');
    });
    await b.part(async () => {
      const page = await b.open('/feed');
      whole(await b.archive(page));
      const { item, pictures } = archive.kept('/feed')[0];
      same(column(pictures(), 700), Array.from({ length: 7 }, (_, i) => [blockColour(i + 1), 1100] as const), 'a feed');
      assert.match(item.text!, /Post number 7/);
      await page.close();
      ok('a feed that loads its next posts at its end is loaded and kept to the end');
    });
    await b.part(async () => {
      // Behind a sign-in: the person signs in, the button only sees what the person sees.
      const page = await b.open('/private');
      assert.match(page.url(), /\/signin$/);
      await Promise.all([page.waitForNavigation(), page.click('#go')]);
      assert.match(page.url(), /\/private$/);
      site.asked.length = 0;
      whole(await b.archive(page));
      const { item, pictures } = archive.kept('/private')[0];
      same(column(pictures(), 5).filter((r) => r.colour !== '255,255,255'), [...Array.from({ length: 6 }, (_, i) => [blockColour(i + 1), 300] as const), [END, 20]], 'behind the sign-in');
      assert.match(item.text!, /otter in the reeds/);
      assert.deepEqual(site.asked, [], 'the button asked the page\'s server for something');
      await page.close();
      ok('a page behind a sign-in: kept as the person sees it, without one request of the button to its server');
    });
    await b.part(async () => {
      // A page that moves by itself is held where it is wanted, and every part of it is there once.
      for (const [how, what] of [['once&to=end', 'a chat that jumps to its end once'], ['every=700&to=end', 'a chat that jumps to its end again and again'], ['every=40', 'a page that jumps to its top 25 times a second']] as const) {
        const page = await b.open(`/restless?${how}`);
        const a = await b.archive(page);
        whole(a);
        same(column(archive.kept(how)[0].pictures(), 5), [...Array.from({ length: 20 }, (_, i) => [blockColour(i + 1), 400] as const), [END, 20]], what);
        await page.close();
        ok(`${what}: all of it, once and in order`);
      }
      // This one moves between the browser's last look and its drawing. Nothing can hold it.
      const page = await b.open('/restless?draw');
      const a = await b.archive(page);
      assert.deepEqual([a.state, a.text, a.more], ['kept', 'Kept, but not all of it', MOVED]);
      assert.equal(archive.kept('draw')[0].item.extra?.cut, MOVED);
      await a.window.waitForSelector('#answer.part');
      await a.window.screenshot({ path: path.join(shots, 'button-part.png') });
      await page.close();
      ok('a page that can\'t be held: the button and the archive say that a part may be missing');
    });
    await b.part(async () => {
      const list = (n: number) => Array.from({ length: n }, (_, i) => [blockColour(i + 1), 400] as const);
      let page = await b.open('/shrinks');
      whole(await b.archive(page));
      same(column(archive.kept('/shrinks')[0].pictures(), 5), [[COOKIES, 300], ...list(12), [END, 20]], 'a page that shrinks');
      await page.close();
      page = await b.open('/grows');
      const a = await b.archive(page);
      same(column(archive.kept('/grows')[0].pictures(), 5), [...list(12), [END, 20]], 'a page that grows');
      assert.deepEqual([a.text, a.more], ['Kept, but not all of it', MOVED]);
      await page.close();
      ok('something above goes away or opens while the pictures are taken: every other part is there once, and what came is told as missing');
    });
    await b.part(async () => {
      const page = await b.open('/person');
      const n = archive.kept().length;
      const a = await b.archive(page);
      assert.deepEqual([a.state, a.text, a.more], ['problem', 'Not kept', OTHER_ADDRESS]);
      assert.equal(page.url(), b.at('/person/kim'));
      assert.deepEqual([archive.kept().length, await b.waiting()], [n, 0]);
      await page.close();
      ok('a page that turns into another one without loading: two are never mixed');
    });
    await b.part(async () => {
      let page = await b.open('/words');
      const a = await b.archive(page);
      assert.deepEqual([a.state, a.text], ['kept', 'Kept, but not all of it'], a.more);
      assert.match(a.more, /more words than the archive takes/);
      const { item } = archive.kept('/words')[0];
      assert.deepEqual([item.title?.length, item.extra?.cut], [2000, a.more]);
      await page.close();
      page = await b.open('/covered');
      const c = await b.archive(page);
      assert.deepEqual([c.state, c.text], ['kept', 'Kept, but not all of it'], c.more);
      assert.match(c.more, /can't be scrolled now/);
      await page.close();
      page = await b.open('/frame', 'networkidle0');
      whole(await b.archive(page));
      assert.equal(archive.kept('/frame')[0].item.extra?.pagePicture, undefined);
      assert.equal(archive.kept('/short')[0].item.extra?.pagePicture, true);
      await page.close();
      ok('too many words and a page that can\'t be scrolled are told, a long title is cut, and with a frame of another address the archive reads the picture itself');
    });
    await b.part(async () => {
      // The browser ends the background part while the picture is made. The button's window starts it again.
      let page = await b.open('/long');
      const n = archive.kept().length;
      let w = await b.window(page);
      await w.click('#archive');
      await until('the picture is being made', async () => /^Picture/.test((await b.now())?.text ?? ''));
      await b.end();
      await w.waitForFunction(() => document.querySelector('#answer')?.textContent === 'Not kept', { timeout: 30_000 });
      assert.match(await w.$eval('#more', (e) => e.textContent ?? ''), /The browser ended the work/);
      await w.waitForSelector('#archive:not([disabled])');
      await b.wake();
      assert.deepEqual([archive.kept().length, await b.waiting()], [n, 0]);
      await page.close();
      // And while it is sent: the page is here, so it is not "Not kept", and the alarm sends it.
      page = await b.open('/short');
      way.slow = 25_000;
      way.asked.length = 0;
      w = await b.window(page);
      await w.click('#archive');
      await until('the picture is on its way', async () => way.asked.some((x) => x.startsWith('PUT')));
      await b.end();
      way.slow = 0;
      await w.waitForFunction(() => document.querySelector('#answer')?.textContent === 'Not in the archive yet', { timeout: 30_000 });
      await w.waitForFunction(() => document.querySelector('#answer')?.textContent === 'Kept', { timeout: 90_000 });
      await b.wake();
      assert.deepEqual([archive.kept().length, await b.waiting()], [n + 1, 0]);
      await page.close();
      ok('the browser ends the background part: before the picture is ready it says "Not kept", and after that the page is sent by itself');
    });
    await b.part(async () => {
      // Two clicks at once, and the window closed: one copy, and the answer as a notice of the browser.
      const page = await b.open('/long');
      const n = archive.kept('/long').length;
      const w = await b.window(page);
      const id = await w.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
      const taken = await w.evaluate(async (tab) => [await chrome.runtime.sendMessage({ do: 'archive', tabId: tab }), await chrome.runtime.sendMessage({ do: 'archive', tabId: tab })], id);
      assert.deepEqual(taken, [{ taken: true }, { taken: false }]);
      await w.waitForSelector('#archive[disabled]');
      await sleep(700);
      await w.screenshot({ path: path.join(shots, 'button-working.png') });
      await w.close();
      assert.equal((await b.answer()).state, 'kept');
      assert.equal(archive.kept('/long').length, n + 1);
      assert.deepEqual(await until('a notice', () => b.worker.evaluate(async () => Object.keys(await (chrome.notifications as unknown as { getAll(): Promise<object> }).getAll())).then((l) => l.length > 0 && l)), ['answer']);
      await page.close();
      ok('a second click while it works does nothing, and with its window closed the answer comes as a notice');
    });
    await b.part(async () => {
      // The person goes to another tab in the middle.
      const page = await b.open('/long');
      const n = archive.kept().length;
      const w = await b.window(page);
      await w.click('#archive');
      await until('the picture is being made', async () => /^Picture/.test((await b.now())?.text ?? ''));
      const o = await b.open('/other');
      await o.bringToFront();
      const a = await b.answer();
      assert.equal(a.state, 'problem');
      assert.match(a.more, /The page was left/);
      assert.equal(archive.kept().length, n);
      assert.equal(await b.waiting(), 0);
      await o.close();
      assert.equal(await page.evaluate(() => document.querySelectorAll('[style*="opacity"]').length), 0);
      await page.close();
      ok('a page that is left in the middle: nothing is kept, no other tab gets into a picture, and the page is put back');
    });
    await b.part(async () => {
      const page = await b.browser.newPage();
      await page.goto('chrome://version');
      const w = await b.window(page);
      await w.waitForSelector('#archive[disabled]');
      assert.match(await w.$eval('#no', (e) => e.textContent ?? ''), /lets no button work on this page/);
      await page.close();
      ok('a page of the browser itself is refused in plain words');
    });
    await b.part(async () => {
      // No connection.
      const page = await b.open('/private');
      if (page.url().endsWith('/signin')) await Promise.all([page.waitForNavigation(), page.click('#go')]);
      const n = archive.kept('/private').length;
      way.state = 'cut';
      const a = await b.archive(page);
      assert.deepEqual([a.state, a.text], ['waits', 'Not in the archive yet']);
      assert.match(a.more, /can't be reached now\. The page waits on this computer and is sent by itself/);
      await a.window.waitForSelector('#waiting');
      await a.window.screenshot({ path: path.join(shots, 'button-waiting.png') });
      assert.equal(await b.waiting(), 1);
      // As text: the functions of this file are changed on the way to the browser and would not run there.
      const words = ['otter', 'Pat, private', '/private', 'IHDR', first.line.slice(4, 60), readLine(first.line).key];
      const open = await b.worker.evaluate(`(async () => {
        const wait = (r) => new Promise((ok, bad) => { r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
        const db = await wait(indexedDB.open('archive-suite'));
        const latin = new TextDecoder('latin1');
        const read = (v) => v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? latin.decode(v) : v && typeof v === 'object' && !(v instanceof CryptoKey) ? Object.entries(v).map(([k, x]) => k + '=' + read(x)).join(' ') : String(v);
        for (const k of await wait(db.transaction('keys').objectStore('keys').getAll())) if ((k.key ?? k).extractable !== false) throw new Error('A key can be read out.');
        const all = [JSON.stringify(await chrome.storage.local.get(null))];
        for (const name of db.objectStoreNames) all.push(...(await wait(db.transaction(name).objectStore(name).getAll())).map(read));
        db.close();
        const text = all.join('\\n');
        if (!text.includes('[object CryptoKey]') || text.length < 5000) throw new Error('The store was not read.');
        return ${JSON.stringify(words)}.filter((w) => text.includes(w)).join(', ');
      })()`);
      assert.equal(open, '', 'something of the page or the key lies open on the computer');
      assert.equal(await b.worker.evaluate(async () => Boolean(await chrome.alarms.get('send'))), true);
      ok('no connection: the page waits, and its words, its address, its picture and the key don\'t lie open in the store');

      const list = await b.browser.newPage();
      await list.goto(b.own('setup.html'));
      await list.waitForSelector('#waiting');
      assert.match(await list.$eval('#waiting', (e) => e.textContent ?? ''), /Pat, private/);
      way.state = 'open';
      // The browser's clock starts the next try. Here it is told to be due now.
      await b.worker.evaluate(() => chrome.alarms.create('send', { when: Date.now() + 200 }));
      await until('the page that waited is sent', async () => (await b.waiting()) === 0, 90_000);
      assert.equal(archive.kept('/private').length, n + 1);
      await list.close();
      await page.close();
      ok('when the connection is back it is sent by itself, once, and deleted here');
    });
    await b.part(async () => {
      // The key is taken back on the web page.
      const page = await b.open('/short');
      const n = archive.kept('/short').length;
      await archive.owner('DELETE', `/api/devices/${first.device.id}`);
      const a = await b.archive(page);
      assert.equal(a.state, 'waits');
      assert.match(a.more, /doesn't take the key of this browser any more/);
      await a.window.waitForSelector('#waiting');
      assert.match(await a.window.$eval('#waiting', (e) => e.textContent ?? ''), /1 page waits for the archive\.Needs a new line/);
      assert.equal(archive.kept('/short').length, n);
      const set = await b.browser.newPage();
      await set.goto(b.own('setup.html'));
      await set.waitForSelector('#connect .problem');
      await set.screenshot({ path: path.join(shots, 'settings-key-taken.png'), fullPage: true });
      await set.close();
      const line = (await archive.addBrowser()).line;
      await (await b.connect(line)).close();
      await until('the page that waited is sent', async () => (await b.waiting()) === 0);
      assert.equal(archive.kept('/short').length, n + 1);
      await page.close();
      ok('a key that was taken back: nothing gets in, the page waits, and a new line sends it');
    });
    await b.part(async () => {
      // Pictures of more than 8 MB are put away by a worker of the archive.
      const page = await b.open('/large', 'networkidle0');
      whole(await b.archive(page));
      const [{ item, pictures }] = archive.kept('/large');
      const bytes = item.files.reduce((x, f) => x + f.size, 0);
      assert.ok(bytes > 8 * 1024 * 1024, `only ${bytes} bytes`);
      assert.ok(Math.abs(rowsOf(pictures()) - (await page.evaluate(() => document.documentElement.scrollHeight))) <= 2);
      await page.close();
      ok(`pictures of ${Math.round(bytes / 1e6)} MB: the archive takes its time, and the button waits for its "Kept"`);
    });
    await b.part(async () => {
      // A slow line: the browser ends the background part of an extension that waits too long, if nothing is done about it.
      const page = await b.open('/short');
      const n = archive.kept('/short').length;
      way.slow = 45_000;
      const a = await b.archive(page);
      way.slow = 0;
      assert.equal(a.state, 'kept', a.more);
      assert.equal(archive.kept('/short').length, n + 1);
      await page.close();
      ok('an upload that takes 45 seconds is waited for');
    });
    await b.part(async () => {
      const page = await b.open('/endless');
      const a = await b.archive(page, 290_000);
      assert.equal(a.state, 'kept', a.more);
      assert.match(a.more, /The page is very long\. Its first [\d,]+ points are kept\./);
      const { item, pictures } = archive.kept('/endless')[0];
      const rows = rowsOf(pictures());
      assert.ok(rows >= 50_000 && rows < 52_000, `${rows} rows`);
      assert.ok(pictures().length > 1);
      assert.equal(item.extra?.cut, a.more);
      const got = column(pictures(), 700);
      same(got.slice(0, -1), got.slice(0, -1).map((_, i) => [blockColour(i + 1), 3000] as const), 'a page without an end');
      await page.close();
      ok(`a page without an end is kept up to the limit (${rows} rows in ${pictures().length} pictures), and both the button and the archive say so`);
    });
    await b.part(async () => {
      // Another archive. What waits belongs to the first one and goes to the other only if the person says so.
      const page = await b.open('/short');
      way.state = 'cut';
      assert.equal((await b.archive(page)).state, 'waits');
      way.state = 'open';
      const other = await archive.another();
      try {
        const n = archive.kept('/short').length;
        const { line } = await archive.addBrowser();
        const elsewhere = `AS1.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(line.slice(4), 'base64url').toString()), a: other.address })).toString('base64url')}`;
        const set = await b.connect(elsewhere, true, /1 page still waits here for another archive, the one at .* If you press Connect again, it goes to/);
        await until('the page that waited is sent', async () => (await b.waiting()) === 0);
        assert.equal(archive.kept('/short').length, n + 1);
        assert.ok(other.asked.some((x) => x.endsWith('/items')));
        await set.close();
        await (await b.connect((await archive.addBrowser()).line)).close();
      } finally {
        await other.close();
      }
      await page.close();
      ok('a line of another archive: the button asks before a page that waits goes there');
    });
    await b.part(() => weekly(b, archive));
  } finally {
    await b.close();
  }
}

async function weekly(b: Button, archive: TryArchive): Promise<void> {
  const set = await b.browser.newPage();
  await set.goto(b.own('setup.html'));
  await set.waitForSelector('#pages');
  await set.click('#on');
  await press(set, 'Save');
  await set.waitForSelector('#remind .problem');
  await set.type('#pages', `${b.at('/one')}\n${b.at('/two')}`);
  await press(set, 'Save');
  await set.waitForFunction(() => /You are reminded on Mondays at 09:00/.test(document.querySelector('#remind')?.textContent ?? ''));
  assert.ok(await b.worker.evaluate(async () => (await chrome.alarms.get('reminder')) !== undefined));
  // The time came while the browser was closed.
  await b.worker.evaluate(async () => {
    await chrome.storage.local.set({ remindAt: Date.now() - 1000 });
    await chrome.alarms.create('reminder', { when: Date.now() + 200 });
  });
  await until('the reminder', () => b.worker.evaluate(async () => 'reminder' in (await (chrome.notifications as unknown as { getAll(): Promise<object> }).getAll())), 60_000);
  assert.ok(await b.worker.evaluate(async () => Number((await chrome.storage.local.get('remindAt')).remindAt) > Date.now()));
  ok('the weekly reminder comes as a notice, also when its time was missed, and is set for the next week');

  const n = archive.kept().length;
  await press(set, 'Open them now');
  const one = await (await b.browser.waitForTarget((t) => t.url() === b.at('/one'), { timeout: 15_000 })).asPage();
  await sleep(1500);
  assert.equal(archive.kept().length, n, 'something was archived without a click');
  const a = await b.archive(one);
  assert.equal(a.state, 'kept', a.more);
  await until('the second page', async () => one.url() === b.at('/two'));
  await sleep(1500);
  assert.equal(archive.kept().length, n + 1, 'the second page was archived without a click');
  const w = await b.window(one);
  await w.waitForFunction(() => /Page 2 of 2 of your weekly list/.test(document.body.textContent ?? ''));
  assert.equal(await w.$('#answer'), null, 'the answer for the first page stands on the second');
  await w.screenshot({ path: path.join(shots, 'button-list.png') });
  const c = await b.archive(one);
  assert.equal(c.state, 'kept', c.more);
  await until('the end of the list', () => b.worker.evaluate(async () => (await chrome.storage.session.get('round')).round === undefined));
  assert.equal(archive.kept('/two').length, 1);
  assert.equal(one.url(), b.at('/two'));
  ok('the pages of the list open one after the other, and each is kept only after its click');
  assert.deepEqual([await b.waiting(), await b.count('sealed'), await b.count('keys')], [0, 0, 2]);
  ok('of the pages that were sent nothing is left on this computer, not even locked');

  await set.bringToFront();
  await set.reload();
  await set.waitForSelector('#connect');
  // A page comes to wait after the settings were opened. It is named all the same before it is deleted.
  archive.way.state = 'cut';
  assert.equal((await b.archive(one)).state, 'waits');
  await set.bringToFront();
  await press(set, 'Disconnect');
  await set.waitForFunction(() => /^This deletes here: 1 page that the archive doesn't have yet, and your weekly list of 2 pages\./.test(document.querySelector('#connect .answer')?.textContent ?? ''));
  assert.deepEqual([await b.waiting(), await b.count('sealed')], [1, 2]);
  await press(set, 'Disconnect');
  await set.waitForFunction(() => /^Disconnected/.test(document.querySelector('#connect .answer')?.textContent ?? ''));
  archive.way.state = 'open';
  assert.deepEqual([await b.waiting(), await b.count('sealed'), await b.count('keys')], [0, 0, 0]);
  assert.deepEqual(await b.worker.evaluate(async () => [await chrome.storage.local.get(['reminder', 'remindAt', 'refused', 'reported', 'atWork']), await chrome.storage.session.get(['now', 'last', 'round']), await chrome.alarms.get('reminder')]), [{}, {}, null]);
  const w2 = await b.window(one);
  assert.equal(await w2.$('#archive'), null);
  ok('Disconnect says what it deletes, and then forgets the key, the page that waited, the list and the reminder');
}

/** Things that move by themselves, and rows that are used again, while the page itself stays as high as it is. */
async function floats(site: Site, archive: TryArchive): Promise<void> {
  const b = await Button.start(site, archive.way, 'floats');
  try {
    await (await b.connect((await archive.addBrowser()).line)).close();
    for (const [address, parts, high, what] of [
      ['/floats', 14, 300, 'letters that jump up and down at each scrolling'],
      ['/floats?always', 14, 300, 'letters that float up and down without a rest'],
      ['/again', 20, 400, 'a list that uses its rows again'],
    ] as const) {
      await b.part(async () => {
        const page = await b.open(address);
        const a = await b.archive(page);
        const pictures = archive.kept(address)[0].pictures();
        same(column(pictures, 5), [...Array.from({ length: parts }, (_, i) => [blockColour(i + 1), high] as const), [END, 20]], what);
        assert.ok(Math.abs(rowsOf(pictures) - (parts * high + 20)) <= 2, `${what}: ${rowsOf(pictures)} rows`);
        whole(a);
        assert.equal(archive.kept(address)[0].item.extra?.cut, undefined);
        await page.close();
        ok(`${what}: every row once, and no warning`);
      });
    }
  } finally {
    await b.close();
  }
}

/** The end of the story alone. */
async function weeklyAlone(site: Site, archive: TryArchive): Promise<void> {
  const b = await Button.start(site, archive.way, 'weekly');
  try {
    await (await b.connect((await archive.addBrowser()).line)).close();
    await b.part(() => weekly(b, archive));
  } finally {
    await b.close();
  }
}

async function dense(site: Site, archive: TryArchive): Promise<void> {
  const b = await Button.start(site, archive.way, 'dense', { args: ['--force-device-scale-factor=2'] });
  try {
    await (await b.connect((await archive.addBrowser()).line)).close();
    await b.part(() => longPage(b, archive, 'a long page on a screen of high density'));
  } finally {
    await b.close();
  }
}

/** The packed files as they are, and a person who says no when the browser asks for the right to the archive's address. */
async function asPacked(site: Site, archive: TryArchive): Promise<void> {
  const b = await Button.start(site, archive.way, 'packed', { asItIs: true });
  try {
    await b.part(async () => {
      assert.equal(b.id, 'gocphkoagbemcppiccmofbeipiolemcf', 'the button has another number, so its settings would be lost with a new folder');
      await (await b.connect((await archive.addBrowser()).line, false)).close();
      const n = archive.kept('/short').length;
      const page = await b.open('/short');
      whole(await b.archive(page));
      assert.equal(archive.kept('/short').length, n + 1);
      ok('the packed files as they are, without the right to the archive\'s address: it connects and keeps a page all the same');
    });
  } finally {
    await b.close();
  }
}

mkdirSync(shots, { recursive: true });
let site: Site | undefined;
let archive: TryArchive | undefined;
try {
  site = await startSite();
  archive = await TryArchive.start();
  // One part alone: story, floats, dense or packed. "weekly" is the end of the story, and is done alone only if it is asked for.
  const only = process.argv[2];
  if (!only || only === 'story') await story(site, archive);
  if (only === 'weekly') await weeklyAlone(site, archive);
  if (!only || only === 'floats') await floats(site, archive);
  if (!only || only === 'dense') await dense(site, archive);
  if (!only || only === 'packed') await asPacked(site, archive);
  assert.ok(archive.way.asked.every((x) => /^(GET|POST|PUT|PATCH|DELETE|OPTIONS) \/(device|files|api)\b/.test(x)));
  console.log(`\n${checks} checks passed, ${failed} failed.`);
  if (failed) process.exitCode = 1;
} finally {
  await archive?.stop();
  await site?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
