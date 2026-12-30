/** Where the helper's own files are. Nothing of it lies anywhere else. */
import { existsSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearWork } from './snapshot.js';

declare const HELPER_VERSION: string | undefined;
export const VERSION: string = typeof HELPER_VERSION === 'string' ? HELPER_VERSION : '1.1.0';
export const NAME = 'Archive Suite Helper';
/** The name of the background job, for the scheduled task on Windows and for launchd on a Mac. */
export const JOB = 'archive-suite-helper';

export interface Places {
  /** The folder with the program: Node.js and the one script. */
  readonly program: string;
  readonly node: string;
  readonly script: string;
  /** The helper's notes, its log and its protected secrets. */
  readonly data: string;
  readonly state: string;
  readonly log: string;
  readonly secrets: string;
  /** Copies of large databases while one run reads them. Empty between runs. */
  readonly work: string;
  readonly lock: string;
  /** The small file that leads the browser to the helper's page. There only while the page is being opened. */
  readonly door: string;
}

/** A text that another program wrote: UTF-16 if the file begins with the mark of it, else UTF-8. */
export function readText(file: string): string {
  const b = readFileSync(file);
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString('utf16le');
  return b.toString('utf8').replace(/^\uFEFF/, '');
}

export function places(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Places {
  const script = process.argv[1] ? path.resolve(process.argv[1]) : fileURLToPath(import.meta.url);
  const program = path.dirname(script);
  // An installation can name another folder for its notes in "data-folder.txt" beside the program.
  const named = path.join(program, 'data-folder.txt');
  const usual =
    platform === 'win32' ? path.join(env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'archive-suite-helper') : platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', NAME) : path.join(env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'archive-suite-helper');
  const data = path.resolve(env.ARCHIVE_SUITE_HELPER_DATA || (existsSync(named) ? readText(named).trim() : '') || usual);
  return {
    program,
    node: process.execPath,
    script,
    data,
    state: path.join(data, 'notes.db'),
    log: path.join(data, 'helper.log'),
    secrets: path.join(data, 'protected.bin'),
    work: path.join(data, 'work'),
    lock: path.join(data, 'running.json'),
    door: path.join(data, 'open.html'),
  };
}

/** Every name the helper itself writes into its folder. */
const OWN = ['notes.db', 'notes.db-wal', 'notes.db-shm', 'notes.db-journal', 'notes.db.damaged', 'helper.log', 'helper.log.1', 'protected.bin', 'running.json', 'running.json.new', 'task.xml', 'open.html'];

/**
 * Takes the helper's own files out of its folder, and the folder itself only if nothing else is left in it. The folder
 * can be one that the person named, with files of their own beside the helper's.
 */
export function removeOwn(p: Pick<Places, 'data' | 'work'>): void {
  const gone = (file: string) => rmSync(file, { force: true, maxRetries: 10, retryDelay: 300 });
  for (const name of OWN) gone(path.join(p.data, name));
  clearWork(p.work);
  for (const folder of [p.work, p.data]) {
    try {
      rmdirSync(folder);
    } catch {
      // Not empty, or not there: what is in it is not the helper's.
    }
  }
}

export const osName = (): string => `${process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : process.platform} ${os.release()}`.slice(0, 80);
