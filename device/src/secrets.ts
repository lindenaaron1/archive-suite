/**
 * The two secrets of the helper: the key of this computer for the archive, and on Windows the backup password.
 * They are kept by the system's own protected store and nowhere else:
 *   Windows: encrypted by Windows itself for this user account (DPAPI), in one file of the helper's folder that only
 *            this account on this computer can open. Windows PowerShell does the call; the secret travels to it through
 *            a pipe, never as a part of a command line.
 *   Mac:     the login keychain, through the system's `security` program, again fed through a pipe.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { writePrivate } from './snapshot.js';

export interface Secrets {
  get(name: string): Promise<string | undefined>;
  /** Undefined takes it away. */
  set(name: string, value: string | undefined): Promise<void>;
  /** Takes away everything the helper ever kept. */
  clear(): Promise<void>;
}
export class SecretsProblem extends Error {
  constructor(readonly code: string) {
    super('The protected store of this computer could not be used.');
  }
}

export function memorySecrets(start: Record<string, string> = {}): Secrets & { readonly all: Map<string, string> } {
  const all = new Map(Object.entries(start));
  return {
    all,
    get: async (name) => all.get(name),
    set: async (name, value) => void (value === undefined ? all.delete(name) : all.set(name, value)),
    clear: async () => all.clear(),
  };
}

function run(program: string, args: readonly string[], input: string): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const child = execFile(program, [...args], { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, out) => done({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0, out: String(out) }));
    child.stdin?.end(input);
  });
}

/** Reads base64 from the pipe, lets Windows protect or open it for this user, writes base64 back. */
const DPAPI = (what: 'Protect' | 'Unprotect') =>
  `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${what}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))`;

export function windowsSecrets(file: string, env: NodeJS.ProcessEnv = process.env): Secrets {
  const powershell = path.win32.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const dpapi = async (what: 'Protect' | 'Unprotect', data: Buffer): Promise<Buffer> => {
    const r = await run(powershell, ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', DPAPI(what)], data.toString('base64'));
    if (r.code !== 0 || !/^[A-Za-z0-9+/=]+$/.test(r.out.trim())) throw new SecretsProblem(what === 'Protect' ? 'protect' : 'open');
    return Buffer.from(r.out.trim(), 'base64');
  };
  const load = async (): Promise<Record<string, string>> => {
    if (!existsSync(file)) return {};
    const plain = await dpapi('Unprotect', readFileSync(file));
    try {
      const all: unknown = JSON.parse(plain.toString('utf8'));
      if (!all || typeof all !== 'object' || Array.isArray(all)) throw new SecretsProblem('open');
      return all as Record<string, string>;
    } catch {
      throw new SecretsProblem('open');
    }
  };
  return {
    get: async (name) => (await load())[name],
    async set(name, value) {
      let all: Record<string, string>;
      try {
        all = await load();
      } catch (err) {
        // A store that can't be opened any more is begun anew only by a new key. Any other secret waits for that:
        // written alone, it would put a store without the key in the place of one that may open again.
        if (name !== 'key' || value === undefined) throw err instanceof SecretsProblem ? err : new SecretsProblem('open');
        all = {};
      }
      if (value === undefined) delete all[name];
      else all[name] = value;
      if (!Object.keys(all).length) rmSync(file, { force: true });
      else writePrivate(file, await dpapi('Protect', Buffer.from(JSON.stringify(all), 'utf8')));
    },
    clear: async () => rmSync(file, { force: true }),
  };
}

/** One word, so that it needs no quoting when it is handed to `security` through the pipe. */
const SERVICE = 'archive-suite-helper';
/** The keychain takes one value per name. The values are written as hex, so that no sign in them can be misread by `security`. */
export function macSecrets(names: readonly string[] = ['key']): Secrets {
  const security = '/usr/bin/security';
  return {
    async get(name) {
      const r = await run(security, ['find-generic-password', '-s', SERVICE, '-a', name, '-w'], '');
      const hex = r.out.trim();
      return r.code === 0 && /^([0-9a-f]{2})+$/.test(hex) ? Buffer.from(hex, 'hex').toString('utf8') : undefined;
    },
    async set(name, value) {
      if (!/^[a-z0-9-]{1,40}$/.test(name)) throw new SecretsProblem('name');
      if (value === undefined) {
        await run(security, ['delete-generic-password', '-s', SERVICE, '-a', name], '');
        return;
      }
      // "-i" reads commands from the pipe: the secret never shows in the list of running programs.
      const r = await run(security, ['-i'], `add-generic-password -U -s ${SERVICE} -a ${name} -w ${Buffer.from(value, 'utf8').toString('hex')}\n`);
      if (r.code !== 0 || (await this.get(name)) !== value) throw new SecretsProblem('keychain');
    },
    async clear() {
      for (const name of names) await run(security, ['delete-generic-password', '-s', SERVICE, '-a', name], '');
    },
  };
}
