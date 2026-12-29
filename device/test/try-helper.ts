/** A helper for the tests: its own folder, a protected store in memory, and a background job that only writes down what was asked of it. */
import path from 'node:path';
import type { Background, Helper } from '../src/helper.js';
import { fileLog } from '../src/log.js';
import type { Places } from '../src/places.js';
import { memorySecrets, SecretsProblem } from '../src/secrets.js';
import { State } from '../src/state.js';
import { breathe } from './try-archive.js';

export interface TryHelper extends Helper {
  /** Notices shown on the screen. */
  readonly notices: string[];
  /** Parts of the helper that were started without waiting. */
  readonly started: string[];
  readonly opened: string[];
  /** `refuses`: the system doesn't take the background job. */
  readonly job: { there: boolean; installs: number; runs: number; removals: number; refuses: boolean };
  /** Every request to the archive, as "POST /device/v1/items". */
  readonly calls: string[];
  /** The clock of this computer. */
  clock: number;
  offline: boolean;
  /** The protected store can't be opened, as after the password of the account was reset. A new key begins a new one. */
  locked: boolean;
  /** What the archive answers in place of its own answer, for the tests that need a fault. Nothing: its own answer. */
  answer?: (what: string, body: string) => Response | undefined;
  readonly secrets: ReturnType<typeof memorySecrets>;
  close(): void;
}

export function tryHelper(o: { platform: 'win32' | 'darwin'; data: string; home?: string }): TryHelper {
  const places: Places = { program: o.data, node: process.execPath, script: path.join(o.data, 'helper.mjs'), data: o.data, state: path.join(o.data, 'notes.db'), log: path.join(o.data, 'helper.log'), secrets: path.join(o.data, 'protected.bin'), work: path.join(o.data, 'work'), lock: path.join(o.data, 'running.json'), door: path.join(o.data, 'open.html') };
  const state = new State(places.state);
  const job = { there: false, installs: 0, runs: 0, removals: 0, refuses: false };
  const notices: string[] = [];
  const started: string[] = [];
  const opened: string[] = [];
  const calls: string[] = [];
  const kept = memorySecrets();
  const background: Background = {
    install: async () => {
      job.installs += 1;
      if (job.refuses) throw new Error('The background job could not be made.');
      job.there = true;
    },
    remove: async () => {
      job.there = false;
      job.removals += 1;
    },
    there: async () => job.there,
    runNow: async () => void (job.runs += 1),
    notify: async (text) => notices.push(text) > 0,
    stopOthers: async () => undefined,
    open: (file) => void opened.push(file),
    start: (command) => void started.push(command),
    reveal: () => void started.push('reveal'),
    settings: () => void started.push('settings'),
  };
  const h: TryHelper = {
    platform: o.platform,
    places,
    state,
    secrets: {
      all: kept.all,
      get: async (name) => {
        if (h.locked) throw new SecretsProblem('open');
        return kept.get(name);
      },
      set: async (name, value) => {
        if (h.locked && (name !== 'key' || value === undefined)) throw new SecretsProblem('open');
        if (h.locked) kept.all.clear();
        h.locked = false;
        return kept.set(name, value);
      },
      clear: async () => {
        h.locked = false;
        return kept.clear();
      },
    },
    log: fileLog(places.log),
    background,
    now: () => h.clock,
    home: o.home ?? o.data,
    env: {},
    fetch: async (input, init) => {
      const what = `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`;
      calls.push(what);
      if (h.offline) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
      await breathe();
      return h.answer?.(what, typeof init?.body === 'string' ? init.body : '') ?? fetch(input, init);
    },
    busyWait: 50,
    beat: 40,
    notices,
    started,
    opened,
    job,
    calls,
    clock: Date.now(),
    offline: false,
    locked: false,
    close: () => state.close(),
  };
  return h;
}
