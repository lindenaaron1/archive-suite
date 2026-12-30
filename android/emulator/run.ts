/**
 * The app on a real Android, against the real program in its local mode. Needs a running emulator and the two debug files:
 *   npx tsx android/emulator/run.ts <folder with app-debug.apk and app-debug-androidTest.apk>
 * All messages are made up. GitHub runs this in .github/workflows/android.yml.
 *
 * The archive runs inside this program, and the phone talks to it while a command for the phone is going on. So no command
 * here may hold the program up: every one of them is waited for with `await`.
 *
 * The phone reaches the archive through a small door of this program, which writes down every request and can make the
 * archive slow to answer, as over a weak mobile connection.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Item } from '../../core/item.js';
import { startLocal } from '../../core/local/server.js';

const APP = 'io.github.lindenaaron1.archivesuite';
const TEST = `${APP}.test`;
const PORT = 4630;
const DOOR = 4631;
const MINUTE = 60_000;
/** So many older texts that copying them takes longer than a person needs to press Disconnect. */
const BULK = 1000;
/** How long the archive lets the phone wait for each answer to messages while it is slow. */
const SLOW = 4000;
const NOT_AS_PLANNED = 'NOT AS PLANNED';
const folder = path.resolve(process.argv[2] ?? 'android/build/out');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Ran { readonly code: number; readonly out: string }
/** Runs adb beside this program. Never throws: who calls decides whether a failure matters. */
const tried = (args: string[], minutes = 5): Promise<Ran> =>
  new Promise((resolve) => {
    execFile('adb', args, { encoding: 'utf8', timeout: minutes * MINUTE, maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}` });
    });
  });
async function adb(...args: string[]): Promise<string> {
  const r = await tried(args);
  if (r.code !== 0) throw new Error(`adb ${args.join(' ')} failed (${r.code}):\n${r.out.slice(-2000)}`);
  return r.out;
}
const shell = (...args: string[]): Promise<string> => adb('shell', ...args);
/** A command that adb may not give on every Android. On an emulator adb can also give it as the system's own user. */
async function shellOrRoot(...args: string[]): Promise<void> {
  const r = await tried(['shell', ...args]);
  if (r.code === 0) return;
  const root = await tried(['shell', 'su', '0', ...args]);
  if (root.code !== 0) throw new Error(`adb shell ${args.join(' ')} failed (${r.code}), and as root too (${root.code}):\n${r.out.slice(-1000)}\n${root.out.slice(-1000)}`);
  console.log(`   this Android takes "${args.join(' ')}" from root only`);
}
const step = (text: string) => console.log(`\n== ${new Date().toISOString().slice(11, 19)} ${text}`);
const check = (ok: boolean, text: string) => {
  if (!ok) throw new Error(`Not true: ${text}`);
  console.log(`   ok: ${text}`);
};

function apk(name: string): string {
  const find = (dir: string): string | undefined => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        const inside = find(p);
        if (inside) return inside;
      } else if (e.name === name) return p;
    }
    return undefined;
  };
  const found = existsSync(folder) ? find(folder) : undefined;
  if (!found) throw new Error(`${name} is not in ${folder}. Build it first: node android/build.mjs`);
  return found;
}

/**
 * Runs one part of the test on the phone, inside the app. When such a part ends, Android stops the app completely, as
 * "Force stop" does: after it the app has to be opened again (`open`), or nothing of it runs any more.
 */
async function onPhone(test: string, args: Record<string, string> = {}): Promise<void> {
  const extra = Object.entries(args).flatMap(([k, v]) => ['-e', k, v]);
  const r = await tried(['shell', 'am', 'instrument', '-w', '-r', '-e', 'class', `${APP}.${test}`, ...extra, `${TEST}/androidx.test.runner.AndroidJUnitRunner`], 15);
  if (!/^OK \(\d+ tests?\)/m.test(r.out)) throw new Error(`${test} failed on the phone:\n${r.out}`);
  // What the part itself says it could not do as on a phone.
  for (const l of new Set(r.out.split('\n').filter((x) => x.includes(NOT_AS_PLANNED)))) console.log(`   ${l.slice(l.indexOf(NOT_AS_PLANNED)).trim()}`);
  console.log(`   ok: ${test}`);
}

/** Lets a part of the test write into the message store. Without this Android refuses it. The app itself never may. */
async function writing(who: string, f: () => Promise<void>): Promise<void> {
  await shell('appops', 'set', who, 'WRITE_SMS', 'allow');
  // Since Android 17 only a program with this right may begin a new talk, as the phone's own messages app does. Older
  // versions don't know the right.
  const more = (await tried(['shell', 'appops', 'set', who, 'READ_RESTRICTED_MESSAGES', 'allow'])).code === 0;
  try {
    await f();
  } finally {
    await tried(['shell', 'appops', 'set', who, 'WRITE_SMS', 'default']);
    if (more) await tried(['shell', 'appops', 'set', who, 'READ_RESTRICTED_MESSAGES', 'default']);
  }
}

/** A person opens the app and goes back to the home screen. From then on the app lives by itself. */
async function open(): Promise<void> {
  await shell('am', 'start', '-n', `${APP}/.MainActivity`);
  await sleep(4000);
  await shell('input', 'keyevent', 'KEYCODE_HOME');
}

async function started(): Promise<void> {
  await tried(['wait-for-device'], 10);
  for (let i = 0; i < 180; i++) {
    const r = await tried(['shell', 'getprop', 'sys.boot_completed'], 1);
    if (r.out.trim() === '1') {
      // Android says that it has started long before its own screens answer.
      await sleep(30_000);
      return;
    }
    await sleep(2000);
  }
  throw new Error('The phone did not start.');
}

const work = mkdtempSync(path.join(tmpdir(), 'archive-suite-phone-'));
const logs: string[] = [];
const local = await startLocal({ folder: work, port: PORT, password: 'a made-up password', hosts: [`10.0.2.2:${DOOR}`], address: `http://10.0.2.2:${DOOR}`, log: (l) => void logs.push(JSON.stringify(l)) });

interface Asked { readonly at: number; readonly device?: string; readonly path: string }
/** Every request of the phone, with the moment it came. */
const asked: Asked[] = [];
let slow = false;
const door = createServer((req, res) => {
  const device = req.headers['x-archive-device'];
  asked.push({ at: Date.now(), device: typeof device === 'string' ? device : undefined, path: req.url ?? '' });
  const pass = () => {
    const out = request({ host: '127.0.0.1', port: PORT, method: req.method, path: req.url, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    out.on('error', () => res.destroy());
    req.on('error', () => out.destroy());
    res.on('error', () => out.destroy());
    req.pipe(out);
  };
  if (slow && req.method === 'POST' && req.url === '/device/v1/items') setTimeout(pass, SLOW);
  else pass();
});
await new Promise<void>((done) => door.listen(DOOR, '127.0.0.1', done));

/** Items are written once: what was read stays read. */
const read = new Map<string, Item>();
async function items(): Promise<Item[]> {
  let after: string | undefined;
  do {
    const page = await local.deps.archive.list('items/', { after });
    for (const f of page.files) if (f.key.endsWith('/item.json') && !read.has(f.key)) read.set(f.key, JSON.parse(Buffer.from((await local.deps.archive.read(f.key))!).toString('utf8')) as Item);
    after = page.next;
  } while (after);
  return [...read.values()];
}
const bulk = (list: Item[]) => list.filter((i) => (i.text ?? '').startsWith('Bulk text '));
async function arrives(text: string, minutes: number): Promise<Item> {
  const began = Date.now();
  while (Date.now() - began < minutes * MINUTE) {
    const found = (await items()).filter((i) => i.text === text);
    if (found.length) {
      check(found.length === 1, `"${text}" is in the archive once, after ${Math.round((Date.now() - began) / 1000)} s`);
      return found[0];
    }
    await sleep(2000);
  }
  throw new Error(`"${text}" did not arrive in ${minutes} minutes. In the archive: ${(await items()).map((i) => i.text ?? i.title).join(' | ')}`);
}
/** The many older texts: all of them, and each one once. */
async function allOfTheBulk(minutes: number): Promise<void> {
  const began = Date.now();
  let there = 0;
  while (Date.now() - began < minutes * MINUTE) {
    const found = bulk(await items());
    there = found.length;
    if (there >= BULK) {
      check(there === BULK && new Set(found.map((i) => i.text)).size === BULK, `all ${BULK} older texts are in the archive, each one once, after ${Math.round((Date.now() - began) / 1000)} s`);
      return;
    }
    await sleep(3000);
  }
  throw new Error(`Only ${there} of ${BULK} older texts arrived in ${minutes} minutes.`);
}
const picture = (size: number) => createHash('sha256').update(Uint8Array.from({ length: size }, (_, i) => (i * 31) % 251)).digest('hex');
/** A text that comes over the made-up mobile network, exactly as on a phone. */
const text = (from: string, words: string) => adb('emu', 'sms', 'send', from, words);

/**
 * A picture message is written into the phone's store while the app lives, by the test's own small program and not inside
 * the app. So the app has to notice it by itself, as on a phone. If this Android doesn't let the test do that, the message
 * is written inside the app, which stops the app, and the app is opened again.
 */
async function newPicture(): Promise<void> {
  const r = await tried(['shell', 'am', 'broadcast', '--include-stopped-packages', '-n', `${TEST}/${APP}.Writer`]);
  if (r.code === 0 && /result=1\b/.test(r.out)) {
    if (r.out.includes('without a talk')) console.log(`   ${NOT_AS_PLANNED}: this Android gives the test no talk for its picture message, so the message names none`);
    console.log('   ok: a picture message was written while the app lives');
    return;
  }
  console.log(`   ${NOT_AS_PLANNED}: the picture message could not be written beside the app, so it is written inside it and the app is opened again. Android said:\n${r.out.trim()}`);
  await writing(APP, () => onPhone('Messages#newPicture'));
  await open();
}

/** What Android wrote down, without the lines of the test's own tool, which are most of it and say nothing. */
async function phoneLog(): Promise<string> {
  // Also what the part of Android says that keeps the messages: it writes into a log of its own.
  const r = await tried(['logcat', '-b', 'all', '-d'], 2);
  const ours = /ArchiveSuite|archivesuite|CopyWorker/;
  const told = /AndroidRuntime|ANR in|Force stopping|ForegroundService|not responding|SmsProvider|MmsProvider|TelephonyProvider|getOrCreateThreadId|Permission Denial|SecurityException|SQLite|MessagingReadRestriction|START u0|wm_set_resumed_activity|wm_task_to_front/;
  const lines = r.out.split('\n').filter((l) => !l.includes(' UiDevice: ') && (ours.test(l) || told.test(l)));
  return lines.slice(-700).join('\n');
}

/** The words on the phone's screen at this moment. */
async function screen(): Promise<string> {
  const r = await tried(['exec-out', 'uiautomator', 'dump', '/dev/tty'], 1);
  return [...r.out.matchAll(/ text="([^"]+)"/g)].map((m) => m[1]).join(' | ');
}

let failed = false;
try {
  const signedIn = (await (await fetch(`http://127.0.0.1:${PORT}/api/local/signin`, { method: 'POST', body: JSON.stringify({ password: 'a made-up password' }) })).json()) as { token: string };
  /** What "Add a phone" on the web page does. */
  const addPhone = async (name: string): Promise<{ device: { id: string }; line: string }> => {
    const added = await fetch(`http://127.0.0.1:${PORT}/api/devices`, { method: 'POST', headers: { authorization: `Bearer ${signedIn.token}` }, body: JSON.stringify({ type: 'android', name, allowed: true }) });
    if (!added.ok) throw new Error(`The archive did not add a phone (${added.status}): ${await added.text()}`);
    return (await added.json()) as { device: { id: string }; line: string };
  };
  const noted = async () => (await items()).some((i) => /^Messages with \+?1?5555550103 are left out from now on$/.test(i.title ?? ''));
  const first = await addPhone('Emulator');

  step('Install, with older messages on the phone');
  await started();
  console.log(`   Android ${(await shell('getprop', 'ro.build.version.release')).trim()}, API ${(await shell('getprop', 'ro.build.version.sdk')).trim()}`);
  // Room enough for the whole log of a part: a phone writes thousands of lines in a few seconds.
  await tried(['logcat', '-G', '16M']);
  await tried(['uninstall', APP]);
  await tried(['uninstall', TEST]);
  await adb('install', '-r', '-t', apk('app-debug.apk'));
  await adb('install', '-r', '-t', apk('app-debug-androidTest.apk'));
  await shell('pm', 'grant', APP, 'android.permission.READ_SMS');
  await writing(APP, () => onPhone('Messages#older', { bulk: String(BULK) }));
  // The person has to be asked, as on a phone.
  await shell('pm', 'revoke', APP, 'android.permission.READ_SMS');

  step('First steps, with a number left out. The archive is slow to answer');
  slow = true;
  await onPhone('FirstSteps#setUp', { line: first.line });

  step('Disconnect while the older messages are being copied');
  // The end of the part before has stopped the app in the middle of its work. This part opens it again, as a person does.
  await onPhone('FirstSteps#disconnect');
  const disconnected = Date.now();
  const before = asked.filter((a) => a.device === first.device.id);
  check(before.length > 0, 'the phone had talked to the archive');
  // The part waits 20 seconds on the phone after the button, with the app alive.
  const last = Math.max(...asked.map((a) => a.at));
  check(last < disconnected - 12_000, `after Disconnect the phone asked the archive for nothing more (its last request came ${Math.round((disconnected - last) / 1000)} s before the end of the wait)`);
  const there = bulk(await items()).length;
  if (there < BULK) console.log(`   ok: ${there} of ${BULK} older texts were in the archive when the phone was disconnected`);
  else console.log(`   ${NOT_AS_PLANNED}: all older texts were copied before Disconnect could be pressed`);
  // A new phone starts with the numbers that are left out on the other phones, if the archive has heard of them.
  if (!(await noted())) console.log(`   ${NOT_AS_PLANNED}: the archive had not heard of the left-out number before the phone was disconnected`);

  step('Connect again, with a new code of the archive');
  slow = false;
  // Under the same name. Where a phone doesn't know its own number, the archive files its messages under that name, and
  // what the first connection brought has to count as known.
  const second = await addPhone('Emulator');
  await onPhone('FirstSteps#connectAgain', { line: second.line });
  // The end of that part has stopped the app. A person who has been through the first steps has it open.
  await open();
  await arrives('Older text received', 4);
  await arrives('Older text sent', 1);
  const old = await arrives('Older picture', 1);
  check(old.files.some((f) => f.sha256 === picture(90_000)), 'its picture is the same, byte for byte');
  await arrives('Older group', 1);
  await allOfTheBulk(10);
  check(await noted(), 'the archive notes that a number is left out');
  check((await shell('dumpsys', 'notification', '--noredact')).includes('Archiving is on'), 'the steady notice is there');

  step('New messages. Nobody opens the app from here on');
  await text('+15555550101', 'New text received');
  await arrives('New text received', 4);
  // The test's own small program may look for the talk of its message and write it. The app gets no such right.
  await tried(['shell', 'pm', 'grant', TEST, 'android.permission.READ_SMS']);
  await writing(TEST, newPicture);
  const fresh = await arrives('New picture', 5);
  check(fresh.files.some((f) => f.sha256 === picture(700_000)), `its large picture is the same, byte for byte (the archive has ${fresh.files.map((f) => `${f.name}: ${f.size} bytes`).join(', ')})`);
  await text('+15555550103', 'Left out new');

  step('No connection, and a restart of the phone while a message waits. The app is not opened again');
  await shellOrRoot('svc', 'wifi', 'disable');
  await shellOrRoot('svc', 'data', 'disable');
  await sleep(5000);
  await text('+15555550101', 'Written without connection');
  await sleep(45_000);
  const waits = async () => !(await items()).some((i) => i.text === 'Written without connection');
  check(await waits(), 'nothing arrives without a connection');
  await adb('reboot');
  await sleep(10_000);
  await started();
  if (await waits()) console.log('   ok: the message still waits on the phone after the restart');
  else console.log(`   ${NOT_AS_PLANNED}: this Android had its connection back after the restart, so the message did not wait any longer`);
  await shellOrRoot('svc', 'data', 'enable');
  await shellOrRoot('svc', 'wifi', 'enable');
  await arrives('Written without connection', 18);

  step('A new message after the restart');
  await text('+15555550101', 'After the restart');
  await arrives('After the restart', 18);

  step('At the end');
  const all = await items();
  check(!all.some((i) => (i.text ?? '').startsWith('Left out')), 'no message of the left-out number is in the archive');
  // The archive would leave such a message out too. So the proof that the phone kept it is that the archive never had to.
  const took = logs.map((l) => JSON.parse(l) as { event?: string; device?: string; leftOut?: number }).filter((l) => l.event === 'device-items');
  check(took.some((l) => l.device === second.device.id) && took.every((l) => l.leftOut === 0), 'the phone itself kept the messages of the left-out number: the archive had none to leave out');
  check(all.filter((i) => i.kind === 'message').length === 8 + BULK, 'every message is there once');
  check(asked.filter((a) => a.device === first.device.id).length === before.length, 'the connection that was taken off the phone was never used again');
  const device = (await local.deps.table.query('DEVICES')).rows.find((r) => (r as { id?: string }).id === second.device.id) as { report?: { version?: string } } | undefined;
  check(device?.report?.version === '1.1.0', 'the phone has sent its report');
  await onPhone('Messages#allStillThere', { sms: String(7 + BULK), mms: '3' });
  const log = (await adb('logcat', '-d', '-v', 'uid')).split('\n').filter((l) => l.includes('ArchiveSuite') || l.includes(APP)).join('\n') + logs.join('\n');
  for (const words of ['Older text', 'Older picture', 'Bulk text', 'New text', 'New picture', 'Left out', 'Written without', 'After the restart', '5555550101']) check(!log.includes(words), `no "${words}" in the log`);
  console.log('\nAll steps on the phone passed.');
} catch (err) {
  failed = true;
  console.error(err);
  console.error(`\nOn the screen: ${await screen()}`);
  console.error(`\nThe phone's log:\n${await phoneLog()}`);
  console.error(`\nThe archive's log:\n${logs.slice(-40).join('\n')}`);
} finally {
  door.close();
  door.closeAllConnections();
  await local.close();
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
