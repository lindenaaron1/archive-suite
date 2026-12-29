import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Options, SftpUser } from './options.js';

export interface Flags {
  readonly given: Partial<Options>;
  /** Switched off again with "none". For SFTP: the users of before; those given beside it stay. */
  readonly drop: ReadonlyArray<keyof Options>;
  readonly yes: boolean;
  readonly newSignIn: boolean;
  /** For a removal with --yes: what waits in the intake bucket may be lost. */
  readonly loseWaiting: boolean;
  readonly help: boolean;
}

const VALUE: Readonly<Record<string, keyof Options>> = { '--name': 'name', '--region': 'region', '--email': 'email', '--archive-bucket': 'archiveBucket', '--mail-domain': 'mailDomain', '--sftp': 'sftp', '--budget': 'budget', '--lock-years': 'lockYears' };

export function readFlags(args: readonly string[]): Flags {
  const given: Record<string, unknown> = {};
  const drop: Array<keyof Options> = [];
  const on = new Set<string>();
  const sftp: SftpUser[] = [];
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s) as [string, string | undefined];
    if (['--yes', '--new-sign-in', '--lose-waiting', '--help'].includes(flag)) {
      on.add(flag);
      continue;
    }
    const key = VALUE[flag];
    if (!key) throw new Error(`"${flag}" is not known. --help shows what there is.`);
    const value = inline ?? args[++i];
    if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value.`);
    if (value === 'none' && (key === 'mailDomain' || key === 'sftp' || key === 'lockYears')) drop.push(key);
    else if (key === 'budget') given.budget = value === 'none' ? 0 : Number(value.replace(/^\$/, ''));
    else if (key === 'lockYears') given.lockYears = Number(value);
    else if (key === 'sftp') {
      const m = /^([^:]+):([^:]+):(.+)$/.exec(value);
      if (!m) throw new Error('--sftp is written user:connection:path of the public key file');
      if (!existsSync(m[3])) throw new Error(`There is no file ${m[3]}.`);
      sftp.push({ name: m[1], connection: m[2], publicKey: readFileSync(m[3], 'utf8').trim() });
    } else given[key] = key === 'archiveBucket' ? value : value.toLowerCase();
  }
  if (sftp.length) given.sftp = sftp;
  if (given.lockYears !== undefined && drop.includes('lockYears')) throw new Error('--lock-years is there twice: with a number and with "none".');
  return { given, drop, yes: on.has('--yes'), newSignIn: on.has('--new-sign-in'), loseWaiting: on.has('--lose-waiting'), help: on.has('--help') };
}

/** The answers are kept, so that the same line can be started again after a pause. They hold no key and no password. */
export class Answers {
  private readonly folder: string;
  constructor(home = process.env.ARCHIVE_SUITE_HOME ?? path.join(homedir(), '.archive-suite')) {
    this.folder = home;
  }
  private file(name: string): string {
    return path.join(this.folder, `${name}.json`);
  }
  all(): Options[] {
    if (!existsSync(this.folder)) return [];
    return readdirSync(this.folder).filter((f) => f.endsWith('.json')).flatMap((f) => {
      try {
        return [JSON.parse(readFileSync(path.join(this.folder, f), 'utf8')) as Options];
      } catch {
        return [];
      }
    });
  }
  save(o: Options): void {
    mkdirSync(this.folder, { recursive: true });
    writeFileSync(this.file(o.name), `${JSON.stringify(o, null, 2)}\n`);
  }
  forget(name: string): void {
    rmSync(this.file(name), { force: true });
  }
}
