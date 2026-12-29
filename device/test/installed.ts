/**
 * The packed helper, tried for real on the computer this script runs on.
 *
 * It installs what "node device/build.mjs" made, lets the installed program read a made-up iPhone into the repository's
 * own local mode, and removes everything again:
 *   Windows  the installer, a made-up encrypted backup in a folder of this test, the real scheduled task, the real
 *            protected store of Windows, the page, an update over the running program, the uninstaller
 *   Mac      the install script, a made-up Messages database in a folder of this test, the real launchd job, the real
 *            keychain, the page, an update, "Remove Archive Suite Helper"
 *
 * It never looks into a place where Apple's programs keep real backups or real messages: the installed helper is told
 * the made-up folder before its first look. It stops at once if the helper is already installed on this computer.
 *
 *   tsx device/test/installed.ts [--folder <a folder that does not exist yet>]
 */
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Messages } from '../src/messages.js';
import { taskName, withText } from '../src/windows.js';
import { everything } from './folders.js';
import { makeBackup } from './make-backup.js';
import { MAYA, NOAH, story } from './story.js';
import { tryArchive, type TryArchive } from './try-archive.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const NAME = 'Archive Suite Helper';
const JOB = 'archive-suite-helper';
const WINDOWS = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const MARK = 'made-by-the-installed-test.txt';
const QUIET = '--disable-warning=ExperimentalWarning';
const PASSWORD = 'made-up backup password 7';
const UDID = '00008140-001A2B3C4D5E6F03';
/** A file of the person's own, put beside the helper's files before it is removed. It has to stay. */
const LETTER = 'a letter of my own.txt';

const argument = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const root = path.resolve(argument('--folder') ?? path.join(here, '..', '.cache', 'try'));

interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}
const start = (program: string, args: readonly string[], o: { input?: string; env?: NodeJS.ProcessEnv; timeout?: number; exact?: boolean } = {}): Promise<Ran> =>
  new Promise((done) => {
    const child = execFile(program, [...args], { windowsHide: true, timeout: o.timeout ?? 180_000, encoding: 'utf8', env: o.env, windowsVerbatimArguments: o.exact, maxBuffer: 16 * 1024 * 1024 }, (err, out, errOut) =>
      done({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0, out: String(out), err: String(errOut) }),
    );
    child.stdin?.end(o.input ?? '');
  });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (what: string, seconds: number, test: () => boolean | Promise<boolean>): Promise<void> => {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (await test()) return;
    if (Date.now() > end) throw new Error(`Waited ${seconds} s in vain: ${what}`);
    await sleep(1000);
  }
};

let checks = 0;
const ok = (what: string): void => {
  checks++;
  console.log(`ok   ${what}`);
};
const sha = (d: Uint8Array): string => createHash('sha256').update(d).digest('hex');
const holds = (file: string, words: readonly string[]): string[] => {
  if (!existsSync(file)) return [];
  const data = readFileSync(file);
  return words.filter((w) => data.includes(Buffer.from(w, 'utf8')) || data.includes(Buffer.from(w, 'utf16le')));
};

// ---- what is where on this kind of computer ----------------------------------------------------------------------

const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const tool = (name: string) => path.join(system32, name);
const powershell = path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const ps = (script: string, input?: string) => start(powershell, ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', script], { input });
const UNINSTALL_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ArchiveSuiteHelper';
const NOTICE_KEY = 'HKCU\\Software\\Classes\\AppUserModelId\\ArchiveSuite.Helper';
const TOASTS = "[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime];";
const launchd = `gui/${process.getuid?.() ?? 501}/${JOB}`;

// On Windows both folders are named by this test, with letters that no code page of a console holds together.
const program = WINDOWS ? path.join(root, 'Programm-J\u00fcrgen-\u0141ucja') : path.join(os.homedir(), 'Applications', NAME);
const node = WINDOWS ? path.join(program, 'node.exe') : path.join(program, 'node', 'bin', 'node');
const script = path.join(program, 'helper.mjs');
const notes = WINDOWS ? path.join(root, 'Notizen-Zo\u00eb-\u0141ucja') : path.join(os.homedir(), 'Library', 'Application Support', NAME);
const shortcut = path.join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${NAME}.lnk`);
const agent = path.join(os.homedir(), 'Library', 'LaunchAgents', `${JOB}.plist`);
const usualProgram = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', NAME);
const usualNotes = path.join(process.env.LOCALAPPDATA ?? '', 'archive-suite-helper');

const helper = (args: readonly string[], input?: string) => start(node, [QUIET, script, ...args], { input });
/** True if a text holds a path. Programs of Windows write letters outside ASCII in the code page of the console, so only the rest is compared, in its order. */
const names = (text: string, file: string): boolean => {
  let from = 0;
  for (const part of file.split(/[^\x20-\x7e]+/).filter(Boolean)) {
    const at = text.indexOf(part, from);
    if (at < 0) return false;
    from = at + part.length;
  }
  return true;
};
// The scheduled task has the person's own number at Windows in its name, so that each person of a computer has one.
const jobThere = async (): Promise<boolean> => (WINDOWS ? (await start(tool('schtasks.exe'), ['/Query', '/TN', await taskName()])).code === 0 : (await start('/bin/launchctl', ['print', launchd])).code === 0);
const startJob = async (): Promise<Ran> => (WINDOWS ? start(tool('schtasks.exe'), ['/Run', '/TN', await taskName()]) : start('/bin/launchctl', ['kickstart', launchd]));

/** Everything of the helper that can be on this computer, as a list of what is there. */
async function traces(): Promise<string[]> {
  const found: string[] = [];
  if (WINDOWS) {
    if (await jobThere()) found.push('the scheduled task');
    if ((await start(tool('schtasks.exe'), ['/Query', '/TN', NAME])).code === 0) found.push('a scheduled task without the person in its name');
    if ((await start(tool('reg.exe'), ['query', UNINSTALL_KEY])).code === 0) found.push('the entry under Installed apps');
    if ((await start(tool('reg.exe'), ['query', NOTICE_KEY])).code === 0) found.push('the entry for notices');
    if (existsSync(shortcut)) found.push('the entry in the Start menu');
    for (const f of [usualProgram, usualNotes]) if (existsSync(f)) found.push(f);
  } else {
    if (await jobThere()) found.push('the launchd job');
    if (existsSync(agent)) found.push(agent);
    if ((await start('/usr/bin/security', ['find-generic-password', '-s', JOB])).code === 0) found.push('the entry in the keychain');
  }
  for (const f of [program, notes]) if (existsSync(f)) found.push(f);
  return found;
}

const install = (): Promise<Ran> =>
  WINDOWS
    ? // "/D=" is the last word and stands without quotes: that is how the installer wants it.
      start(path.join(dist, 'Archive-Suite-Helper-Setup.exe'), ['/S', `/DATA=${notes}`, `/D=${program}`], { exact: true, timeout: 300_000 })
    : start('/bin/sh', [path.join(dist, 'archive-suite-helper-mac.sh')], { env: { ...process.env, ARCHIVE_SUITE_HELPER_NO_OPEN: '1' }, timeout: 600_000 });

async function uninstall(): Promise<void> {
  if (WINDOWS) {
    if (!existsSync(path.join(program, 'Uninstall.exe'))) return;
    // The uninstaller goes on from a copy of itself and returns at once.
    await start(path.join(program, 'Uninstall.exe'), ['/S'], { timeout: 120_000 });
    await until('the uninstaller takes the program away', 120, () => !existsSync(path.join(program, 'Uninstall.exe')) && !existsSync(node) && !existsSync(script));
  } else {
    const remove = path.join(program, `Remove ${NAME}.command`);
    if (existsSync(remove)) await start('/bin/sh', [remove], { timeout: 120_000 });
  }
}

interface StatusOut {
  version: string;
  connection: { address: string; device: string } | null;
  background: boolean;
  running: boolean;
  status: { at: string; ended: string; stored: number; waiting: number; problems: string[] } | null;
  kept: number;
  backups: Array<{ id: string; name: string; encrypted: boolean; finished: boolean; chosen: boolean }>;
}
async function status(): Promise<StatusOut> {
  const r = await helper(['status']);
  assert.equal(r.code, 0, `"status" ended with ${r.code}: ${r.err}`);
  return JSON.parse(r.out) as StatusOut;
}
type Run = NonNullable<StatusOut['status']>;
/** Runs that the system did not start by itself (only possible on a build machine). */
let direct = 0;
/** How the last run was started, in words. */
let startedBy = '';
/** Starts the background job as the system does, and waits for the run that follows. */
async function oneRun(): Promise<Run> {
  const before = (await status()).status?.at;
  await startJob();
  let last: StatusOut | undefined;
  let looked = 0;
  startedBy = `started by the ${WINDOWS ? 'scheduled task' : 'launchd job'}`;
  // A build machine that has once shown that it starts no such job is not waited for as long again.
  const patience = direct ? 5 : 15;
  await until('a run of the background job', 300, async () => {
    last = await status();
    if (last.running) return false;
    if (last.status && last.status.at !== before) return true;
    looked++;
    // On a build machine the system may start no jobs of a signed-in user. Then the run is started directly, and the
    // output says so; on a person's computer the test stays strict.
    if (process.env.CI && looked === patience) {
      direct++;
      startedBy = `started directly, because the system did not start the ${WINDOWS ? 'scheduled task' : 'launchd job'} here`;
      console.log(`::warning::The ${WINDOWS ? 'scheduled task' : 'launchd job'} was made but the system did not start it here. The run was started directly instead.`);
      await helper(['run']);
    } else if (looked % 20 === 0) await startJob(); // Not started yet. The system is asked once more after a while.
    return false;
  });
  return last!.status!;
}
/**
 * Runs until the helper has seen what the test just did. The system also starts the job by its own clock, and such a
 * run can have begun a moment before the change.
 */
async function runUntil(what: string, seen: (run: Run) => boolean | Promise<boolean>): Promise<Run> {
  for (let i = 0; i < 4; i++) {
    const run = await oneRun();
    if (await seen(run)) return run;
  }
  throw new Error(`Four runs of the background job, and still not: ${what}`);
}
/** What all runs together say in the helper's log. */
function inLog(): { runs: number; stored: number; known: number; lines: number } {
  const lines = readFileSync(path.join(notes, 'helper.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event?: unknown; stored?: number; known?: number });
  assert.ok(lines.every((l) => typeof l.event === 'string'));
  const ended = lines.filter((l) => l.event === 'run-ended');
  return { runs: ended.length, stored: ended.reduce((n, l) => n + (l.stored ?? 0), 0), known: ended.reduce((n, l) => n + (l.known ?? 0), 0), lines: lines.length };
}

// ---- the test ----------------------------------------------------------------------------------------------------

let page: ChildProcess | undefined;
let archive: TryArchive | undefined;
let close: Array<() => void> = [];
/** The folders in which this test laid a file of the person's own. */
let letters: string[] = [];
/** Takes those files away again, and each folder if nothing else is in it. */
function takeLetters(): void {
  for (const folder of letters) {
    rmSync(path.join(folder, LETTER), { force: true });
    try {
      rmdirSync(folder);
    } catch {
      // Not empty, or gone already.
    }
  }
  letters = [];
}

async function main(): Promise<void> {
  assert.ok(WINDOWS || MAC, 'The helper is for Windows and for a Mac.');
  assert.ok(existsSync(WINDOWS ? path.join(dist, 'Archive-Suite-Helper-Setup.exe') : path.join(dist, 'archive-suite-helper-mac.sh')), 'Build it first: node device/build.mjs');
  assert.ok(!/\s/.test(root) && !/\s/.test(dist), 'The folder to work in and the folder of the repository must have no space in their names.');
  assert.ok(!existsSync(root), `${root} is there already. Name a folder that does not exist yet.`);
  const there = await traces();
  assert.deepEqual(there, [], `The helper is installed on this computer already (${there.join(', ')}). This test would remove it, so it does nothing.`);
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, MARK), 'This folder was made by device/test/installed.ts and can be deleted.\n');
  console.log(`Working in ${root}`);

  // A made-up iPhone.
  const home = path.join(root, 'home');
  const database = WINDOWS ? path.join(root, 'phone', 'sms.db') : path.join(home, 'Library', 'Messages', 'chat.db');
  const backups = path.join(root, 'Backup');
  mkdirSync(path.dirname(database), { recursive: true });
  mkdirSync(backups, { recursive: true });
  const s = story(database, { where: WINDOWS ? 'iphone' : 'mac', wal: MAC });
  close.push(() => s.db.close());
  s.db.arrived(s.late.attachment, `~/${s.late.path}`);
  const files = [...s.files, s.late];
  let rows = new Messages(s.db.db).count();
  // The real number of rounds from password to key, so that the installed program does the whole work once.
  const backUp = (): void => {
    s.db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    makeBackup({ root: backups, udid: UDID, name: 'Maya\u2019s iPhone', messages: database, files, password: PASSWORD, date: new Date(), rounds: [10_000_000, 10_000] });
  };
  if (WINDOWS) backUp();
  else for (const f of files) {
    mkdirSync(path.dirname(path.join(home, f.path)), { recursive: true });
    writeFileSync(path.join(home, f.path), f.data);
  }
  const apples = WINDOWS ? backups : path.dirname(database);
  const untouched = (): string[] => everything(apples).filter((line) => !line.startsWith('chat.db-shm|'));
  let before = untouched();
  ok(`made-up ${WINDOWS ? 'encrypted iPhone backup' : 'Messages database'} with ${rows} messages and ${files.length} pictures and files`);

  archive = await tryArchive();
  const computer = await archive.addComputer('The test computer');
  const key = (JSON.parse(Buffer.from(computer.line.slice(computer.line.indexOf('.') + 1), 'base64url').toString('utf8')) as { k: string }).k;
  ok(`local mode of the archive at ${archive.address}`);

  let r: Ran;
  if (WINDOWS) {
    // A folder that holds a file of the person's own and no helper: the installer puts nothing there.
    const taken = path.join(root, 'Briefe');
    mkdirSync(taken);
    writeFileSync(path.join(taken, LETTER), 'Dear Maya,\n');
    r = await start(path.join(dist, 'Archive-Suite-Helper-Setup.exe'), ['/S', `/DATA=${notes}`, `/D=${taken}`], { exact: true, timeout: 300_000 });
    assert.equal(r.code, 2, `The installer ended with ${r.code} for a folder that holds other files.`);
    assert.deepEqual(readdirSync(taken), [LETTER]);
    assert.equal(readFileSync(path.join(taken, LETTER), 'utf8'), 'Dear Maya,\n');
    assert.deepEqual(await traces(), [], 'The installer left something although it refused the folder.');
    rmSync(path.join(taken, LETTER));
    rmdirSync(taken);
    ok('the installer refuses a folder that holds other files and no helper, and leaves it as it was');
  }

  if (WINDOWS) {
    // Something holds node.exe while the helper is removed, as a virus scanner does. The file stays, and helper.mjs beside it
    // shows that the folder is the helper's own: the installation below goes over it.
    r = await install();
    assert.equal(r.code, 0, `The installer ended with ${r.code}.\n${r.out}\n${r.err}`);
    const holder = spawn(powershell, ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', "$f = [IO.File]::Open($env:HOLD, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [void][Console]::In.ReadLine(); $f.Close()"], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, HOLD: node } });
    const released = new Promise<void>((done) => holder.once('exit', () => done()));
    try {
      await Promise.race([new Promise<void>((done) => holder.stdout.once('data', () => done())), released.then(() => Promise.reject(new Error('node.exe could not be held.')))]);
      await start(path.join(program, 'Uninstall.exe'), ['/S'], { timeout: 120_000 });
      await until('the uninstaller has done what it can', 120, async () => !existsSync(path.join(program, 'Uninstall.exe')) && (await start(tool('reg.exe'), ['query', UNINSTALL_KEY])).code !== 0);
      assert.deepEqual(readdirSync(program).sort(), ['data-folder.txt', 'helper.mjs', 'node.exe'], 'helper.mjs has to stay as long as node.exe does, and so has the name of the folder for the notes.');
    } finally {
      holder.stdin.end('\n');
      await released;
    }
    ok('removed while node.exe was held by another program: the folder still shows that it is the helper\'s own');
  }

  // Install.
  r = await install();
  assert.equal(r.code, 0, `The installer ended with ${r.code}.\n${r.out}\n${r.err}`);
  assert.ok(existsSync(node) && existsSync(script), 'The program files are not where they belong.');
  // The install script for a Mac checks the script it carries by itself. Where the build ran here, it is compared again.
  const built = path.join(dist, 'program', 'helper.mjs');
  if (WINDOWS || existsSync(built)) assert.equal(sha(readFileSync(script)), sha(readFileSync(built)), 'The installed script is not the built one.');
  if (WINDOWS) {
    assert.equal(sha(readFileSync(node)), sha(readFileSync(path.join(dist, 'windows', 'node.exe'))), 'The installed Node.js is not the one that was packed.');
    assert.ok(existsSync(path.join(program, 'Uninstall.exe')) && existsSync(shortcut), 'The uninstaller or the Start menu entry is missing.');
    const entry = await start(tool('reg.exe'), ['query', UNINSTALL_KEY, '/v', 'QuietUninstallString']);
    assert.ok(entry.code === 0 && names(entry.out, path.join(program, 'Uninstall.exe')), 'The entry under Installed apps is missing.');
    assert.ok(!existsSync(usualProgram) && !existsSync(usualNotes), 'Something was put in the usual folders though other folders were named.');
  } else {
    assert.ok(existsSync(path.join(program, `${NAME}.app`, 'Contents', 'MacOS', 'open-helper')) && existsSync(path.join(program, `Remove ${NAME}.command`)), 'The launcher or the remover is missing.');
    const signed = await start('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', node]);
    assert.equal(signed.code, 0, `Node.js lost the signature of its makers: ${signed.err}`);
  }
  for (const licence of ['LICENSE.txt', 'LICENSE-Node.js.txt', 'NOTICES.txt']) assert.ok(existsSync(path.join(program, licence)), `${licence} is missing.`);
  assert.match(readFileSync(path.join(program, 'LICENSE.txt'), 'utf8'), /^MIT License/, 'LICENSE.txt is not the licence of the helper.');
  r = await helper(['version']);
  assert.ok(r.code === 0 && /^\d+\.\d+\.\d+\s*$/.test(r.out), `The installed program does not start: ${r.err}`);
  ok(`installed: ${program} (version ${r.out.trim()}, Node.js ${(await start(node, ['--version'])).out.trim()})`);
  assert.equal(await jobThere(), false, 'A background job was made before the computer was connected.');

  // Tell it where the made-up iPhone is, before it looks anywhere.
  r = await helper(WINDOWS ? ['set', 'folders', backups] : ['set', 'database', database]);
  assert.equal(r.code, 0, r.err);
  let st = await status();
  assert.equal(st.connection, null);
  assert.equal(st.background, false);
  if (WINDOWS) assert.deepEqual(st.backups.map((b) => [b.name, b.encrypted, b.finished, b.chosen]), [['Maya\u2019s iPhone', true, true, true]]);
  r = await helper(['run']);
  assert.equal((await status()).status?.ended, 'not-set-up');
  // The notes are where the installer was told, with every letter of the name.
  assert.ok(existsSync(path.join(notes, 'notes.db')), `The notes are not in ${notes}.`);
  ok('before it is connected it sends nothing and says what to do');

  // Connect: the line goes in as the page gives it, the key into the protected store, and the background job is made.
  // The line holds the key, so it is taken from the input only. And it is used only after the address in it was read.
  r = await helper(['connect', computer.line]);
  assert.equal(r.code, 1, 'A line that was given as a part of the command was taken.');
  assert.match(r.err, /^Give the line through the input, not as a part of the command\./);
  r = await helper(['connect'], `${computer.line}\n`);
  assert.equal(r.code, 3, `"connect" without the address ended with ${r.code}: ${r.err}`);
  assert.equal(r.out.trim(), `This line leads to the archive at ${archive.address}\nIf that is your archive, give the command once more and add: --to ${archive.address}`);
  r = await helper(['connect', '--to', 'https://another.example.com'], `${computer.line}\n`);
  assert.equal(r.code, 3, 'The line was taken for another address than the one in it.');
  st = await status();
  assert.deepEqual({ connection: st.connection, background: st.background }, { connection: null, background: false }, 'Something was connected before the address was confirmed.');
  assert.equal(await jobThere(), false);
  r = await helper(['connect', '--to', archive.address], `${computer.line}\n`);
  assert.equal(r.code, 0, `"connect" ended with ${r.code}: ${r.err}`);
  assert.equal(r.out.trim(), `Connected with ${archive.address}`);
  assert.equal(await jobThere(), true, 'No background job after connecting.');
  if (WINDOWS) {
    assert.match(await taskName(), /^Archive Suite Helper S-1-5-21-[0-9-]+$/, 'The name of the scheduled task does not hold the number of this user.');
    const task = await start(tool('schtasks.exe'), ['/Query', '/TN', await taskName(), '/XML']);
    assert.notEqual((await start(tool('schtasks.exe'), ['/Query', '/TN', NAME])).code, 0, 'There is a scheduled task under a name that every user of this computer would share.');
    assert.ok(task.out.includes('conhost.exe') && names(task.out, node) && task.out.includes('PT30M'), 'The scheduled task is not the expected one.');
  } else {
    assert.ok(readFileSync(agent, 'utf8').includes(node), 'The launchd job does not start the installed program.');
    assert.equal((await start('/usr/bin/security', ['find-generic-password', '-s', JOB])).code, 0, 'The key is not in the keychain.');
  }
  ok(`connected, after the address in the line was confirmed; the ${WINDOWS ? 'scheduled task' : 'launchd job'} is there`);

  if (WINDOWS) {
    // An encrypted backup without its password: nothing is read, and the person is told.
    const run = await oneRun();
    assert.equal(run.ended, 'done');
    assert.equal(run.stored, 0);
    assert.deepEqual(run.problems, ['The backup of "Maya\u2019s iPhone" is encrypted. Open Archive Suite Helper and type the backup password once.']);
    assert.deepEqual((await archive.view(computer.id)).report?.problems, run.problems);
    ok(`${startedBy}: asks for the backup password, and the archive shows that`);

    const id = (await status()).backups[0].id;
    r = await helper(['password', id], 'not the password\n');
    assert.equal(r.code, 1);
    assert.match(r.err, /This password doesn't open the backup/);
    r = await helper(['password', id], `${PASSWORD}\n`);
    assert.equal(r.code, 0, r.err);
    const kept = path.join(notes, 'protected.bin');
    assert.ok(existsSync(kept), 'The protected store is missing.');
    assert.deepEqual(holds(kept, [PASSWORD, key]), [], 'The protected store holds a secret in a readable form.');
    ok('a wrong backup password is refused; the right one is kept by Windows for this account only');
  }

  // The first whole run, started as the system starts it.
  const messages = () => archive!.kept().filter((i) => i.kind !== 'file');
  let run = await runUntil('every message is in the archive', async () => (await status()).kept === rows);
  assert.deepEqual({ ended: run.ended, waiting: run.waiting, problems: run.problems }, { ended: 'done', waiting: 0, problems: [] });
  assert.equal(messages().length, rows + 2, 'The archive holds another number of messages and versions than the iPhone.');
  assert.deepEqual(archive.versions(s.ids.edited.guid).map((i) => i.text), ['Meet at nine.', 'Meet at ten.', 'Meet at ten, at the trailhead.']);
  assert.equal(archive.versions(s.ids.unsent.guid)[0].kind, 'deletion');
  for (const f of files) {
    const name = path.posix.basename(f.path);
    const item = messages().find((i) => i.files.some((x) => x.role === 'attachment' && x.name === name));
    assert.ok(item, `No message in the archive has "${name}".`);
    assert.ok(archive.fileOf(item, name).equals(f.data), `"${name}" in the archive is not the file of the iPhone.`);
  }
  assert.ok(messages().every((i) => i.connector === 'iphone-messages' && i.way === 'computer' && i.connection?.name === 'The test computer'));
  let view = await archive.view(computer.id);
  assert.deepEqual({ problems: view.report?.problems, waiting: view.report?.waiting, version: view.report?.version }, { problems: [], waiting: 0, version: (await status()).version });
  assert.deepEqual(untouched(), before, `The helper changed something in ${apples}.`);
  ok(`first run: ${rows} messages with every picture are in the archive, and nothing of Apple's was changed`);

  // Nothing new: nothing is sent.
  const runs = inLog().runs;
  run = await oneRun();
  assert.deepEqual({ ended: run.ended, stored: run.stored }, { ended: 'done', stored: 0 });
  assert.equal(messages().length, rows + 2);
  let all = inLog();
  assert.ok(all.runs > runs);
  assert.deepEqual({ stored: all.stored, known: all.known }, { stored: rows, known: 0 }, 'Something was sent twice.');
  ok('one more run: nothing is sent twice');

  // A new message arrives.
  const added = s.db.message({ body: 'Back at the car.', from: 1, chat: 1, at: new Date() });
  rows++;
  if (WINDOWS) backUp();
  before = untouched();
  run = await runUntil('the new message is in the archive', async () => (await status()).kept === rows);
  assert.deepEqual({ ended: run.ended, problems: run.problems }, { ended: 'done', problems: [] });
  assert.equal(archive.versions(added.guid)[0]?.text, 'Back at the car.');
  assert.equal(messages().length, rows + 2);
  all = inLog();
  assert.deepEqual({ stored: all.stored, known: all.known }, { stored: rows, known: 0 }, 'More than the new message was sent.');
  assert.deepEqual(untouched(), before);
  ok(WINDOWS ? 'a new backup: only the new message is sent' : 'a new message: only that one is sent');

  // The helper's own files say nothing about the messages.
  const words = [...new Set(messages().map((i) => i.text ?? '').filter((t) => t.length >= 12))];
  const numbers = [MAYA, NOAH].flatMap((n) => [n, n.slice(2)]);
  assert.ok(words.length > 10);
  const own = readdirSync(notes, { recursive: true, encoding: 'utf8' }).map((n) => path.join(notes, n)).filter((f) => statSync(f, { throwIfNoEntry: false })?.isFile());
  assert.ok(own.some((f) => path.basename(f) === 'notes.db') && own.some((f) => path.basename(f) === 'helper.log'));
  for (const f of own) assert.deepEqual(holds(f, [...words, ...numbers, key, PASSWORD]), [], `${path.basename(f)} holds words of a message, a number or a secret.`);
  ok(`its log (${inLog().lines} lines) and its notes (${own.length} files) hold no words of a message, no number and no secret`);

  // The page: on this computer only, behind a link that works once.
  page = spawn(node, [QUIET, script, 'open', '--no-browser'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const ended = new Promise<void>((done) => page!.once('exit', () => done()));
  const address = await new Promise<string>((done, fail) => {
    let text = '';
    page!.stdout!.on('data', (d: Buffer) => {
      text += d.toString('utf8');
      if (text.includes('\n')) done(text.trim());
    });
    setTimeout(() => fail(new Error('The page did not start.')), 30_000).unref();
  });
  const at = new URL(address);
  assert.equal(at.hostname, '127.0.0.1');
  const first = await fetch(address, { redirect: 'manual' });
  assert.equal(first.status, 200);
  // The key of the session comes with the page. A cookie would go to every port of this computer.
  assert.equal(first.headers.get('set-cookie'), null, 'The page set a cookie.');
  const html = await first.text();
  assert.ok(html.includes(NAME));
  const session = /<meta name="helper" content="([A-Za-z0-9_-]+)">/.exec(html)?.[1] ?? '';
  assert.ok(session, 'The page brings no key for its session.');
  assert.ok(!existsSync(path.join(notes, 'open.html')), 'A file that leads to the page was written though no browser was asked for.');
  assert.equal((await fetch(address, { redirect: 'manual' })).status, 403, 'The link worked a second time.');
  assert.equal((await fetch(`${at.origin}/api/state`)).status, 403, 'The page answered without the key of its session.');
  const shown = (await (await fetch(`${at.origin}/api/state`, { headers: { 'x-helper': session } })).json()) as { connection: { address: string } | null; background: boolean; kept: number; status: { problems: string[] } | null; backups: Array<{ password: string }> };
  assert.deepEqual({ connection: shown.connection, background: shown.background, kept: shown.kept, problems: shown.status?.problems }, { connection: { address: archive.address }, background: true, kept: rows, problems: [] });
  if (WINDOWS) assert.deepEqual(shown.backups.map((b) => b.password), ['kept']);
  assert.ok(!JSON.stringify(shown).includes(key), 'The page shows the key.');
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.internal || a.family !== 'IPv4') continue;
      const reached = await new Promise<boolean>((done) => {
        const socket = net.connect({ host: a.address, port: Number(at.port), timeout: 1500 });
        socket.once('connect', () => (socket.destroy(), done(true)));
        socket.once('error', () => done(false));
        socket.once('timeout', () => (socket.destroy(), done(false)));
      });
      assert.equal(reached, false, 'The page can be reached from the network.');
    }
  }
  ok('the page: answers on 127.0.0.1 only, its link works once, and it shows what was kept');

  // An update over the program while its page is open.
  r = await install();
  assert.equal(r.code, 0, `The second installation ended with ${r.code}.\n${r.out}\n${r.err}`);
  await Promise.race([ended, sleep(20_000).then(() => Promise.reject(new Error('The installer did not end the open page before it replaced the files.')))]);
  page = undefined;
  st = await status();
  assert.deepEqual({ connection: st.connection?.address, background: st.background, kept: st.kept }, { connection: archive.address, background: true, kept: rows });
  run = await oneRun();
  assert.deepEqual({ ended: run.ended, stored: run.stored, problems: run.problems }, { ended: 'done', stored: 0, problems: [] });
  all = inLog();
  assert.deepEqual({ stored: all.stored, known: all.known }, { stored: rows, known: 0 }, 'Something was sent twice after the update.');
  ok('installed a second time over the running program: still connected, the job is there, nothing is sent twice');

  // The archive is told that the computer is fine.
  view = await archive.view(computer.id);
  assert.deepEqual(view.report?.problems, []);
  ok(`the archive shows the report of this computer: version ${view.report?.version}, ${view.report?.os}`);

  // A notice on the screen.
  r = await helper(['notice', 'This is a test of Archive Suite Helper.']);
  if (WINDOWS) {
    // A build machine may have no notification centre.
    if (!process.env.CI) assert.equal(r.code, 0, 'Windows did not take the notice.');
    const count = await ps(`${TOASTS}@([Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory('ArchiveSuite.Helper')).Count`);
    console.log(`     notices of the helper in the notification centre now: ${count.out.trim() || 'not known'}`);
    ok(r.code === 0 ? 'a notice was shown by Windows' : 'a notice was tried; this machine shows none');
  } else console.log(`     a notice: ${r.code === 0 ? 'taken by the system' : 'not taken by the system (no screen session?)'}`);

  // The notes of the helper are damaged, as after a fault of the disk. Nothing of the helper runs just now.
  r = await helper(['stop']);
  assert.equal(r.code, 0, `"stop" ended with ${r.code}: ${r.err}`);
  const noteFile = path.join(notes, 'notes.db');
  const damage = (): void => {
    for (const end of ['-wal', '-shm']) rmSync(noteFile + end, { force: true, maxRetries: 10, retryDelay: 300 });
    writeFileSync(noteFile, Buffer.alloc(8192, 0x5a));
  };
  damage();
  r = await helper(['stop']);
  assert.equal(r.code, 0, `"stop" ended with ${r.code} when the notes were damaged: ${r.err}`);
  assert.ok(!existsSync(`${noteFile}.damaged`), '"stop" opened the notes.');
  st = await status();
  assert.deepEqual({ connection: st.connection, kept: st.kept }, { connection: null, kept: 0 });
  assert.ok(existsSync(`${noteFile}.damaged`), 'The damaged notes were not moved aside.');
  r = await helper(['stop']);
  damage();
  ok('with damaged notes: "stop" works, "status" answers with new notes, and the damaged ones lie beside them');

  // Remove, with notes that can't be read. A file of the person's own lies beside the helper's files: in the folder
  // of its notes and in the program folder. The helper takes away what is its own, and nothing else.
  const size = WINDOWS ? statSync(path.join(program, 'Uninstall.exe')).size : 0;
  const folders = (): string[] => readdirSync(os.tmpdir()).filter((n) => /^~nsu.*\.tmp$/i.test(n));
  const foldersBefore = folders();
  const besides = [notes, program];
  for (const folder of besides) writeFileSync(path.join(folder, LETTER), 'Dear Maya,\n');
  letters = besides;
  await uninstall();
  await until('the helper\'s own files are gone, and the person\'s file is all that is left', 60, () => besides.every((folder) => existsSync(folder) && readdirSync(folder).join() === LETTER));
  for (const folder of besides) assert.equal(readFileSync(path.join(folder, LETTER), 'utf8'), 'Dear Maya,\n');
  takeLetters();
  await until('everything of the helper is gone', 60, async () => (await traces()).length === 0);
  if (WINDOWS) {
    // The uninstaller works from a copy of itself in a folder of its own in the temporary folder. Both go too.
    const copies = (): string[] =>
      folders()
        .filter((n) => !foldersBefore.includes(n))
        .filter((n) => {
          try {
            const inside = readdirSync(path.join(os.tmpdir(), n));
            return inside.length === 0 || inside.some((x) => statSync(path.join(os.tmpdir(), n, x), { throwIfNoEntry: false })?.size === size);
          } catch {
            return false;
          }
        });
    await until('the uninstaller takes its own copy out of the temporary folder', 40, () => copies().length === 0);
    const left = await withText('[Console]::Out.Write(@(Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $t }).Count)', node);
    assert.equal(left.out.trim(), '0', 'A part of the helper still runs.');
  }
  assert.deepEqual(untouched(), before);
  ok(`removed: no program, no notes, no ${WINDOWS ? 'scheduled task, no entry in the Start menu or under Installed apps' : 'launchd job, no entry in the keychain'}; a file of the person's own beside them was left alone; the archive keeps its ${messages().length} items`);
}

let failed = false;
try {
  await main();
} catch (err) {
  failed = true;
  console.error(`\nFAILED: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  page?.kill();
  for (const c of close) {
    try {
      c();
    } catch {
      // closed already
    }
  }
  close = [];
  if (existsSync(path.join(root, MARK))) {
    // Whatever happened: take the helper away again, then this test's own folder.
    await uninstall().catch((err: unknown) => console.error(`The helper could not be removed: ${String(err)}`));
    takeLetters();
    await archive?.close().catch(() => undefined);
    const left = await traces();
    if (left.length) {
      failed = true;
      console.error(`STILL ON THIS COMPUTER: ${left.join(', ')}`);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } else await archive?.close().catch(() => undefined);
}
console.log(failed ? '\nThe installed helper did NOT pass.' : `\nThe installed helper passed: ${checks} steps on ${WINDOWS ? 'Windows' : 'macOS'} ${os.release()}, and everything it installed is removed.${direct ? ` The system started the background job itself in all but ${direct} of the runs.` : ' Every run was started by the system\'s own background job.'}`);
process.exit(failed ? 1 : 0);
