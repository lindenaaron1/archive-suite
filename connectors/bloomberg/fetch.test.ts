/** The ready programs for the firm's computer, run for real against a made-up SFTP server. A stand-in takes the place of the AWS CLI. */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newKeyPair, startFakeSftp, type FakeSftp } from '../../core/fake-sftp.js';

const HERE = path.join('connectors', 'bloomberg');
const windows = process.platform === 'win32';
// Windows itself may have a bash that starts a Linux beside it; only the one that comes with Git is meant here.
const SH = windows ? ['C:/Program Files/Git/usr/bin/sh.exe'].find(existsSync) : '/bin/sh';
const hasSftp = windows ? existsSync('C:/Program Files/Git/usr/bin/sftp.exe') : spawnSync('sh', ['-c', 'command -v sftp']).status === 0;
const PS = windows && existsSync('C:/Windows/System32/OpenSSH/sftp.exe') ? 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe' : undefined;

/** Copies into a folder instead of to S3, and refuses while the file "down" is there. */
const STAND_IN = `import { copyFileSync, existsSync, appendFileSync } from 'node:fs';
const here = new URL('.', import.meta.url);
const [a, b, from, to, ...more] = process.argv.slice(2);
appendFileSync(new URL('calls.txt', here), JSON.stringify([a, b, to, ...more]) + '\\n');
if (existsSync(new URL('down', here))) {
  console.error('\\nupload failed: made-up words of the AWS CLI');
  process.exit(1);
}
copyFileSync(from, new URL('s3/' + to.split('/').pop(), here));
`;

const withoutAws = () => Object.fromEntries(Object.entries(process.env).filter(([n]) => !/^AWS_/i.test(n)));

let server: FakeSftp;
let root: string;
const pair = newKeyPair();
const put = (name: string, data: string) => void server.files.set(`/out/${name}`, { data: Buffer.from(data), modified: new Date('2026-03-02T08:00:00Z') });

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'archive feed '));
  server = await startFakeSftp({ user: 'firm123', publicKey: pair.public });
});
afterAll(async () => {
  await server?.close();
  rmSync(root, { recursive: true, force: true });
});

const kinds = [
  { name: 'fetch.sh', runs: Boolean(SH) && hasSftp, start: (settings: string) => [SH!, path.join(HERE, 'fetch.sh'), settings], sftp: '', copy: 'copy.sh' },
  { name: 'fetch.ps1', runs: Boolean(PS), start: (settings: string) => [PS!, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'fetch.ps1'), settings], sftp: 'C:/Windows/System32/OpenSSH/sftp.exe', copy: 'copy.cmd' },
];
for (const k of kinds) {
  describe.skipIf(!k.runs)(k.name, () => {
    const place = () => {
      const dir = path.join(root, k.name);
      mkdirSync(path.join(dir, 's3'), { recursive: true });
      writeFileSync(path.join(dir, 'copy.mjs'), STAND_IN);
      writeFileSync(path.join(dir, 'copy.cmd'), `@"${process.execPath}" "%~dp0copy.mjs" %*\r\n`);
      writeFileSync(path.join(dir, 'copy.sh'), `#!/bin/sh\nexec "${process.execPath.replace(/\\/g, '/')}" "$(dirname "$0")/copy.mjs" "$@"\n`);
      chmodSync(path.join(dir, 'copy.sh'), 0o700);
      writeFileSync(path.join(dir, 'key'), pair.private, { mode: 0o600 });
      const at = (f: string) => path.join(dir, f).replace(/\\/g, '/');
      const settings = path.join(dir, 'made up.settings.txt');
      const write = (more: Readonly<Record<string, string>> = {}) =>
        writeFileSync(settings, `# made up\r\n${Object.entries({ server: '127.0.0.1', port: String(server.port), user: 'firm123', key: at('key'), folder: '/out', to: 's3://made-up-bucket/intake/abc/', profile: 'archive-feed', copy: at(k.copy), ...(k.sftp ? { sftp: k.sftp } : {}), ...more }).map(([n, v]) => `${n}=${v}`).join('\r\n')}\r\n`);
      write();
      const run = () =>
        new Promise<{ code: number | null; out: string }>((resolve, reject) => {
          const [program, ...rest] = k.start(settings);
          // Nothing of a sign-in for AWS gets through, and no settings of the person at this computer.
          const env = { ...withoutAws(), HOME: dir, USERPROFILE: dir, LOCALAPPDATA: path.join(dir, 'local'), APPDATA: path.join(dir, 'roaming'), ...(windows && k.copy === 'copy.sh' ? { PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH}` } : {}) };
          const p = spawn(program, rest, { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 50_000 });
          let out = '';
          p.stdout.on('data', (d) => (out += d));
          p.stderr.on('data', (d) => (out += d));
          p.on('error', reject);
          p.on('close', (code) => resolve({ code, out }));
        });
      return { dir, run, write, log: () => readFileSync(path.join(dir, 'made up.settings.work', 'log.txt'), 'utf8'), copied: () => readdirSync(path.join(dir, 's3')).sort(), calls: () => readFileSync(path.join(dir, 'calls.txt'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) };
    };

    it('fetches what is new, copies it into the folder, and takes a file again only if it changed or failed', { timeout: 120_000 }, async () => {
      server.files.clear();
      put('f123.ib19.260302.xml.gpg', 'made-up locked chats');
      put('f123.msg.260302.xml.gpg', 'made-up locked mail');
      put('with space $(x).gpg', 'odd');
      const p = place();
      const first = await p.run();
      // One file can't be fetched: the run ends as a failed one, so that somebody looks.
      expect(first, first.out).toMatchObject({ code: 1 });
      expect(first.out).toContain('2 files copied into the archive.');
      expect(first.out).toContain('Not fetched, because the name holds blanks or special signs: with space $(x).gpg.');
      expect(await p.run()).toMatchObject({ code: 1, out: expect.stringContaining('Nothing new.') });
      server.files.delete('/out/with space $(x).gpg');
      expect(p.copied()).toEqual(['f123.ib19.260302.xml.gpg', 'f123.msg.260302.xml.gpg']);
      expect(readFileSync(path.join(p.dir, 's3', 'f123.msg.260302.xml.gpg'), 'utf8')).toBe('made-up locked mail');
      expect(p.calls()[0]).toEqual(['s3', 'cp', 's3://made-up-bucket/intake/abc/f123.ib19.260302.xml.gpg', '--only-show-errors', '--profile', 'archive-feed']);

      expect(await p.run()).toMatchObject({ code: 0, out: expect.stringContaining('Nothing new.') });
      expect(p.calls()).toHaveLength(2);

      // The archive can't be reached: the file isn't done, and the next run brings it.
      put('f123.ib19.260303.xml.gpg', 'made-up, the next day');
      writeFileSync(path.join(p.dir, 'down'), '');
      expect(await p.run()).toMatchObject({ code: 1, out: expect.stringContaining('could not be copied') });
      expect(p.log(), 'what the AWS CLI itself says').toMatch(/^ {4}aws: upload failed: made-up words of the AWS CLI\r?$/m);
      rmSync(path.join(p.dir, 'down'));
      put('f123.msg.260302.xml.gpg', 'made-up locked mail, corrected');
      expect(await p.run()).toMatchObject({ code: 0, out: expect.stringContaining('2 files copied') });
      expect(readFileSync(path.join(p.dir, 's3', 'f123.msg.260302.xml.gpg'), 'utf8')).toContain('corrected');
      expect(server.files.size, 'nothing is changed on the server').toBe(3);
      expect(readdirSync(path.join(p.dir, 'made up.settings.work', 'in'))).toEqual([]);
    });

    it('says plainly what is wrong with the settings or the sign-in', { timeout: 120_000 }, async () => {
      server.files.clear();
      const p = place();
      p.write({ to: 's3://made-up-bucket/intake/abc' });
      expect(await p.run()).toMatchObject({ code: 1, out: expect.stringContaining('to end with a slash') });
      p.write({ copy: 'no-such-aws' });
      expect(await p.run()).toMatchObject({ code: 1, out: expect.stringContaining('The AWS CLI was not found: no-such-aws. Install it.') });
      expect(p.log()).toContain('The AWS CLI was not found');
      p.write({ sftp: 'no-such-sftp' });
      expect(await p.run()).toMatchObject({ code: 1, out: expect.stringContaining('sftp was not found: no-such-sftp.') });
      p.write({ user: 'somebody-else' });
      expect(await p.run()).toMatchObject({ code: 1, out: expect.stringContaining('The list of files could not be fetched.') });
      expect(p.log(), 'what sftp itself says').toMatch(/sftp: .*Permission denied/);
    });

    it('takes a corrected file with the same name and the same size', { timeout: 120_000 }, async () => {
      server.files.clear();
      put('f123.ib19.260305.xml.gpg', 'one');
      const p = place();
      expect(await p.run()).toMatchObject({ code: 0 });
      server.files.set('/out/f123.ib19.260305.xml.gpg', { data: Buffer.from('two'), modified: new Date('2026-03-06T09:30:00Z') });
      expect(await p.run()).toMatchObject({ code: 0, out: expect.stringContaining('1 files copied') });
      expect(readFileSync(path.join(p.dir, 's3', 'f123.ib19.260305.xml.gpg'), 'utf8')).toBe('two');
      expect(await p.run()).toMatchObject({ code: 0, out: expect.stringContaining('Nothing new.') });
    });

    it('takes settings with blanks around the names and values', { timeout: 120_000 }, async () => {
      server.files.clear();
      put('f123.ib19.260306.xml.gpg', 'blanks');
      const p = place();
      const file = path.join(p.dir, 'made up.settings.txt');
      writeFileSync(file, readFileSync(file, 'utf8').replace(/^(\w+)=(.*)$/gm, ' $1 =  $2 \t'));
      expect(await p.run()).toMatchObject({ code: 0, out: expect.stringContaining('1 files copied') });
    });

    it('goes on after a run that was cut off', { timeout: 120_000 }, async () => {
      server.files.clear();
      const p = place();
      const work = path.join(p.dir, 'made up.settings.work');
      mkdirSync(work, { recursive: true });
      writeFileSync(path.join(work, 'lock'), '999999\n');
      expect(await p.run()).toMatchObject({ code: 0, out: expect.stringContaining('Nothing new.') });
    });

    it.skipIf(k.name !== 'fetch.sh')('takes a lock over whose number belongs to another program by now, also where ps can\'t be asked', { timeout: 120_000 }, async () => {
      server.files.clear();
      const p = place();
      const work = path.join(p.dir, 'made up.settings.work');
      mkdirSync(work, { recursive: true });
      // A ps that knows none of these words, as in small systems.
      mkdirSync(path.join(p.dir, 'small'), { recursive: true });
      writeFileSync(path.join(p.dir, 'small', 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
      const at = (f: string) => path.join(p.dir, f).replace(/\\/g, '/');
      const other = path.join(p.dir, 'other.sh');
      writeFileSync(other, `PATH="$(cd "$(dirname "$0")/small" && pwd):$PATH"\nexport PATH\nsleep 60 &\necho "$!" > "${at('made up.settings.work/lock')}"\nsh "${path.resolve(HERE, 'fetch.sh').replace(/\\/g, '/')}" "${at('made up.settings.txt')}"\ncode=$?\nkill "$!"\nexit $code\n`);
      const r = spawn(SH!, [at('other.sh')], { env: { ...withoutAws(), HOME: p.dir, ...(windows ? { PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH}` } : {}) }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 50_000 });
      let out = '';
      r.stdout.on('data', (d) => (out += d));
      r.stderr.on('data', (d) => (out += d));
      const code = await new Promise((resolve) => r.on('close', resolve));
      expect({ code, out }).toMatchObject({ code: 0, out: expect.stringContaining('Nothing new.') });
    });

    it('says it when the server shows another key than before', { timeout: 120_000 }, async () => {
      const p = place();
      expect((await p.run()).code).toBe(0);
      // Another server at the same address: the remembered key is exchanged for a wrong one.
      const known = path.join(p.dir, 'made up.settings.work', 'known_hosts');
      const foreign = newKeyPair().public.split(' ');
      const [host] = readFileSync(known, 'utf8').split(' ');
      writeFileSync(known, `${host} ${foreign[0]} ${foreign[1]}\n`);
      const r = await p.run();
      expect(r, r.out).toMatchObject({ code: 1, out: expect.stringContaining('The server shows another key than on the first visit.') });
      rmSync(known);
      expect((await p.run()).code).toBe(0);
    });

    it.skipIf(!windows || k.name !== 'fetch.ps1')('says how to close the key when others can read it', { timeout: 120_000 }, async () => {
      server.files.clear();
      const p = place();
      const key = path.join(p.dir, 'key');
      const icacls = (...args: string[]) => expect(spawnSync('C:/Windows/System32/icacls.exe', [key, ...args]).status).toBe(0);
      // "Users", as in a folder right below C:\\.
      icacls('/grant', '*S-1-5-32-545:R');
      const r = await p.run();
      expect(r, r.out).toMatchObject({ code: 1, out: expect.stringContaining('Other users of this computer can read the SSH key') });
      const line = /start the program again: (icacls .*)/.exec(r.out)![1].trim();
      expect(line).toContain('/inheritance:r /grant:r "%USERNAME%:R"');
      const bat = path.join(p.dir, 'repair.cmd');
      writeFileSync(bat, `@${line}\r\n`);
      const done = spawnSync('C:\\Windows\\System32\\cmd.exe', ['/d', '/c', '.\\repair.cmd'], { cwd: p.dir, encoding: 'utf8' });
      expect(done.status, done.stdout + done.stderr).toBe(0);
      expect(await p.run()).toMatchObject({ code: 0 });
      icacls('/reset');
    });
  });
}

describe('the right of the access key', () => {
  it('is to write into the folder of one connection, and nothing else', () => {
    const policy = JSON.parse(readFileSync(path.join(HERE, 'folder-only.policy.json'), 'utf8')) as { Statement: unknown[] };
    expect(policy.Statement).toEqual([{ Sid: expect.any(String), Effect: 'Allow', Action: 's3:PutObject', Resource: 'arn:aws:s3:::BUCKET/intake/CONNECTION/*' }]);
  });
});
