/** Talks to the archive the way every phone and computer of Archive Suite does: each request is signed with the key of this browser. */
import type { DeviceItem, DeviceSettings, ItemResult } from '../../core/devices.js';
import { isHere } from './line.js';
import { sign } from './sign.js';

export type { DeviceItem, DeviceSettings, ItemResult };

export interface Connection {
  readonly address: string;
  readonly device: string;
  readonly key: CryptoKey;
}

/** No answer came from the archive at all. */
export class NoConnection extends Error {
  constructor() {
    super('The archive can\'t be reached now.');
  }
}
/** The archive answered with a fault of its own (500 and above) or with "come back later" (408, 429). */
export class Unwell extends Error {
  constructor(readonly status: number) {
    super(`The archive has a fault at the moment (${status}).`);
  }
}
/** The archive doesn't know this browser any more, or its key was changed. Only a new line from the web page helps. */
export class NotConnected extends Error {
  constructor() {
    super('The archive doesn\'t take the key of this browser any more.');
  }
}
/** The archive answered and refused this request. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    readonly why = '',
  ) {
    super(why ? `The archive refused it: ${why}` : `The archive refused it (${status}).`);
  }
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
}

/** A request may have 6 MB on its way into AWS. Pictures don't travel in it, so only words can make it larger. */
const LARGEST = 5_500_000;
const PATIENCE = 60_000;
const UPLOAD_PATIENCE = 15 * 60_000;

export class Archive {
  /** Milliseconds this computer's clock is behind the archive's. Learnt from its settings, or when it refuses a time. */
  private behind = 0;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;

  constructor(
    readonly c: Connection,
    o: ArchiveOptions = {},
  ) {
    this.fetch = o.fetch ?? ((...a) => fetch(...a));
    this.now = o.now ?? Date.now;
  }

  private async call<T>(method: 'GET' | 'POST', path: string, input?: unknown, again = true): Promise<T> {
    const body = input === undefined ? '' : JSON.stringify(input);
    if (body.length > LARGEST / 4 && new TextEncoder().encode(body).length > LARGEST) throw new Refused(413, 'The page has more words than fit into one request.');
    const time = String(Math.floor((this.now() + this.behind) / 1000));
    let r: Response;
    let text: string;
    try {
      r = await this.fetch(this.c.address + path, {
        method,
        headers: { ...(input === undefined ? {} : { 'content-type': 'application/json' }), 'x-archive-device': this.c.device, 'x-archive-time': time, 'x-archive-signature': await sign(this.c.key, time, method, path, body) },
        body: input === undefined ? undefined : body,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.timeout(PATIENCE),
      });
      text = await r.text();
    } catch {
      throw new NoConnection();
    }
    let answer: { now?: unknown; error?: unknown } | undefined;
    try {
      answer = text ? (JSON.parse(text) as typeof answer) : {};
    } catch {
      answer = undefined;
    }
    if (r.status === 401) {
      // A wrong clock looks like a wrong key. The archive says what time it is; with that the request is tried once more.
      const theirs = Date.parse(String(answer?.now ?? ''));
      if (again && Number.isFinite(theirs) && Math.abs(theirs - (this.now() + this.behind)) > 60_000) {
        this.behind = theirs - this.now();
        return this.call(method, path, input, false);
      }
      throw new NotConnected();
    }
    if (r.status >= 500 || r.status === 429 || r.status === 408) throw new Unwell(r.status);
    if (!r.ok || answer === undefined) throw new Refused(r.status, typeof answer?.error === 'string' ? answer.error.slice(0, 300) : '');
    return answer as T;
  }

  async settings(): Promise<DeviceSettings> {
    const s = await this.call<DeviceSettings>('GET', '/device/v1/settings');
    const theirs = Date.parse(s.now);
    if (Number.isFinite(theirs)) this.behind = theirs - this.now();
    return s;
  }
  /** Seconds this computer's clock is ahead of the archive's; less than 0 if it is behind. A minute is no fault: an answer may take that long. */
  get clockAhead(): number {
    return Math.abs(this.behind) > 60_000 ? -Math.round(this.behind / 1000) : 0;
  }
  report(r: { version: string; os: string; waiting: number; problems: readonly string[] }): Promise<DeviceSettings> {
    return this.call('POST', '/device/v1/report', r);
  }
  async item(item: DeviceItem): Promise<ItemResult> {
    const { results } = await this.call<{ results: ItemResult[] }>('POST', '/device/v1/items', { items: [item] });
    if (!results?.[0]) throw new Refused(200);
    return results[0];
  }
  async askForFiles(files: ReadonlyArray<{ sha256: string; size: number; type: string }>): Promise<FileAnswer[]> {
    return (await this.call<{ files: FileAnswer[] }>('POST', '/device/v1/files', { files })).files;
  }

  /** Sends one file to the address the archive gave for it. */
  async upload(to: FileAnswer, data: ArrayBuffer): Promise<void> {
    const url = new URL(to.url ?? '');
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isHere(url.hostname) && isHere(new URL(this.c.address).hostname))) throw new Refused(0, 'The address for the picture is not a safe one.');
    let r: Response;
    try {
      r = await this.fetch(url.href, { method: 'PUT', headers: { ...to.headers }, body: data, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(UPLOAD_PATIENCE) });
      await r.arrayBuffer();
    } catch {
      throw new NoConnection();
    }
    if (r.status >= 500 || r.status === 429 || r.status === 408) throw new Unwell(r.status);
    if (!r.ok) throw new Refused(r.status);
  }
}
