/**
 * Talks to the archive the way every phone and computer of Archive Suite does: each request is signed with the key of
 * this device (the archive's own signing code is used), items go in lists, large files go to an address the archive
 * hands out, and a report says each day that the helper runs.
 */
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DeviceFile, DeviceItem, DeviceSettings, ItemResult } from '../../core/devices.js';
import { signDevice } from '../../core/webhook.js';
import type { Connection } from './line.js';

export type { DeviceFile, DeviceItem, DeviceSettings, ItemResult };

/** No answer came from the archive at all. Everything waits and is tried again at the next run. */
export class NoConnection extends Error {
  constructor(readonly why: string) {
    super('The archive can\'t be reached now.');
  }
  /** True if the request was given up after a long wait, false if it never got through. */
  get timedOut(): boolean {
    return this.why === 'TimeoutError' || this.why === 'AbortError' || this.why === 'TIMEOUT';
  }
}
/** The archive answered, but with a fault of its own (500 and above) or with "come back later" (408, 429). */
export class Unwell extends Error {
  constructor(readonly status: number) {
    super(`The archive answered with a fault (${status}).`);
  }
  get later(): boolean {
    return this.status === 408 || this.status === 429;
  }
}
/** The archive doesn't know this device any more, or its key was changed. Only a new line from the web page helps. */
export class NotConnected extends Error {
  constructor() {
    super('The archive doesn\'t take the key of this computer any more.');
  }
}
/** A file could not be read to its end while it was sent: it was changed or taken away meanwhile. */
export class FileGone extends Error {
  constructor() {
    super('A file could not be read to its end.');
  }
}
/** The helper was connected anew, or disconnected, while a run went on. The run asks the archive nothing more. */
export class Stopped extends Error {
  constructor() {
    super('This computer is no longer connected as it was when the run began.');
  }
}
/** The archive answered and refused this request. */
export class Refused extends Error {
  constructor(readonly status: number) {
    super(`The archive refused a request (${status}).`);
  }
}

export interface Report {
  readonly version: string;
  readonly os: string;
  /** Messages that still wait to be sent. Left out when the helper could not read Apple's messages, and so can't say. */
  readonly waiting?: number;
  readonly lastItemAt?: string;
  readonly problems: readonly string[];
}
export interface FileAnswer {
  readonly sha256: string;
  readonly have: boolean;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ArchiveOptions {
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Milliseconds a request may take. */
  readonly patience?: number;
}

export class Archive {
  /** Milliseconds this computer's clock is behind the archive's. Learnt from the archive when it refuses a time. */
  private behind = 0;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly patience: number;

  constructor(private readonly c: Connection, o: ArchiveOptions = {}) {
    this.fetch = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.patience = o.patience ?? 120_000;
  }

  /** How far this computer's clock is off, in seconds, as far as the archive has said. */
  get clockOff(): number {
    return Math.round(this.behind / 1000);
  }

  private async call<T>(method: 'GET' | 'POST', path: string, input?: unknown, again = true, tries = 2): Promise<T> {
    const body = input === undefined ? '' : JSON.stringify(input);
    const time = String(Math.floor((this.now() + this.behind) / 1000));
    let r: Response;
    let text: string;
    try {
      r = await this.fetch(this.c.address + path, {
        method,
        headers: { ...(input === undefined ? {} : { 'content-type': 'application/json' }), 'x-archive-device': this.c.device, 'x-archive-time': time, 'x-archive-signature': signDevice(this.c.key, time, method, path, body) },
        body: input === undefined ? undefined : body,
        redirect: 'error',
        signal: AbortSignal.timeout(this.patience),
      });
      text = await r.text();
    } catch (err) {
      const why = err instanceof Error ? ((err.cause as { code?: string } | undefined)?.code ?? err.name) : 'error';
      // A connection that the other side closed while it lay idle fails at its next use. One more try tells that apart
      // from being offline. Every request may be sent twice: the archive takes nothing a second time.
      if (tries > 1 && why !== 'TimeoutError' && why !== 'AbortError') {
        await new Promise((r) => setTimeout(r, 300));
        return this.call(method, path, input, again, tries - 1);
      }
      throw new NoConnection(why);
    }
    let answer: unknown;
    try {
      answer = text ? JSON.parse(text) : {};
    } catch {
      answer = undefined;
    }
    if (r.status === 401) {
      // A wrong clock looks like a wrong key. The archive says what time it is; with that the request is tried once more.
      const theirs = Date.parse(String((answer as { now?: unknown } | undefined)?.now ?? ''));
      if (again && Number.isFinite(theirs) && Math.abs(theirs - (this.now() + this.behind)) > 60_000) {
        this.behind = theirs - this.now();
        return this.call(method, path, input, false, tries);
      }
      throw new NotConnected();
    }
    if (r.status >= 500 || r.status === 429 || r.status === 408) throw new Unwell(r.status);
    if (!r.ok || answer === undefined) throw new Refused(r.status);
    return answer as T;
  }

  settings(): Promise<DeviceSettings> {
    return this.call('GET', '/device/v1/settings');
  }
  report(r: Report): Promise<DeviceSettings> {
    return this.call('POST', '/device/v1/report', r);
  }
  async askForFiles(files: ReadonlyArray<{ sha256: string; size: number; type?: string }>): Promise<FileAnswer[]> {
    return (await this.call<{ files: FileAnswer[] }>('POST', '/device/v1/files', { files })).files;
  }
  items(items: readonly DeviceItem[]): Promise<{ results: ItemResult[]; settings: DeviceSettings }> {
    return this.call('POST', '/device/v1/items', { items });
  }

  /** Sends one file to the address the archive gave for it. */
  async upload(to: FileAnswer, size: number, data: Readable): Promise<void> {
    const url = new URL(to.url!);
    const here = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && here)) {
      data.destroy();
      throw new Refused(0);
    }
    let unread = false;
    data.once('error', () => (unread = true));
    const status = await new Promise<number>((done, failed) => {
      const q = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: 'PUT', headers: { ...to.headers, 'content-length': String(size) }, timeout: this.patience }, (answer) => {
        answer.resume();
        answer.on('end', () => done(answer.statusCode ?? 0));
        answer.on('error', failed);
      });
      q.on('timeout', () => q.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
      q.on('error', failed);
      pipeline(data, q).catch(failed);
    }).catch((err: unknown) => {
      data.destroy();
      if (unread) throw new FileGone();
      // Only the short name of the fault: its words could hold the path of a file.
      throw new NoConnection((err as { code?: string }).code ?? (err instanceof Error ? err.name : 'error'));
    });
    if (status >= 500 || status === 429 || status === 408) throw new Unwell(status);
    if (status < 200 || status > 299) throw new Refused(status);
  }
}
