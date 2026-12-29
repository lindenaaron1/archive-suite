/**
 * The helper's page in a real browser: every step a person takes on it, on Windows and on a Mac, against the
 * repository's own local mode. The background job is the tests' stand-in, so nothing is installed on this computer.
 *
 * The browser is the one Playwright brings ("npx playwright install chromium"). Where that isn't installed, the
 * browser of the system is used: Microsoft Edge on Windows, Google Chrome elsewhere. HELPER_BROWSER names another one
 * ("msedge", "chrome"). Pictures of the page are written to device/.cache/pages.
 *
 * At the end the same browser prints the guide (IPHONE-GUIDE.md) the way GitHub shows a document, and the guide has to
 * fit one sheet of paper.
 *
 *   tsx device/test/page-browser.ts
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, type Browser, type Page as Tab } from '@playwright/test';
import { connect, run } from '../src/helper.js';
import { Messages } from '../src/messages.js';
import { removeDoor, startPage, writeDoor } from '../src/page.js';
import { makeBackup } from './make-backup.js';
import { MadeUpMessages } from './make-db.js';
import { madeUpBytes, MAYA, NOAH, OWN, story } from './story.js';
import { tryArchive } from './try-archive.js';
import { tryHelper } from './try-helper.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pictures = path.join(here, '..', '.cache', 'pages');
const root = mkdtempSync(path.join(tmpdir(), 'archive-helper-browser-'));
// What the browser writes while it runs goes into this test's own folder too, which is deleted at the end.
process.env.TEMP = process.env.TMP = process.env.TMPDIR = root;
const PASSWORD = 'four words and 1 number';

let checks = 0;
const ok = (what: string): void => {
  checks++;
  console.log(`ok   ${what}`);
};

async function open(): Promise<Browser> {
  const named = process.env.HELPER_BROWSER;
  if (named) return chromium.launch({ channel: named });
  try {
    return await chromium.launch();
  } catch {
    return chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  }
}

/** The one address outside the helper's page that a tab may open: the file that leads there. */
let door = '';
/** True while the test has ended the helper on purpose, to see what the page then says. */
let ended = false;

/** A tab that notes what goes wrong inside the page. */
async function tabOf(browser: Browser, wrong: string[]): Promise<Tab> {
  const context = await browser.newContext({ viewport: { width: 900, height: 1000 } });
  const tab = await context.newPage();
  tab.on('pageerror', (err) => wrong.push(`script: ${err.message}`));
  tab.on('console', (m) => {
    if (m.type() === 'error' && /content security policy|refused to/i.test(m.text())) wrong.push(`blocked: ${m.text()}`);
  });
  tab.on('requestfailed', (r) => {
    if (!ended) wrong.push(`request failed: ${r.method()} ${new URL(r.url()).pathname}`);
  });
  tab.on('request', (r) => {
    if (r.url() !== door && new URL(r.url()).hostname !== '127.0.0.1') wrong.push(`the page asked another computer: ${r.url().slice(0, 60)}`);
  });
  return tab;
}

const section = (tab: Tab, title: RegExp) => tab.locator('section').filter({ has: tab.getByRole('heading', { name: title }) });
const fact = async (tab: Tab, name: string): Promise<string> => (await tab.locator('dt', { hasText: name }).locator('xpath=following-sibling::dd[1]').textContent()) ?? '';

async function main(browser: Browser): Promise<void> {
  mkdirSync(pictures, { recursive: true });
  const archive = await tryArchive();
  const wrong: string[] = [];
  try {
    // ---- Windows ----
    const folder = path.join(root, 'Backup');
    mkdirSync(path.join(root, 'phone'), { recursive: true });
    mkdirSync(folder, { recursive: true });
    const s = story(path.join(root, 'phone', 'sms.db'), { where: 'iphone' });
    s.db.arrived(s.late.attachment, `~/${s.late.path}`);
    const rows = new Messages(s.db.db).count();
    s.db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    makeBackup({ root: folder, udid: '00008140-001A2B3C4D5E6F03', name: 'Maya\u2019s iPhone', messages: s.db.file, files: [...s.files, s.late], password: PASSWORD, date: new Date() });
    s.db.close();

    const h = tryHelper({ platform: 'win32', data: path.join(root, 'data') });
    h.state.set('folders', [folder]);
    const computer = await archive.addComputer('The family computer');
    const page = await startPage(h);
    const tab = await tabOf(browser, wrong);
    try {
      // The way a person comes in: the system opens a file of the helper in the browser, and the file leads on.
      writeDoor(h.places.door, page.address);
      door = pathToFileURL(h.places.door).href;
      await tab.goto(door, { waitUntil: 'commit' });
      await tab.waitForURL(`http://127.0.0.1:${page.port}/`);
      await page.opened;
      removeDoor(h.places.door, page.address);
      assert.ok(!existsSync(h.places.door), 'The file that leads to the page is still there.');
      assert.equal(new URL(tab.url()).pathname, '/', 'The one-time key stays in the address bar.');
      await section(tab, /1\. Connect this computer/).locator('h2 .mark').getByText('To do', { exact: true }).waitFor();
      assert.equal(await tab.title(), 'Archive Suite Helper');
      await section(tab, /^Now/).locator('h2 .mark').getByText('Not set up', { exact: true }).waitFor();
      await section(tab, /2\. Back up the iPhone/).locator('h2 .mark').getByText('Backup found', { exact: true }).waitFor();
      await tab.screenshot({ path: path.join(pictures, 'windows-1-new.png'), fullPage: true });
      ok('Windows: the browser comes in through the helper\'s own file, the page opens with the steps, and the one-time key is gone from the address');

      // The key of the session stays in this tab: no cookie holds it, and no other page of this computer gets it.
      assert.deepEqual(await tab.context().cookies(), [], 'The page left a cookie.');
      assert.equal(await tab.locator('meta[name=helper]').count(), 0, 'The key of the session is still in the page.');
      const heard: Array<string | undefined> = [];
      const stranger = createServer((q, r) => {
        heard.push(q.headers.cookie);
        r.end('<!doctype html><title>Another page of this computer</title>');
      });
      await new Promise<void>((done) => stranger.listen(0, '127.0.0.1', done));
      try {
        const beside = await tab.context().newPage();
        await beside.goto(`http://127.0.0.1:${(stranger.address() as AddressInfo).port}/`);
        assert.equal(await beside.evaluate<number>('sessionStorage.length + document.cookie.length'), 0);
        // A second tab on the helper's own address has no key either.
        const back = await beside.goto(`http://127.0.0.1:${page.port}/`);
        assert.equal(back?.status(), 200);
        await beside.getByText('The helper did not answer. Open Archive Suite Helper again.').waitFor();
        await beside.close();
      } finally {
        stranger.closeAllConnections();
        await new Promise((done) => stranger.close(done));
      }
      assert.ok(heard.length > 0 && heard.every((c) => c === undefined), 'Another page of this computer was sent a cookie.');
      await tab.reload();
      await section(tab, /^Now/).locator('h2 .mark').getByText('Not set up', { exact: true }).waitFor();
      ok('Windows: the key of the session is in this tab only, the page works after it was loaded again, and another page of this computer gets nothing');

      const line = tab.getByLabel('The line from the web page of your archive');
      await line.fill('AS1.this-is-not-a-line');
      await tab.getByRole('button', { name: 'Connect', exact: true }).click();
      const said = await section(tab, /1\. Connect/).getByRole('alert').textContent();
      assert.ok(said && said.length > 20 && !/error|exception|undefined/i.test(said), `A wrong line is answered with: ${said}`);
      ok(`Windows: a wrong line is answered in plain words: "${said}"`);

      // The right line: the page says where it leads and waits for a yes. Until then nothing is kept or sent.
      h.calls.length = 0;
      await tab.getByLabel('The line from the web page of your archive').fill(computer.line);
      await tab.getByRole('button', { name: 'Connect', exact: true }).click();
      const asked = tab.getByRole('group', { name: 'Where your messages go' });
      await asked.waitFor();
      assert.ok(((await asked.textContent()) ?? '').includes(`This line leads to the archive at ${archive.address}.`), 'The page does not show the address in the line.');
      await tab.screenshot({ path: path.join(pictures, 'windows-1b-address.png'), fullPage: true });
      assert.deepEqual({ calls: h.calls, secrets: h.secrets.all.size, job: h.job.there, started: h.started }, { calls: [], secrets: 0, job: false, started: [] }, 'Something was done before the person said yes.');
      await tab.getByRole('button', { name: 'No, that is not my archive' }).click();
      await section(tab, /1\. Connect this computer/).locator('h2 .mark').getByText('To do', { exact: true }).waitFor();
      assert.equal(await tab.getByLabel('The line from the web page of your archive').inputValue(), '', 'The line stays in the page after a no.');
      assert.deepEqual({ calls: h.calls, secrets: h.secrets.all.size, job: h.job.there }, { calls: [], secrets: 0, job: false });
      ok('Windows: the page shows the address in the line and asks; after "No" nothing is kept and nothing was sent');

      await tab.getByLabel('The line from the web page of your archive').fill(computer.line);
      await tab.getByRole('button', { name: 'Connect', exact: true }).click();
      await tab.getByRole('button', { name: 'Yes, send my messages there' }).click();
      await section(tab, /1\. Connect/).locator('h2 .mark').getByText('Done', { exact: true }).waitFor();
      assert.match((await section(tab, /1\. Connect/).textContent()) ?? '', new RegExp(`Connected with ${archive.address.replaceAll('.', '\\.')}`));
      assert.ok(!(await tab.content()).includes(computer.line), 'The pasted line is still in the page.');
      assert.deepEqual(h.started, ['run'], 'Connecting did not start a look.');
      assert.equal(h.job.there, true);
      ok('Windows: after "Yes" the line connects, starts the background job and a first look');

      await run(h);
      await section(tab, /^Now/).locator('h2 .mark').getByText('Needs you', { exact: true }).waitFor({ timeout: 15_000 });
      await section(tab, /3\. The backup password/).locator('h2 .mark').getByText('To do', { exact: true }).waitFor();
      await tab.screenshot({ path: path.join(pictures, 'windows-2-password.png'), fullPage: true });
      await tab.getByLabel(/Backup password for Maya/).fill('not the password');
      await tab.getByRole('button', { name: 'Keep', exact: true }).click();
      const refused = await section(tab, /3\. The backup password/).getByRole('alert').textContent();
      assert.match(refused ?? '', /This password doesn't open the backup of "Maya\u2019s iPhone"/);
      await tab.getByLabel(/Backup password for Maya/).fill(PASSWORD);
      await tab.getByRole('button', { name: 'Keep', exact: true }).click();
      await section(tab, /3\. The backup password/).locator('h2 .mark').getByText('Done', { exact: true }).waitFor();
      assert.equal(await tab.getByLabel(/Backup password for Maya/).inputValue(), '', 'The typed password stays in the page.');
      assert.deepEqual(h.started, ['run', 'run']);
      ok('Windows: a wrong backup password is refused in plain words, the right one is kept and forgotten by the page');

      await run(h);
      await section(tab, /^Now/).locator('h2 .mark').getByText('Works', { exact: true }).waitFor({ timeout: 15_000 });
      assert.equal(await fact(tab, 'Messages kept in all'), String(rows));
      assert.match(await fact(tab, 'Runs in the background'), /yes, every 30 minutes/);
      const text = await tab.locator('body').innerText();
      for (const word of ['Are we still on for Saturday?', 'Meet at ten', MAYA, NOAH, MAYA.slice(2)]) assert.ok(!text.includes(word), `The page shows "${word}".`);
      await tab.screenshot({ path: path.join(pictures, 'windows-3-works.png'), fullPage: true });
      ok(`Windows: after a run the page says "Works" and ${rows} messages kept, and shows no message and no number`);

      await tab.getByRole('button', { name: 'Look now' }).click();
      await tab.getByRole('button', { name: 'Look now' }).waitFor();
      assert.deepEqual(h.started, ['run', 'run', 'run']);
      await tab.locator('summary', { hasText: 'My backups are in another folder' }).click();
      await tab.getByLabel('Folder with the backups').fill(path.join(root, 'no-such-folder'));
      await tab.getByRole('button', { name: 'Use this folder' }).click();
      assert.equal(await tab.locator('details').getByRole('alert').textContent(), 'There is no such folder on this computer.');
      ok('Windows: "Look now" starts a look, and a folder that doesn\'t exist is refused');

      // The only iPhone unticked: the page says that nothing is kept now, in the step and under "Now".
      await tab.getByRole('checkbox', { name: /Maya\u2019s iPhone/ }).uncheck();
      await section(tab, /2\. Back up the iPhone/).locator('h2 .mark').getByText('No iPhone chosen', { exact: true }).waitFor();
      assert.deepEqual(h.state.get('chosen'), []);
      await run(h);
      await section(tab, /^Now/).locator('h2 .mark').getByText('Needs you', { exact: true }).waitFor({ timeout: 15_000 });
      assert.ok(((await section(tab, /^Now/).textContent()) ?? '').includes('No iPhone is chosen, so no message is kept.'));
      await tab.screenshot({ path: path.join(pictures, 'windows-4-none-chosen.png'), fullPage: true });
      await tab.getByRole('checkbox', { name: /Maya\u2019s iPhone/ }).check();
      await section(tab, /2\. Back up the iPhone/).locator('h2 .mark').getByText('Backup found', { exact: true }).waitFor();
      await run(h);
      await section(tab, /^Now/).locator('h2 .mark').getByText('Works', { exact: true }).waitFor({ timeout: 15_000 });
      ok('Windows: with the only iPhone unticked the page says "No iPhone chosen" and "Needs you"; ticked again, it works');

      // The system doesn't start the helper any more: the page says so and offers to set the job up again.
      h.job.there = false;
      await tab.getByRole('button', { name: 'Start it again' }).waitFor({ timeout: 15_000 });
      assert.ok(((await section(tab, /^Now/).textContent()) ?? '').includes('Windows doesn\'t start the helper by itself: its scheduled task is missing.'));
      h.job.refuses = true;
      await tab.getByRole('button', { name: 'Start it again' }).click();
      assert.match((await section(tab, /^Now/).getByRole('alert').textContent()) ?? '', /^Windows didn't take the scheduled task\./);
      h.job.refuses = false;
      await tab.getByRole('button', { name: 'Start it again' }).click();
      await section(tab, /^Now/).locator('h2 .mark').getByText('Works', { exact: true }).waitFor({ timeout: 15_000 });
      assert.match(await fact(tab, 'Runs in the background'), /yes, every 30 minutes while you are signed in to Windows/);
      ok('Windows: a missing background job is named, with a button that sets it up again');

      // The whole page with the keyboard only.
      await tab.keyboard.press('Tab');
      const focused = await tab.evaluate<string>('document.activeElement ? document.activeElement.tagName : ""');
      assert.ok(['BUTTON', 'INPUT', 'TEXTAREA', 'SUMMARY'].includes(focused), `The Tab key lands on ${focused}.`);
      const nameless = await tab.evaluate<number>(`Array.from(document.querySelectorAll('input, textarea')).filter(function (e) { return !(e.getAttribute('aria-label') || (e.id && document.querySelector('label[for="' + e.id + '"]')) || e.closest('label')); }).length`);
      assert.equal(nameless, 0, 'A field has no name for a screen reader.');

      tab.once('dialog', (d) => void d.accept());
      await tab.getByRole('button', { name: 'Disconnect this computer' }).click();
      await section(tab, /1\. Connect this computer/).locator('h2 .mark').getByText('To do', { exact: true }).waitFor();
      assert.equal(h.secrets.all.size, 0, 'Secrets are left after disconnecting.');
      ok('Windows: "Disconnect this computer" asks first, then forgets the key and the password');

      // The helper's page has ended, as it does by itself after 20 quiet minutes. The open tab says so in its own words.
      ended = true;
      page.close();
      await page.closed;
      await tab.getByRole('alert').filter({ hasText: 'This page has lost the helper.' }).waitFor({ timeout: 20_000 });
      const lostText = await tab.locator('body').innerText();
      assert.ok(!/failed to fetch|networkerror|typeerror/i.test(lostText), 'The page shows the browser\'s own words for a request without an answer.');
      await tab.screenshot({ path: path.join(pictures, 'windows-5-lost.png'), fullPage: true });
      ok('Windows: when the helper\'s page has ended, the open tab says so and how to open it again');
    } finally {
      ended = false;
      await tab.context().close();
      page.close();
      h.close();
    }

    // ---- Mac ----
    const home = path.join(root, 'mac-home');
    mkdirSync(path.join(home, 'Library', 'Messages', 'Attachments', 'aa'), { recursive: true });
    const db = new MadeUpMessages(path.join(home, 'Library', 'Messages', 'chat.db'), { wal: true });
    const maya = db.handle(MAYA);
    const chat = db.chat({ members: [maya], identifier: MAYA, own: OWN });
    const picture = madeUpBytes('lake.jpg', 3000);
    writeFileSync(path.join(home, 'Library', 'Messages', 'Attachments', 'aa', 'lake.jpg'), picture);
    const m = db.message({ body: 'The lake this morning.', from: maya, chat, at: new Date() });
    db.attachment(m.rowid, { path: '~/Library/Messages/Attachments/aa/lake.jpg', name: 'lake.jpg', type: 'image/jpeg', bytes: picture.length });
    const mac = tryHelper({ platform: 'darwin', data: path.join(root, 'mac-data'), home });
    await connect(mac, (await archive.addComputer('The Mac')).line);
    await mac.background.install();
    const macPage = await startPage(mac);
    const macTab = await tabOf(browser, wrong);
    try {
      await macTab.goto(macPage.address, { waitUntil: 'commit' });
      await macTab.waitForURL(`http://127.0.0.1:${macPage.port}/`);
      await section(macTab, /1\. Connect this computer/).locator('h2 .mark').getByText('Done', { exact: true }).waitFor();
      await section(macTab, /2\. Let the helper read Messages/).locator('h2 .mark').getByText('To do', { exact: true }).waitFor();
      await section(macTab, /3\. Bring all your texts to this Mac/).waitFor();
      await section(macTab, /^Now/).locator('h2 .mark').getByText('No look yet', { exact: true }).waitFor();
      const access = (await section(macTab, /2\. Let the helper read Messages/).textContent()) ?? '';
      assert.ok(access.includes(mac.places.node), 'The page does not name the file to allow.');
      // What right is given, who else could use it, and the narrower way of a newer macOS: said before the steps.
      for (const words of ['The right is called Full Disk Access, and it is the widest a Mac has', 'any other program that runs under your user account could start the same file', 'click Choose Folder', 'On some systems the file doesn\'t show in the list although it was taken.']) assert.ok(access.includes(words), `The page does not say: ${words}`);
      assert.ok(((await section(macTab, /3\. Bring all your texts to this Mac/).textContent()) ?? '').includes('If a code appears on the Mac, type it on the iPhone.'), 'The code of Text Message Forwarding is described the wrong way round.');
      await macTab.screenshot({ path: path.join(pictures, 'mac-1-access.png'), fullPage: true });
      await macTab.getByRole('button', { name: 'Open System Settings' }).click();
      await macTab.getByRole('button', { name: 'Show the file' }).click();
      await macTab.getByRole('button', { name: 'Check again' }).click();
      await macTab.getByRole('button', { name: 'Check again' }).waitFor();
      assert.deepEqual(mac.started, ['settings', 'reveal']);
      assert.equal(mac.job.runs, 1, '"Check again" did not go through the background job.');
      ok('Mac: the page shows the Full Disk Access step with the file to allow, and its buttons do what they say');

      await run(mac);
      await section(macTab, /2\. Let the helper read Messages/).locator('h2 .mark').getByText('Done', { exact: true }).waitFor({ timeout: 15_000 });
      await section(macTab, /^Now/).locator('h2 .mark').getByText('Works', { exact: true }).waitFor();
      assert.equal(await fact(macTab, 'Messages kept in all'), '1');
      assert.match(await fact(macTab, 'Runs in the background'), /yes, every 5 minutes/);
      assert.ok(archive.fileOf(archive.versions(m.guid)[0], 'lake.jpg').equals(picture));
      await macTab.screenshot({ path: path.join(pictures, 'mac-2-works.png'), fullPage: true });
      ok('Mac: after a run that was allowed to read, the step is ticked off and the page says "Works"');

      // A new message, and another program that holds the Messages database for itself, so that a look can't read it.
      db.message({ body: 'Written while Messages was held.', from: maya, chat, at: new Date() });
      db.db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
      const unread = (await run(mac))!;
      assert.equal(unread.notRead, true, 'The look read Messages although another program held it.');
      await section(macTab, /^Now/).locator('h2 .mark').getByText('Waiting', { exact: true }).waitFor({ timeout: 15_000 });
      assert.ok(((await section(macTab, /^Now/).textContent()) ?? '').includes('The helper could not read Apple\'s messages at the last look. It tries again by itself.'), 'The page does not say that Messages could not be read.');
      db.db.exec('PRAGMA locking_mode = NORMAL; BEGIN IMMEDIATE; COMMIT');
      assert.equal((await run(mac))?.stored, 1, 'The message was not sent when Messages was free again.');
      await section(macTab, /^Now/).locator('h2 .mark').getByText('Works', { exact: true }).waitFor({ timeout: 15_000 });
      ok('Mac: after a look that could not read Messages the page says "Waiting", not "Works"');

      // The notes of the helper were damaged and begun anew: nothing is sent, and the page says what to do.
      mac.state.set('lostNotes', true);
      await section(macTab, /^Now/).locator('h2 .mark').getByText('Needs you', { exact: true }).waitFor({ timeout: 15_000 });
      assert.ok(((await section(macTab, /^Now/).textContent()) ?? '').includes('Nothing is sent now: this computer has to be connected again. See step 1.'));
      assert.ok(((await section(macTab, /1\. Connect this computer/).textContent()) ?? '').includes('The helper\'s notes on this computer were lost. It has to be connected again.'));
      await macTab.screenshot({ path: path.join(pictures, 'mac-3-notes-lost.png'), fullPage: true });
      mac.state.set('lostNotes', undefined);
      await section(macTab, /^Now/).locator('h2 .mark').getByText('Works', { exact: true }).waitFor({ timeout: 15_000 });
      ok('Mac: when the notes of the helper were lost, the page says so and asks for a new line');
    } finally {
      await macTab.context().close();
      macPage.close();
      db.close();
      mac.close();
    }

    assert.deepEqual(wrong, [], 'Something went wrong inside the page.');
    ok('no fault in the page\'s script, nothing blocked, and the page asked no other computer for anything');
  } finally {
    await archive.close();
  }
}

/** What decides the length of a document on GitHub: 16 px letters, lines 1.5 high, and the room around headings, paragraphs and lists. */
const GITHUB = 'body{margin:0;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans",Helvetica,Arial,sans-serif;word-wrap:break-word}h1{font-size:2em;margin:0 0 16px;padding-bottom:.3em;border-bottom:1px solid #d1d9e0;line-height:1.25}h2{font-size:1.5em;margin:24px 0 16px;padding-bottom:.3em;border-bottom:1px solid #d1d9e0;line-height:1.25}h1,h2{font-weight:600}p,ul,ol{margin:0 0 16px}ul,ol{padding-left:2em}li+li{margin-top:.25em}code{font:85% ui-monospace,SFMono-Regular,Consolas,monospace;padding:.2em .4em}';

/** The few forms of Markdown the guide is written in, as HTML. Any other form stops the test: it could not be measured. */
function guideAsHtml(markdown: string): string {
  const plain = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = (s: string) => plain(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  let out = '';
  let list = '';
  const end = () => {
    if (list) out += `</${list}>`;
    list = '';
  };
  for (const line of markdown.split(/\r?\n/)) {
    assert.ok(!/^\s*[>|]|\]\(|^\s{2,}\S|^(```|---)/.test(line), `The guide has a line in a form this test can't measure: ${line.slice(0, 60)}`);
    const heading = /^(#{1,2}) (.*)/.exec(line);
    const item = /^(\d+\.|-) (.*)/.exec(line);
    if (heading) {
      end();
      out += `<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`;
    } else if (item) {
      const kind = item[1] === '-' ? 'ul' : 'ol';
      if (list !== kind) {
        end();
        out += `<${kind}>`;
        list = kind;
      }
      out += `<li>${inline(item[2])}</li>`;
    } else if (line.trim()) {
      end();
      out += `<p>${inline(line)}</p>`;
    }
  }
  end();
  return out;
}

/** The guide, printed as GitHub shows it, on the two usual sizes of paper with margins of 0.4 inch. */
async function guide(browser: Browser): Promise<void> {
  // GitHub's style names the letters of Windows and of a Mac first. Where neither is there, lines break elsewhere.
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    console.log('     the length of the printed guide is measured on Windows and on a Mac only: this system has other letters');
    return;
  }
  const markdown = readFileSync(path.join(here, '..', '..', 'IPHONE-GUIDE.md'), 'utf8');
  const body = guideAsHtml(markdown);
  const words = body.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
  const tab = await browser.newPage();
  const said: string[] = [];
  try {
    for (const [paper, wide, high] of [['Letter', 8.5, 11], ['A4', 8.27, 11.69]] as const) {
      await tab.setViewportSize({ width: Math.round((wide - 0.8) * 96), height: 800 });
      await tab.emulateMedia({ media: 'print' });
      await tab.setContent(`<!doctype html><meta charset="utf-8"><style>${GITHUB}</style><body>${body}`);
      const tall = await tab.evaluate<number>('document.body.getBoundingClientRect().height');
      const sheet = (high - 0.8) * 96;
      const pdf = await tab.pdf({ format: paper, margin: { top: '0.4in', bottom: '0.4in', left: '0.4in', right: '0.4in' } });
      const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
      assert.ok(tall <= sheet && pages === 1, `The guide takes ${(tall / sheet).toFixed(2)} sheets of ${paper} paper (${pages} printed pages). It has to fit one.`);
      said.push(`${(tall / sheet).toFixed(2)} of one ${paper} sheet`);
    }
  } finally {
    await tab.close();
  }
  ok(`the guide (${words} words) fits one printed page in GitHub's style: ${said.join(', ')}`);
}

let failed = false;
let browser: Browser | undefined;
try {
  browser = await open();
  console.log(`Browser: ${browser.browserType().name()} ${browser.version()}`);
  await main(browser);
  await guide(browser);
} catch (err) {
  failed = true;
  console.error(`\nFAILED: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  await browser?.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
console.log(failed ? '\nThe page did NOT pass in the browser.' : `\nThe page passed in the browser: ${checks} steps.`);
process.exit(failed ? 1 : 0);
