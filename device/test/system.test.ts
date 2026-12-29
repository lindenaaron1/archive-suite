/**
 * What the helper asks of the system itself. The parts for Windows run only on Windows and the parts for a Mac only on
 * a Mac: they use the real protected store of the computer they run on, under names of their own, and take everything
 * away again.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { agentFile, agentPlist, ownPrograms } from '../src/mac.js';
import { readText, removeOwn } from '../src/places.js';
import { parsePlist } from '../src/plist.js';
import { macSecrets, memorySecrets, SecretsProblem, windowsSecrets } from '../src/secrets.js';
import { clearWork } from '../src/snapshot.js';
import { State } from '../src/state.js';
import { hiddenStart, taskName, taskXml, withText } from '../src/windows.js';

const folder = mkdtempSync(path.join(tmpdir(), 'archive-helper-system-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const places = { node: 'C:\\Users\\Maya & Noah\\AppData\\Local\\Programs\\Archive Suite Helper\\node.exe', script: 'C:\\Users\\Maya & Noah\\AppData\\Local\\Programs\\Archive Suite Helper\\helper.mjs', program: 'C:\\Users\\Maya & Noah\\AppData\\Local\\Programs\\Archive Suite Helper' };

describe('the background job', () => {
  it('is a scheduled task on Windows: every half hour, for this user, without a window, one run at a time', () => {
    const xml = taskXml(places, 30);
    expect(xml).toContain('<Interval>PT30M</Interval>');
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('<StartWhenAvailable>true</StartWhenAvailable>');
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
    // A name with "&" in it stays one name, and nothing in it becomes a part of the XML.
    expect(xml).toContain('<WorkingDirectory>C:\\Users\\Maya &#38; Noah\\AppData\\Local\\Programs\\Archive Suite Helper</WorkingDirectory>');
    expect(xml).toMatch(/<Command>[^<]*\\System32\\conhost\.exe<\/Command>/);
    expect(xml).toContain('<Arguments>--headless &#34;C:\\Users\\Maya &#38; Noah\\AppData\\Local\\Programs\\Archive Suite Helper\\node.exe&#34; --disable-warning=ExperimentalWarning &#34;C:\\Users\\Maya &#38; Noah\\AppData\\Local\\Programs\\Archive Suite Helper\\helper.mjs&#34; run</Arguments>');
    expect(xml).not.toMatch(/<UserId>|Password|HighestAvailable/);
    expect(hiddenStart(places, 'run').args.endsWith('helper.mjs" run')).toBe(true);
  });

  it('has a name on Windows that no other person of the same computer has', async () => {
    // Windows keeps the tasks of all its users in one list. The name holds what belongs to this user alone.
    const name = await taskName();
    expect(name.startsWith('Archive Suite Helper ')).toBe(true);
    expect(name).not.toMatch(/[\\/:*?"<>|]/);
    expect(await taskName()).toBe(name);
    if (process.platform === 'win32') {
      const whoami = execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
      const sid = /"(S-1-[0-9-]+)"/.exec(whoami)![1];
      expect(sid).toMatch(/^S-1-5-21-\d+-\d+-\d+-\d+$/);
      expect(name).toBe(`Archive Suite Helper ${sid}`);
    } else expect(name).toBe(`Archive Suite Helper ${os.userInfo().username}`);
  }, 120_000);

  it('is a job of this user for launchd on a Mac: every five minutes and at sign-in', () => {
    const mac = { node: '/Users/maya/Applications/Archive Suite Helper/node/bin/node', script: '/Users/maya/Applications/Archive Suite Helper/helper.mjs', program: '/Users/maya/Applications/Archive Suite Helper' };
    const text = agentPlist(mac, 300);
    expect(parsePlist(Buffer.from(text))).toEqual({
      Label: 'archive-suite-helper',
      ProgramArguments: [mac.node, '--disable-warning=ExperimentalWarning', mac.script, 'run'],
      WorkingDirectory: mac.program,
      StartInterval: 300,
      RunAtLoad: true,
      ProcessType: 'Background',
      LowPriorityIO: true,
      StandardOutPath: '/dev/null',
      StandardErrorPath: '/dev/null',
    });
    expect(agentFile('/Users/maya')).toBe(path.join('/Users/maya', 'Library', 'LaunchAgents', 'archive-suite-helper.plist'));
    expect(parsePlist(Buffer.from(agentPlist({ ...mac, program: '/Users/a<b>&c' }, 60)))).toMatchObject({ WorkingDirectory: '/Users/a<b>&c', StartInterval: 60 });
  });

  it('ends on a Mac only programs that are the helper\'s own copy of Node.js, not one that only names the helper\'s script', () => {
    const node = '/Users/maya/Applications/Archive Suite Helper/node/bin/node';
    // What "ps" says about the programs in whose command line the script stands: the page of the helper, a run, an
    // editor that has the script open, and another Node.js that was started with it.
    const lines = [
      `  412 ${node}`,
      ` 9731 ${node}  `,
      '  977 /System/Applications/TextEdit.app/Contents/MacOS/TextEdit',
      ' 1203 /usr/local/bin/node',
      `   55 ${node}/other`,
      'no number /Users/maya/Applications/Archive Suite Helper/node/bin/node',
      '',
    ].join('\n');
    expect(ownPrograms(lines, node)).toEqual([412, 9731]);
    expect(ownPrograms('', node)).toEqual([]);
  });
});

describe('the protected store', () => {
  const secret = 'k3y-with ✓ signs "and" \\ ünïcode $(not run) `nor this`';

  it('in memory, for the tests', async () => {
    const m = memorySecrets({ a: '1' });
    expect(await m.get('a')).toBe('1');
    await m.set('b', '2');
    await m.set('a', undefined);
    expect([...m.all]).toEqual([['b', '2']]);
    await m.clear();
    expect(m.all.size).toBe(0);
  });

  it.runIf(process.platform === 'win32')('on Windows keeps secrets encrypted by Windows for this user account, in one file', async () => {
    const file = path.join(folder, 'store', 'protected.bin');
    const s = windowsSecrets(file);
    expect(await s.get('key')).toBeUndefined();
    await s.set('key', secret);
    expect(existsSync(file)).toBe(true);
    const bytes = readFileSync(file);
    for (const plain of [secret, 'k3y-with', 'key']) {
      expect(bytes.includes(Buffer.from(plain, 'utf8'))).toBe(false);
      expect(bytes.includes(Buffer.from(plain, 'utf16le'))).toBe(false);
    }
    expect(await s.get('key')).toBe(secret);
    // A second helper object, as in the next run of the background job, reads the same.
    expect(await windowsSecrets(file).get('key')).toBe(secret);

    await s.set('password-babcdefghijkl', 'the backup password');
    expect(await s.get('password-babcdefghijkl')).toBe('the backup password');
    expect(await s.get('key')).toBe(secret);
    await s.set('key', undefined);
    expect(await s.get('key')).toBeUndefined();
    expect(await s.get('password-babcdefghijkl')).toBe('the backup password');
    await s.set('password-babcdefghijkl', undefined);
    expect(existsSync(file)).toBe(false);

    // A file that Windows can't open for this account gives an error, not a wrong secret.
    await s.set('key', secret);
    const broken = readFileSync(file);
    broken[broken.length - 5] ^= 0xff;
    writeFileSync(file, broken);
    await expect(s.get('key')).rejects.toThrow(SecretsProblem);
    // Such a store may open again (the account's old password is typed in once more), and it holds the key. A backup
    // password is not written over it: only a new key begins a new store.
    await expect(s.set('password-babcdefghijkl', 'the backup password')).rejects.toThrow(SecretsProblem);
    await expect(s.set('key', undefined)).rejects.toThrow(SecretsProblem);
    expect(readFileSync(file).equals(broken)).toBe(true);
    await s.set('key', 'a new one');
    expect(await s.get('key')).toBe('a new one');
    await s.set('password-babcdefghijkl', 'the backup password');
    expect(await s.get('key')).toBe('a new one');
    await s.clear();
    expect(existsSync(file)).toBe(false);
  }, 120_000);

  it.runIf(process.platform === 'darwin')('on a Mac keeps secrets in the keychain of this user', async () => {
    const s = macSecrets(['key', 'test-of-the-helper']);
    const before = await s.get('test-of-the-helper');
    expect(before).toBeUndefined();
    await s.set('test-of-the-helper', secret);
    expect(await s.get('test-of-the-helper')).toBe(secret);
    await s.set('test-of-the-helper', 'changed');
    expect(await macSecrets().get('test-of-the-helper')).toBe('changed');
    await s.set('test-of-the-helper', undefined);
    expect(await s.get('test-of-the-helper')).toBeUndefined();
    await expect(s.set('not a name!', 'x')).rejects.toThrow(SecretsProblem);
  }, 120_000);
});

describe('words on their way to Windows', () => {
  it.runIf(process.platform === 'win32')('arrive in Windows PowerShell sign for sign, also "’" and "ü"', async () => {
    // The script answers with the number of each sign it got, so that nothing on the way back can hide a change.
    const signs = "[Console]::Out.Write((($t.ToCharArray() | ForEach-Object { [int]$_ }) -join ','))";
    for (const text of ['Maya\u2019s iPhone', 'C:\\Users\\J\u00fcrgen\\AppData\\Local\\Programs\\Archive Suite Helper\\node.exe', 'No new backup of "Zo\u00eb\u2019s iPhone \u2713" for 2 days \u{1F4F1}', '']) {
      const r = await withText(signs, text);
      expect(r.code, text).toBe(0);
      expect(r.out.trim(), text).toBe(Array.from({ length: text.length }, (_, i) => text.charCodeAt(i)).join(','));
    }
  }, 120_000);
});

describe('the helper\'s own folder', () => {
  it('reads the name of another folder as the installer wrote it, with every letter', () => {
    const name = 'C:\\Users\\J\u00fcrgen \u0141ukasz\\Notizen f\u00fcr den Helfer';
    const file = path.join(folder, 'data-folder.txt');
    writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(name, 'utf16le')]));
    expect(readText(file)).toBe(name);
    writeFileSync(file, `\uFEFF${name}\n`, 'utf8');
    expect(readText(file).trim()).toBe(name);
    writeFileSync(file, name, 'utf8');
    expect(readText(file)).toBe(name);
  });

  it('takes away only its own files when it is removed, and the folder only if nothing else is in it', () => {
    // A folder of the person, named for the helper's notes, with a letter of their own in it.
    const own = path.join(folder, 'a folder of the person');
    const work = path.join(own, 'work');
    mkdirSync(work, { recursive: true });
    writeFileSync(path.join(own, 'letter.txt'), 'Dear Maya,');
    writeFileSync(path.join(own, 'notes.txt'), 'my own notes');
    writeFileSync(path.join(work, 'thesis.db'), 'the person\'s own work');
    new State(path.join(own, 'notes.db')).close();
    for (const name of ['helper.log', 'helper.log.1', 'protected.bin', 'running.json', 'task.xml', 'open.html', 'notes.db-wal', 'notes.db-shm']) writeFileSync(path.join(own, name), 'of the helper');
    for (const name of ['0123456789abcdef01.db', '0123456789abcdef01.db-wal', 'fedcba987654321000.db-shm']) writeFileSync(path.join(work, name), 'a copy of the helper');

    removeOwn({ data: own, work });
    expect(readdirSync(own).sort()).toEqual(['letter.txt', 'notes.txt', 'work']);
    expect(readdirSync(work)).toEqual(['thesis.db']);
    expect(readFileSync(path.join(own, 'letter.txt'), 'utf8')).toBe('Dear Maya,');

    // The usual case: a folder with nothing but the helper's files goes as a whole.
    const usual = path.join(folder, 'archive-suite-helper');
    mkdirSync(path.join(usual, 'work'), { recursive: true });
    new State(path.join(usual, 'notes.db')).close();
    writeFileSync(path.join(usual, 'helper.log'), 'of the helper');
    writeFileSync(path.join(usual, 'work', 'aaaaaaaaaaaaaaaaaa.db'), 'a copy of the helper');
    removeOwn({ data: usual, work: path.join(usual, 'work') });
    expect(existsSync(usual)).toBe(false);
    removeOwn({ data: usual, work: path.join(usual, 'work') });
  });

  it('clears only its own copies out of the work folder before a run', () => {
    const work = path.join(folder, 'named by the person', 'work');
    mkdirSync(path.join(work, 'drafts'), { recursive: true });
    writeFileSync(path.join(work, 'drafts', 'chapter 1.txt'), 'the person\'s own work');
    writeFileSync(path.join(work, 'budget.db'), 'the person\'s own work');
    writeFileSync(path.join(work, '00112233445566778f.db'), 'left by a run that the power cut');
    writeFileSync(path.join(work, '00112233445566778f.db-journal'), 'left by a run that the power cut');
    clearWork(work);
    expect(readdirSync(work).sort()).toEqual(['budget.db', 'drafts']);
    expect(readdirSync(path.join(work, 'drafts'))).toEqual(['chapter 1.txt']);
  });
});

describe('the installer for a Mac', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const frame = readFileSync(path.join(here, '..', 'installer', 'mac-install.sh'), 'utf8').replace(/\r\n/g, '\n');
  const sh = process.platform === 'win32' ? [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'sh.exe'), path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'sh.exe')].find((f) => existsSync(f)) : '/bin/sh';

  it.runIf(sh !== undefined)('takes macOS 13.5 and newer, and says plainly what an older one lacks', () => {
    // The lines of the installer that read the version, run as they stand, with a made-up answer of the system.
    const from = frame.indexOf('  SYSTEM="$(sw_vers');
    const to = frame.indexOf('\n', frame.indexOf('fail "the helper needs macOS 13.5 or newer.'));
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const script = `set -eu\nsw_vers() { printf '%s\\n' "$TRIED"; }\nfail() { printf 'no: %s\\n' "$*"; exit 1; }\n${frame.slice(from, to)}\nprintf 'yes\\n'\n`;
    const answer = (version: string): string => {
      try {
        return execFileSync(sh!, ['-c', script], { env: { ...process.env, TRIED: version }, encoding: 'utf8', timeout: 30_000 }).trim();
      } catch (err) {
        return String((err as { stdout?: string }).stdout ?? '').trim();
      }
    };
    for (const version of ['13.5', '13.5.2', '13.6.9', '13.10', '14.0', '15', '15.7.1', '26.1', '27.3']) expect(answer(version), version).toBe('yes');
    for (const version of ['13.0', '13.4', '13.4.1', '13', '12.7.6', '11.7.10', '10.15.7']) expect(answer(version), version).toBe(`no: the helper needs macOS 13.5 or newer. This Mac has ${version}.`);
    expect(answer('unknown')).toBe('no: the version of macOS could not be read (unknown).');
  }, 120_000);

  it.runIf(sh !== undefined)('is removed file by file, so that a file of the person\'s own in its folder stays', () => {
    const from = frame.indexOf('\n', frame.indexOf('<<\'END_OF_REMOVE\'')) + 1;
    const to = frame.indexOf('\nEND_OF_REMOVE\n');
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const remover = path.join(folder, 'remove.command');
    writeFileSync(remover, frame.slice(from, to) + '\n');
    /** A home folder with the helper in it as the installer lays it there. Node.js is a file that can't be started. */
    const installed = (name: string): { home: string; app: string } => {
      const home = path.join(folder, name);
      const app = path.join(home, 'Applications', 'Archive Suite Helper');
      const bundle = path.join(app, 'Archive Suite Helper.app');
      mkdirSync(path.join(app, 'node', 'bin'), { recursive: true });
      mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
      mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
      for (const file of ['helper.mjs', 'NOTICES.txt', 'LICENSE.txt', 'LICENSE-Node.js.txt', 'Remove Archive Suite Helper.command', '.DS_Store', path.join('node', 'bin', 'node'), path.join('Archive Suite Helper.app', '.DS_Store'), path.join('Archive Suite Helper.app', 'Contents', 'Info.plist'), path.join('Archive Suite Helper.app', 'Contents', 'MacOS', 'open-helper')]) {
        writeFileSync(path.join(app, file), 'of the helper');
        chmodSync(path.join(app, file), 0o644);
      }
      writeFileSync(path.join(home, 'Library', 'LaunchAgents', 'archive-suite-helper.plist'), 'of the helper');
      return { home, app };
    };
    const remove = (home: string): string => execFileSync(sh!, [remover], { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 60_000 });

    const mixed = installed('home with a letter');
    writeFileSync(path.join(mixed.app, 'a letter of my own.txt'), 'Dear Maya,');
    mkdirSync(path.join(mixed.app, 'node', 'my own'));
    writeFileSync(path.join(mixed.app, 'node', 'my own', 'notes.txt'), 'my own notes');
    const said = remove(mixed.home);
    expect(readdirSync(mixed.app).sort()).toEqual(['a letter of my own.txt', 'node']);
    expect(readdirSync(path.join(mixed.app, 'node'))).toEqual(['my own']);
    expect(readFileSync(path.join(mixed.app, 'a letter of my own.txt'), 'utf8')).toBe('Dear Maya,');
    expect(readFileSync(path.join(mixed.app, 'node', 'my own', 'notes.txt'), 'utf8')).toBe('my own notes');
    expect(existsSync(path.join(mixed.home, 'Library', 'LaunchAgents', 'archive-suite-helper.plist'))).toBe(false);
    expect(said).toContain('Its folder holds files that are not the helper\'s, so they were left where they are:');

    // The usual case: nothing but the helper's files, and the folder goes with them.
    const usual = installed('home as usual');
    expect(remove(usual.home)).toContain('Archive Suite Helper is removed. What is in your archive stays there.');
    expect(existsSync(usual.app)).toBe(false);
    expect(existsSync(path.join(usual.home, 'Applications'))).toBe(true);
  }, 120_000);

  it('brings the licence of the helper and says how to end the right it was given', () => {
    expect(frame).toContain('cat > "$APP/LICENSE.txt" <<\'END_OF_LICENCE\'\n@LICENCE@\nEND_OF_LICENCE\n');
    expect(frame).toContain('under the MIT licence (LICENSE.txt)');
    expect(frame).toMatch(/If \\"node\\" stands in the list there, select it and click the Remove button \(-\)\./);
  });
});

describe('the commands of the helper when its notes can\'t be used', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  /** Starts the helper as a program, with a folder of its own for its notes and a home folder in which nothing of Apple's lies. */
  const helper = (data: string, command: string) => {
    const home = path.join(folder, 'home of nobody');
    mkdirSync(home, { recursive: true });
    return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.join(here, '..', 'src', 'main.ts'), command], {
      cwd: path.join(here, '..', '..'),
      env: { ...process.env, ARCHIVE_SUITE_HELPER_DATA: data, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') },
      encoding: 'utf8',
      timeout: 120_000,
    });
  };

  it('"status" answers when the notes are damaged: they are moved aside, and new ones begin', () => {
    const data = path.join(folder, 'damaged notes');
    mkdirSync(data, { recursive: true });
    const before = new State(path.join(data, 'notes.db'));
    before.set('connection', { address: 'https://archive.example.com', device: 'dev_made_up' });
    before.close();
    for (const end of ['-wal', '-shm']) rmSync(path.join(data, `notes.db${end}`), { force: true });
    const damaged = Buffer.concat([readFileSync(path.join(data, 'notes.db')).subarray(0, 100), Buffer.alloc(8092, 0x5a)]);
    writeFileSync(path.join(data, 'notes.db'), damaged);

    const r = helper(data, 'status');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ connection: null, running: false, status: null, kept: 0, backups: [] });
    expect(readFileSync(path.join(data, 'notes.db.damaged')).equals(damaged)).toBe(true);
    expect(readFileSync(path.join(data, 'helper.log'), 'utf8')).toContain('"event":"notes-lost"');
    // The new notes remember what happened, until a line is pasted.
    const after = new State(path.join(data, 'notes.db'));
    expect(after.get('lostNotes')).toBe(true);
    after.close();
    expect(helper(data, 'status').status).toBe(0);
    // All of it is the helper's own, and goes when the helper is removed.
    removeOwn({ data, work: path.join(data, 'work') });
    expect(existsSync(data)).toBe(false);
  }, 240_000);

  it('says in one sentence that the notes can\'t be opened, when they can\'t be moved aside either', () => {
    const data = path.join(folder, 'notes that are a folder');
    mkdirSync(path.join(data, 'notes.db', 'something of the person'), { recursive: true });
    const r = helper(data, 'status');
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('The helper can\'t open its notes. Restart this computer and try again. If it stays so, remove Archive Suite Helper and install it again.\n');
    expect(statSync(path.join(data, 'notes.db', 'something of the person')).isDirectory()).toBe(true);
    expect(readFileSync(path.join(data, 'helper.log'), 'utf8')).toContain('"event":"notes-not-opened"');
  }, 120_000);
});
