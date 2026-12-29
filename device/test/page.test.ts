/** The helper's own page, asked the way a browser asks it and the way a stranger would. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backups, run } from '../src/helper.js';
import { PAGE, SCRIPT, STYLE } from '../src/page-content.js';
import { removeDoor, startPage, writeDoor, type Page, type PageState } from '../src/page.js';
import { VERSION } from '../src/places.js';
import { makeBackup } from './make-backup.js';
import { story, type Story } from './story.js';
import { tryArchive, type TryArchive } from './try-archive.js';
import { tryHelper, type TryHelper } from './try-helper.js';

const root = mkdtempSync(path.join(tmpdir(), 'archive-helper-page-'));
let a: TryArchive;
let h: TryHelper;
let s: Story;
let page: Page;
/** The key of this session, as the first page brings it. */
let session = '';
const sessionIn = (html: string): string => /<meta name="helper" content="([A-Za-z0-9_-]{32})">/.exec(html)?.[1] ?? '';
let line = '';
let key = '';
let computer = '';

interface Answer {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
  readonly json: any;
}
/** A request with every header as given: also a Host that a browser would never let a page choose. */
function ask(method: string, p: string, o: { body?: unknown; headers?: Record<string, string>; raw?: string; port?: number } = {}): Promise<Answer> {
  return new Promise((done, failed) => {
    const body = o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
    const q = request({ host: '127.0.0.1', port: o.port ?? page.port, path: p, method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }), ...o.headers } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (d: Buffer) => parts.push(d));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        done({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    q.on('error', failed);
    q.end(body);
  });
}
const mine = (more: Record<string, string> = {}) => ({ 'x-helper': session, ...more });
const state = async (): Promise<PageState> => (await ask('GET', '/api/state', { headers: mine() })).json as PageState;

beforeAll(async () => {
  a = await tryArchive();
  const made = await a.addComputer();
  line = made.line;
  computer = made.id;
  key = (JSON.parse(Buffer.from(line.slice(4), 'base64url').toString('utf8')) as { k: string }).k;
  mkdirSync(path.join(root, 'phone'), { recursive: true });
  s = story(path.join(root, 'phone', 'sms.db'), { where: 'iphone' });
  makeBackup({ root: path.join(root, 'Backup'), udid: '00008160-003C4D5E6F7A8B05', name: 'Maya\u2019s <b>iPhone</b>', messages: s.db.file, files: s.files, password: 'page password 9', date: new Date(Date.now() - 3_600_000) });
  h = tryHelper({ platform: 'win32', data: path.join(root, 'data') });
  h.state.set('folders', [path.join(root, 'Backup')]);
  page = await startPage(h);
});
afterAll(async () => {
  page.close();
  await page.closed;
  s.db.close();
  h.close();
  await a.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('who may open the page', () => {
  it('listens on this computer only, on a port of its own', () => {
    expect(page.address).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/open\/[A-Za-z0-9_-]{32}$/);
    expect(page.port).toBeGreaterThan(1023);
  });

  it('shows nothing without the key of this start', async () => {
    // The frame, its look and its script are the same for everybody and say nothing about this computer.
    for (const [p, text] of [['/', PAGE], ['/app.js', SCRIPT], ['/app.css', STYLE]]) expect(await ask('GET', p), p).toMatchObject({ status: 200, text });
    for (const headers of [{}, { 'x-helper': '1' }, { 'x-helper': 'guessed' }, { cookie: `helper${page.port}=guessed` }] as Array<Record<string, string>>) {
      expect((await ask('GET', '/api/state', { headers })).status).toBe(403);
      expect((await ask('POST', '/api/look', { body: {}, headers })).status).toBe(403);
    }
    expect((await ask('GET', '/api/state')).json).toEqual({ error: 'Open Archive Suite Helper again: this page belongs to an earlier start.' });
    expect((await ask('GET', '/open/not-the-key')).status).toBe(403);
    expect(h.started).toEqual([]);
  });

  it('answers to no other name than its own, so that a page elsewhere can\'t borrow it', async () => {
    const link = new URL(page.address).pathname;
    expect((await ask('GET', link, { headers: { host: 'helper.example.com' } })).status).toBe(403);
    expect((await ask('GET', link, { headers: { host: `localhost:${page.port}` } })).status).toBe(403);
    expect((await ask('GET', link, { headers: { host: '127.0.0.1' } })).status).toBe(403);
  });

  it('lets the browser in with the key once, and nobody with the same link afterwards', async () => {
    const link = new URL(page.address).pathname;
    let cameIn = false;
    void page.opened.then(() => (cameIn = true));
    const first = await ask('GET', link);
    expect(first.status).toBe(200);
    session = sessionIn(first.text);
    expect(session).toHaveLength(32);
    // It is the page itself, with the key of this session in it, and nothing else is new.
    expect(first.text.replace(`<meta name="helper" content="${session}">\n`, '')).toBe(PAGE);
    expect(first.text).not.toContain(link.split('/').pop());
    // Browsers send a cookie to every port of this computer, so also to a page of another program. There is none.
    expect(first.headers['set-cookie']).toBeUndefined();
    await new Promise((r) => setTimeout(r, 10));
    expect(cameIn).toBe(true);
    expect((await ask('GET', link)).status).toBe(403);
    expect((await ask('GET', '/api/state', { headers: mine() })).status).toBe(200);
    // The page as it is loaded again brings no key: the tab has it.
    expect((await ask('GET', '/')).text).toBe(PAGE);
  });

  it('takes the key of the session only from the page itself, not from a cookie, which other pages of this computer would get too', async () => {
    for (const name of ['helper', `helper${page.port}`]) {
      const headers = { cookie: `${name}=${session}` };
      expect((await ask('GET', '/api/state', { headers })).status).toBe(403);
      expect((await ask('POST', '/api/look', { body: {}, headers })).status).toBe(403);
      expect((await ask('POST', '/api/look', { body: {}, headers: { ...headers, 'x-helper': '1' } })).status).toBe(403);
    }
    expect(h.started).toEqual([]);
    for (const p of ['/', '/app.js', '/app.css', '/api/state']) expect((await ask('GET', p, { headers: mine() })).headers['set-cookie'], p).toBeUndefined();
    // The script keeps it for its own tab, takes it out of the page and out of the address, and names it with every request.
    expect(SCRIPT).toContain("sessionStorage.setItem('helper', given.content); given.remove(); history.replaceState(null, '', '/');");
    expect(SCRIPT.match(/fetch\(/g)).toHaveLength(3);
    expect(SCRIPT.match(/'x-helper': KEY/g)).toHaveLength(3);
    expect(SCRIPT).not.toContain('document.cookie');
  });

  it('hands the browser a private file that leads to the page, not the address with the key', () => {
    const door = path.join(root, 'door', 'open.html');
    const address = 'http://127.0.0.1:49152/open/AbCdEfGhIjKlMnOpQrStUvWxYz012345';
    writeDoor(door, address);
    expect(readFileSync(door, 'utf8')).toContain(`<meta http-equiv="refresh" content="0;url=${address}">`);
    if (process.platform !== 'win32') expect(statSync(door).mode & 0o777).toBe(0o600);
    // A later start of the page has written its own address: the earlier one leaves that file alone.
    removeDoor(door, 'http://127.0.0.1:49152/open/another-start-of-the-page-0000000');
    expect(existsSync(door)).toBe(true);
    removeDoor(door, address);
    expect(existsSync(door)).toBe(false);
    removeDoor(door, address);
  });

  it('sends every answer with the headers that keep other pages and scripts out', async () => {
    for (const p of ['/', '/app.js', '/app.css', '/api/state', '/nothing-here']) {
      const r = await ask('GET', p, { headers: mine() });
      expect(r.headers['content-security-policy'], p).toBe("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['referrer-policy']).toBe('no-referrer');
    }
    expect((await ask('GET', '/app.js')).text).toBe(SCRIPT);
    expect((await ask('GET', '/app.css')).text).toBe(STYLE);
    expect((await ask('GET', '/nothing-here', { headers: mine() })).status).toBe(404);
    // The page needs nothing from anywhere else and runs no script of its own inside the HTML.
    expect(PAGE).not.toMatch(/https?:\/\/|<script>|\son[a-z]+=|style=/);
    expect(SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|https?:\/\//);
    expect(() => new Function(SCRIPT)).not.toThrow();
  });

  it('does nothing for a request that another page could have sent', async () => {
    expect((await ask('POST', '/api/look', { body: {}, headers: mine({ origin: 'https://elsewhere.example.com' }) })).status).toBe(403);
    expect((await ask('POST', '/api/look', { body: {}, headers: mine({ origin: `http://localhost:${page.port}` }) })).status).toBe(403);
    expect(h.started).toEqual([]);
    expect((await ask('POST', '/api/look', { body: {}, headers: mine({ origin: `http://127.0.0.1:${page.port}` }) })).status).toBe(200);
    expect(h.started).toEqual(['run']);
    expect((await ask('POST', '/api/nothing', { body: {}, headers: mine() })).status).toBe(404);
    expect((await ask('POST', '/api/constructor', { body: {}, headers: mine() })).status).toBe(404);
    expect((await ask('DELETE', '/api/look', { headers: mine() })).status).toBe(404);
    expect((await ask('POST', '/api/connect', { raw: '{not json', headers: mine() })).status).toBe(400);
    expect((await ask('POST', '/api/connect', { raw: JSON.stringify({ line: 'x'.repeat(70_000) }), headers: mine() })).status).toBe(413);
  });
});

describe('what the page shows and does', () => {
  it('shows a computer that is not set up yet, with the backups it found', async () => {
    const st = await state();
    expect(st).toMatchObject({ version: VERSION, system: 'windows', connection: null, key: 'none', background: false, jobFailed: false, running: false, status: null, kept: 0, folders: [path.join(root, 'Backup')], ownFolder: true, access: 'unknown' });
    expect(st.backups).toMatchObject([{ name: 'Maya\u2019s <b>iPhone</b>', encrypted: true, finished: true, tooOld: false, chosen: true, password: 'missing', system: '18.2' }]);
    expect(st.backups[0].id).toMatch(/^b[a-z]{12}$/);
  });

  it('says where a pasted line leads, and sends nothing there before the person has said that it is their archive', async () => {
    const wrong = await ask('POST', '/api/check', { body: { line: 'AS1.nonsense' }, headers: mine() });
    expect(wrong.status).toBe(400);
    expect(wrong.json).toEqual({ error: 'The line is cut off. Copy the whole line once more.' });

    h.started.length = 0;
    h.calls.length = 0;
    const where = await ask('POST', '/api/check', { body: { line }, headers: mine() });
    expect(where.json).toEqual({ ok: true, address: a.address, same: false });
    // A line alone connects nothing, and neither does a line with another address than the one that was shown.
    for (const body of [{ line }, { line, address: 'https://archive.example.com' }, { line, address: true }]) {
      const early = await ask('POST', '/api/connect', { body, headers: mine() });
      expect(early.status).toBe(400);
      expect(early.json).toEqual({ error: 'Read the address of the archive first, and say that it is yours.' });
    }
    expect(h.calls).toEqual([]);
    expect(h.secrets.all.size).toBe(0);
    expect(h.job.there).toBe(false);
    expect(h.started).toEqual([]);
    expect(await state()).toMatchObject({ connection: null, key: 'none' });
  });

  it('says so when the system doesn\'t take the background job, and sets it up when asked again', async () => {
    h.job.refuses = true;
    const r = await ask('POST', '/api/connect', { body: { line, address: a.address }, headers: mine() });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, address: a.address, job: false });
    expect(await state()).toMatchObject({ connection: { address: a.address }, key: 'ok', background: false, jobFailed: true });
    const again = await ask('POST', '/api/job', { body: {}, headers: mine() });
    expect(again.status).toBe(400);
    expect(again.json.error).toMatch(/^Windows didn't take the scheduled task\. Press Start it again\./);
    expect(await state()).toMatchObject({ background: false, jobFailed: true });

    h.job.refuses = false;
    h.started.length = 0;
    expect((await ask('POST', '/api/job', { body: {}, headers: mine() })).json).toEqual({ ok: true });
    expect(await state()).toMatchObject({ background: true, jobFailed: false });
    expect(h.started).toEqual(['run']);
    await ask('POST', '/api/disconnect', { body: {}, headers: mine() });
    h.job.there = false;
    h.job.installs = 0;
  });

  it('connects with the line once the address was read, sets up the background job and starts a first look', async () => {
    h.started.length = 0;
    const r = await ask('POST', '/api/connect', { body: { line, address: a.address }, headers: mine() });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, address: a.address, job: true });
    expect(h.job).toMatchObject({ there: true, installs: 1 });
    expect(h.started).toEqual(['run']);
    expect(await state()).toMatchObject({ connection: { address: a.address }, key: 'ok', background: true, jobFailed: false });
    // The same line once more, for the archive this computer sends to already: there is nothing new to ask.
    expect((await ask('POST', '/api/check', { body: { line }, headers: mine() })).json).toEqual({ ok: true, address: a.address, same: true });
  });

  it('takes the backup password only when it fits, and never gives it or the key back', async () => {
    const id = backups(h)[0].id;
    const wrong = await ask('POST', '/api/password', { body: { id, password: '0000' }, headers: mine() });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error).toMatch(/doesn't open the backup of "Maya\u2019s <b>iPhone<\/b>"/);
    expect((await state()).backups[0].password).toBe('missing');
    expect((await ask('POST', '/api/password', { body: { id: 'bxxxxxxxxxxxx', password: 'x' }, headers: mine() })).status).toBe(400);

    h.started.length = 0;
    expect((await ask('POST', '/api/password', { body: { id, password: 'page password 9' }, headers: mine() })).json).toEqual({ ok: true });
    expect(h.secrets.all.get(`password-${id}`)).toBe('page password 9');
    expect(h.started).toEqual(['run']);
    const st = await ask('GET', '/api/state', { headers: mine() });
    expect((st.json as PageState).backups[0].password).toBe('kept');
    expect(st.text).not.toContain('page password 9');
    expect(st.text).not.toContain(key);
  });

  it('lets the person choose the iPhones and another folder', async () => {
    const id = backups(h)[0].id;
    expect((await ask('POST', '/api/choose', { body: { ids: [] }, headers: mine() })).status).toBe(200);
    expect((await state()).backups[0].chosen).toBe(false);
    expect((await ask('POST', '/api/choose', { body: { ids: [id, '../../etc', 42] }, headers: mine() })).status).toBe(200);
    expect(h.state.get('chosen')).toEqual([id]);

    const none = await ask('POST', '/api/folder', { body: { folder: path.join(root, 'no such folder') }, headers: mine() });
    expect(none.status).toBe(400);
    expect(none.json).toEqual({ error: 'There is no such folder on this computer.' });
    expect((await ask('POST', '/api/folder', { body: { folder: '' }, headers: mine() })).status).toBe(200);
    expect(await state()).toMatchObject({ ownFolder: false, folders: [], backups: [] });
    expect((await ask('POST', '/api/folder', { body: { folder: path.join(root, 'Backup') }, headers: mine() })).status).toBe(200);
    expect((await state()).backups).toHaveLength(1);
  });

  it('shows what the last run found', async () => {
    const st = (await run(h))!;
    expect(st.ended).toBe('done');
    const shown = await state();
    expect(shown.status).toEqual(st);
    expect(shown.kept).toBe(st.stored);
    expect(shown.kept).toBeGreaterThan(20);
  });

  it('shows that the key can\'t be read any more, and takes a new line for it', async () => {
    h.locked = true;
    const st = (await run(h))!;
    expect(st.ended).toBe('no-key');
    const shown = await state();
    expect(shown).toMatchObject({ connection: null, key: 'unreadable' });
    expect(shown.status!.toDo).toHaveLength(1);
    expect(shown.status!.toDo[0]).toMatch(/^The key of this computer can't be read: Windows doesn't give it\. Nothing is sent now\. On the web page of your archive open Devices, choose "Make a new key" in the menu beside this computer,/);
    // A backup password can't be kept in a store that doesn't open: it would begin a new one without the key.
    const id = backups(h)[0].id;
    const early = await ask('POST', '/api/password', { body: { id, password: 'page password 9' }, headers: mine() });
    expect(early.status).toBe(400);
    expect(early.json.error).toMatch(/^The protected store of this computer can't be opened now, so the password was not kept\./);

    const next = await a.owner<{ line: string }>('POST', `/api/devices/${computer}/new-key`);
    expect((await ask('POST', '/api/connect', { body: { line: next.body.line, address: a.address }, headers: mine() })).status).toBe(200);
    const after = await state();
    expect(after).toMatchObject({ connection: { address: a.address }, key: 'ok' });
    // The new store has no backup password yet, and the page says so.
    expect(after.backups[0].password).toBe('missing');
    expect((await ask('POST', '/api/password', { body: { id, password: 'page password 9' }, headers: mine() })).json).toEqual({ ok: true });
    // Nothing is left that needs the person.
    expect(await run(h)).toMatchObject({ ended: 'done', toDo: [] });
  });

  it('says that the notes of the helper were lost, until a line is pasted again', async () => {
    // As the notes are when damaged ones were moved aside: new, and with a word on what happened.
    h.state.set('lostNotes', true);
    expect(await state()).toMatchObject({ lostNotes: true });
    expect(SCRIPT).toContain('The helper\\\'s notes on this computer were lost. It has to be connected again. ');
    expect(SCRIPT).toContain('Nothing is sent now: this computer has to be connected again. See step 1.');
    const next = await a.owner<{ line: string }>('POST', `/api/devices/${computer}/new-key`);
    expect((await ask('POST', '/api/connect', { body: { line: next.body.line, address: a.address }, headers: mine() })).status).toBe(200);
    expect(await state()).toMatchObject({ connection: { address: a.address }, key: 'ok', lostNotes: false });
  });

  it('says it also when it is opened over notes that are gone, while the key is still there', async () => {
    const bare = tryHelper({ platform: 'win32', data: path.join(root, 'bare') });
    bare.secrets.all.set('key', key);
    const other = await startPage(bare);
    try {
      expect(bare.state.get('lostNotes')).toBe(true);
    } finally {
      other.close();
      await other.closed;
      bare.close();
    }
  });

  it('disconnects when asked, and forgets the secrets', async () => {
    expect((await ask('POST', '/api/disconnect', { body: {}, headers: mine() })).status).toBe(200);
    expect(h.secrets.all.size).toBe(0);
    expect(await state()).toMatchObject({ connection: null });
    expect((await state()).backups[0].password).toBe('missing');
  });
});

describe('the words for the web page of the archive', () => {
  it('are the ones that stand there: Devices, Add a computer, Make a new key, and the question whom to leave out', () => {
    const read = (file: string): string => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    const devices = read('web/src/pages/Devices.tsx');
    expect(devices).toContain('title="Devices"');
    expect(devices).toContain("label: 'Make a new key'");
    expect(devices).toContain('title="Is there anybody to leave out?"');
    expect(read('web/src/lib/devices.ts')).toContain("add: 'Add a computer'");

    expect(SCRIPT).toContain('Open Devices and press Add a computer.');
    expect(SCRIPT).toContain('The web page asks whether there is anybody to leave out');
    expect(SCRIPT).toContain('open Devices, and in the menu beside this computer choose "Make a new key"');
    expect(read('IPHONE-GUIDE.md')).toContain('open **Devices** and choose **Add a computer**. It asks whom to leave out');
  });
});

describe('how the page ends', () => {
  it('closes by itself when nobody uses it, and the helper listens nowhere any more', async () => {
    const short = await startPage(h, { idleMinutes: 0.005 });
    await short.closed;
    await expect(ask('GET', '/', { port: short.port })).rejects.toThrow();
  });

  it('closes soon after the browser window was closed', async () => {
    const one = await startPage(h, { idleMinutes: 5 });
    const first = await ask('GET', new URL(one.address).pathname, { port: one.port });
    // A page without the key can't end it.
    expect((await ask('POST', '/api/bye', { body: {}, headers: mine(), port: one.port })).status).toBe(403);
    expect((await ask('POST', '/api/bye', { body: {}, headers: { 'x-helper': sessionIn(first.text) }, port: one.port })).status).toBe(200);
    const started = Date.now();
    await one.closed;
    expect(Date.now() - started).toBeLessThan(12_000);
  }, 20_000);
});
