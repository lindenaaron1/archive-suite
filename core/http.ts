/**
 * Calls to a service. One place for what every service asks of its callers: wait when told to, try again after a fault,
 * give up while there is still time to save the place, and never put a key or a message into an error.
 */
import { isLocalAddress, pinnedFetch } from './net.js';
import { Problem } from './contract.js';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * A path out of the saved place of a connection, before it goes to `ctx.http`. There a whole address is taken too, and
 * the key would go along to whatever host stands in it.
 */
export function ownPath(path: string): string {
  if (!/^\/(?!\/)/.test(path) || path.includes('\\')) throw new Problem('format', 'The saved place of this connection names an address and not a page of the service. Nothing was sent there.');
  return path;
}

/** Gives the value of the Authorization header; `fresh` asks for a new one after a refusal. */
export type Auth = string | { readonly bearer: string } | { readonly basic: readonly [string, string] } | ((fresh: boolean) => Promise<string>);

export interface CallOptions {
  readonly method?: string;
  /** Added to the address. Undefined values are left out; a list repeats the name. */
  readonly query?: Readonly<Record<string, string | number | boolean | undefined | readonly (string | number)[]>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly auth?: Auth;
  readonly json?: unknown;
  readonly form?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | string;
  /** Status numbers that are an answer and not a fault, besides 200 to 299. */
  readonly also?: readonly number[];
  /** Don't send this again after a fault, because it would do something twice. */
  readonly once?: boolean;
  /**
   * Milliseconds for one try. Default 60 seconds. For `stream` it is the time until the answer begins; the file itself
   * may take as long as the run has.
   */
  readonly timeout?: number;
  /** Larger answers are refused. Default 100 MB. `stream` has no limit. */
  readonly maxBytes?: number;
}

export interface Explained {
  readonly status: number;
  readonly headers: Headers;
  /** The answer as JSON, or undefined. */
  readonly json: any;
  readonly text: string;
}

export interface HttpDefaults extends Pick<CallOptions, 'headers' | 'auth' | 'timeout'> {
  /** Put in front of addresses that start with "/". */
  readonly base?: string;
  /**
   * Turns the service's own error into a Problem. Asked for every answer that isn't 2xx, and by json() for good answers
   * too, because some services put errors in them. A Problem of the kind "limit" is waited for like a 429.
   */
  readonly explain?: (answer: Explained) => Problem | undefined;
}

export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly data: Uint8Array;
}

export interface Http {
  /** The answer as JSON. */
  json<T = any>(url: string, options?: CallOptions): Promise<T>;
  /** The answer as JSON, with the headers (for a Link header or the number of pages). */
  jsonWithHeaders<T = any>(url: string, options?: CallOptions): Promise<{ readonly body: T; readonly headers: Headers; readonly status: number }>;
  text(url: string, options?: CallOptions): Promise<string>;
  /** A file. `raw` in the answer is what the service sent, byte for byte. */
  bytes(url: string, options?: CallOptions): Promise<Uint8Array>;
  /** A large file, piece by piece. Use it for everything that can be larger than 100 MB. */
  stream(url: string, options?: CallOptions): Promise<AsyncIterable<Uint8Array>>;
  /** Everything, for special cases. */
  send(url: string, options?: CallOptions): Promise<Answer>;
  /** The same with fixed parts: base address, sign-in, headers, own errors. */
  with(defaults: HttpDefaults): Http;
}

export interface HttpDeps {
  readonly fetch?: Fetch;
  readonly wait?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** Milliseconds left in this run. */
  readonly timeLeft?: () => number;
  /** Milliseconds kept free at the end for storing and for saving the place. Default 20 seconds. */
  readonly reserve?: number;
  /** Values that must never appear in an error. */
  readonly secrets?: Set<string>;
  /** Allows http:// and addresses of this computer. Only for tests and the local mode with its made-up service. */
  readonly allowLocal?: boolean;
}

const RETRIES = 4;
/** A longer wait ends the run; the next one goes on from the saved place. */
const LONGEST_WAIT = 90_000;
const MAX_BYTES = 100 * 1024 * 1024;
const USER_AGENT = 'archive-suite/1.0';
/** `more.code` of a Problem: the run's own time is over. The run then ends as "more", not as failed. */
export const TIME_UP = 'time';
/** `more.code` of a Problem: an answer larger than `maxBytes`. An attachment like that is stored as missing. */
export const TOO_LARGE = 'too-large';
/**
 * `more.code` of a `gone` Problem: this file couldn't be had now and is asked for again later. The item is stored
 * without it. A copy that only completes an earlier one isn't stored as long as a file says so.
 */
export const TRIED_AGAIN = 'again';
/**
 * The same for a file that lacks a right. That can take months, so other files that came meanwhile don't wait for it: they
 * are stored as a completion, and this one with a further one later.
 */
export const WAITS_FOR_RIGHT = 'waits-for-right';

const timeUp = (now: number): Problem => new Problem('limit', 'The time of this run is over. It goes on by itself.', { code: TIME_UP, retryAt: new Date(now) });

/** Ends a call when its time is over, and knows which time it was: the call's own, or the run's. */
class Stopper {
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** True when the run's own end cut the call. */
  byRun = false;
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  get stopped(): boolean {
    return this.controller.signal.aborted;
  }
  /** Stops after `ms`. A second call replaces the first. */
  after(ms: number, byRun: boolean): void {
    this.clear();
    this.timer = setTimeout(() => {
      this.byRun = byRun;
      this.controller.abort(new DOMException('The time is over.', 'TimeoutError'));
    }, Math.min(Math.max(ms, 1), 2 ** 31 - 1));
    this.timer.unref?.();
  }
  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/** Host and path of an address, without the query, which often holds keys. */
export function safeAddress(url: string): string {
  try {
    const u = new URL(url);
    return u.host + u.pathname;
  } catch {
    return 'an address that is not complete';
  }
}

const hex4 = (sign: string): string => sign.charCodeAt(0).toString(16).padStart(4, '0');
const smallHex = (s: string): string => s.replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase());

/**
 * The ways a secret is written: as it is, in an address or a form, in JSON as different programs write it, in hex, and
 * inside a longer text in base64, wherever it begins there.
 */
function formsOf(s: string): string[] {
  const forms = [s];
  const inAddress = encodeURIComponent(s);
  for (const e of [inAddress, inAddress.replace(/%20/g, '+'), new URLSearchParams({ s }).toString().slice(2)]) forms.push(e, smallHex(e));
  const inJson = JSON.stringify(s).slice(1, -1);
  const plain = (big: boolean) => inJson.replace(/[^\u0000-\u007f]/g, (x) => `\\u${big ? hex4(x).toUpperCase() : hex4(x)}`);
  for (const e of [inJson, plain(false), plain(true)]) forms.push(e, e.replace(/\//g, '\\/'));
  // Shorter ones could be found by chance in the base64 of a file.
  if (s.length >= 8) {
    const hex = Buffer.from(s).toString('hex');
    forms.push(hex, hex.toUpperCase());
    for (const before of [0, 1, 2]) {
      const bytes = Buffer.concat([Buffer.alloc(before), Buffer.from(s)]);
      // Only the signs that hold nothing of what stands before and behind.
      const sure = bytes.toString('base64').slice(Math.ceil((before * 8) / 6), Math.floor((bytes.length * 8) / 6));
      forms.push(sure, sure.replace(/\+/g, '-').replace(/\//g, '_'));
    }
  }
  return [...new Set(forms)];
}

/** Some services take their key in the address itself. */
const holds = (address: string, secrets: Iterable<string>): boolean => [...secrets].some((s) => s.length >= 6 && [s, encodeURIComponent(s)].some((form) => address.includes(form)));

/** Takes secrets out of a text. */
export function redact(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const s of secrets) if (s.length >= 6) for (const form of formsOf(s)) out = out.split(form).join('(hidden)');
  return out;
}

/** The same for a file. Everything else in it stays as it is, byte for byte. A short secret could be a word of a message, so it is left. */
export function redactBytes(data: Uint8Array, secrets: Iterable<string>): Uint8Array {
  let out = Buffer.from(data).toString('latin1');
  const before = out;
  for (const s of secrets) if (s.length >= 12) for (const form of formsOf(s)) out = out.split(Buffer.from(form).toString('latin1')).join('(hidden)');
  return out === before ? data : Buffer.from(out, 'latin1');
}

export { isLocalAddress };

/** When to come back, from Retry-After (seconds or a date) and the usual reset headers. Undefined if nothing is said. */
export function retryAfterMs(headers: Headers, now: number): number | undefined {
  const v = headers.get('retry-after');
  if (v) {
    if (/^\d+(\.\d+)?$/.test(v.trim())) return Number(v) * 1000;
    const at = Date.parse(v);
    if (!Number.isNaN(at)) return Math.max(0, at - now);
  }
  for (const name of ['x-ratelimit-reset', 'x-rate-limit-reset', 'ratelimit-reset']) {
    const r = Number(headers.get(name));
    if (!headers.get(name) || !Number.isFinite(r) || r < 0) continue;
    if (r > 1e12) return Math.max(0, r - now); // milliseconds since 1970
    if (r > 1e9) return Math.max(0, r * 1000 - now); // seconds since 1970
    return r * 1000; // seconds from now
  }
  return undefined;
}

const seconds = (ms: number) => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} seconds` : `${Math.round(ms / 60_000)} minutes`);

function plainProblem(status: number, where: string): Problem {
  const more = { status };
  if (status === 401) return new Problem('key', `The service refused the key or sign-in (${where}, 401). Check the key, or sign in again.`, more);
  if (status === 403) return new Problem('permission', `The service says this key has no right to do that (${where}, 403). Check the rights in the setup steps.`, more);
  if (status === 404 || status === 410) return new Problem('gone', `The service doesn't find this any more (${where}, ${status}).`, more);
  if (status === 429) return new Problem('limit', `The service asks for a pause (${where}, 429).`, more);
  if (status >= 500) return new Problem('service', `The service has a fault at the moment (${where}, ${status}). It is tried again by itself.`, more);
  return new Problem('service', `The service didn't accept the request (${where}, ${status}).`, more);
}

function tryJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

let pinned: Fetch | undefined;
/** A service may send a request on to another address this often. */
const MOST_HOPS = 5;
/** The headers that go along when a service sends a request on to another place. They say nothing about the owner. */
const FOR_ANY_PLACE = new Set(['accept', 'accept-language', 'user-agent', 'range', 'content-type']);

export function createHttp(deps: HttpDeps = {}, defaults: HttpDefaults = {}): Http {
  // On the internet a name is looked up and checked by the connection itself. The local mode's made-up service and the tests answer on this computer.
  const fetchImpl: Fetch = deps.fetch ?? (deps.allowLocal ? (u, i) => fetch(u, i) : (pinned ??= pinnedFetch()));
  const wait = deps.wait ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const timeLeft = deps.timeLeft ?? (() => Number.POSITIVE_INFINITY);
  const secrets = deps.secrets ?? new Set<string>();
  const reserve = deps.reserve ?? 20_000;

  function address(url: string, query: CallOptions['query']): string {
    let u: URL;
    try {
      u = new URL(url.startsWith('/') && defaults.base ? defaults.base.replace(/\/$/, '') + url : url);
    } catch {
      throw new Problem('setup', 'The address of the service is not complete. Check it in the fields of this connection.');
    }
    if (!deps.allowLocal && (u.protocol !== 'https:' || isLocalAddress(u.hostname))) {
      throw new Problem('setup', `The address ${u.host} can't be used. It has to start with https:// and be on the internet.`);
    }
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined) continue;
      if (typeof v === 'object') {
        u.searchParams.delete(k);
        for (const x of v) u.searchParams.append(k, String(x));
      } else u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  async function authHeader(auth: Auth | undefined, fresh: boolean): Promise<string | undefined> {
    if (auth === undefined) return undefined;
    let value: string;
    if (typeof auth === 'function') value = await auth(fresh);
    else if (typeof auth === 'string') value = auth;
    else if ('bearer' in auth) value = `Bearer ${auth.bearer}`;
    else value = `Basic ${Buffer.from(auth.basic.join(':'), 'utf8').toString('base64')}`;
    const bare = value.replace(/^\S+\s+/, '');
    if (bare) secrets.add(bare);
    return value;
  }

  /**
   * One call with everything around it. The body of a good answer isn't read here; `stop` still watches it, and the
   * caller clears it when the body is read. `whole`: the time of one try covers the body too.
   */
  async function call(url: string, options: CallOptions, wantJson: boolean, whole = true): Promise<{ res: Response; stop: Stopper }> {
    const target = address(url, options.query);
    const where = redact(safeAddress(target), secrets);
    const auth = options.auth ?? defaults.auth;
    let fresh = false;
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      if (timeLeft() < reserve) throw timeUp(now());
      const headers: Record<string, string> = { 'user-agent': USER_AGENT, ...lower(defaults.headers), ...lower(options.headers) };
      if (wantJson) headers.accept ??= 'application/json';
      const signIn = await authHeader(auth, fresh);
      if (signIn) headers.authorization = signIn;
      let body: RequestInit['body'];
      if (options.json !== undefined) {
        body = JSON.stringify(options.json);
        headers['content-type'] ??= 'application/json';
      } else if (options.form) {
        body = new URLSearchParams(options.form).toString();
        headers['content-type'] ??= 'application/x-www-form-urlencoded';
      } else if (options.body !== undefined) body = options.body as RequestInit['body'];

      const mayRepeat = !options.once && attempt < RETRIES;
      const mine = options.timeout ?? defaults.timeout ?? 60_000;
      // The end of the run, with a little room for storing what is there.
      const run = () => Math.max(1000, timeLeft() - reserve / 2);
      const stop = new Stopper();
      stop.after(Math.min(mine, run()), run() < mine);
      let res: Response;
      /** Has the place that answered got a sign-in? One that got none can't have refused it. */
      let signed = true;
      try {
        // Sent on by the service: every new address goes through the same check as the first, and a key stays with the
        // place it was meant for.
        let at = target;
        let method = (options.method ?? (body === undefined ? 'GET' : 'POST')).toUpperCase();
        let sent = body;
        let own = headers;
        for (let hop = 0; ; hop++) {
          res = await fetchImpl(at, { method, headers: own, body: sent, signal: stop.signal, redirect: 'manual' });
          const to = [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get('location') : null;
          if (!to || options.also?.includes(res.status)) {
            signed = sent !== undefined || Object.keys(own).some((k) => !FOR_ANY_PLACE.has(k)) || (at === target && options.query !== undefined) || holds(at, secrets);
            break;
          }
          await res.body?.cancel().catch(() => undefined);
          if (hop >= MOST_HOPS) throw new Problem('service', `The service sends the request on and on (${where}).`);
          let next: string;
          try {
            next = address(new URL(to, at).toString(), undefined);
          } catch {
            throw new Problem('setup', `The service sent the request on to an address that can't be used: it has to start with https:// and be on the internet (${where}).`);
          }
          const elsewhere = new URL(next).origin !== new URL(at).origin;
          if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== 'GET' && method !== 'HEAD')) {
            method = 'GET';
            sent = undefined;
            own = Object.fromEntries(Object.entries(own).filter(([k]) => k !== 'content-type'));
          }
          if (elsewhere) {
            // A key may be in any header and in what is sent. Another place gets neither.
            if (sent !== undefined) throw new Problem('service', `The service sent the request on to another place, together with what it holds. The archive sends that only to the place it was meant for (${where}).`);
            own = Object.fromEntries(Object.entries(own).filter(([k]) => FOR_ANY_PLACE.has(k)));
          }
          at = next;
        }
      } catch (err) {
        stop.clear();
        if (err instanceof Problem) throw err;
        if (stop.stopped && stop.byRun) throw timeUp(now());
        if (mayRepeat && (await pause(backOff(attempt)))) continue;
        const slow = stop.stopped || (err as { name?: string }).name === 'TimeoutError';
        throw new Problem('network', slow ? `The service took too long to answer (${where}).` : `The service can't be reached (${where}).`);
      }
      if (res.ok || options.also?.includes(res.status)) {
        // A large file may take as long as the run has.
        if (!whole && Number.isFinite(timeLeft())) stop.after(run(), true);
        else if (!whole) stop.clear();
        return { res, stop };
      }

      const text = await res.text().catch(() => '');
      stop.clear();
      const own = defaults.explain?.({ status: res.status, headers: res.headers, json: tryJson(text), text });
      let problem = own ?? plainProblem(res.status, where);
      if (problem.kind === 'key' && !signed) problem = new Problem('permission', `The server of this file refused it (${where}, ${res.status}). It was asked without a sign-in, so this says nothing about the key of the connection.`, { status: res.status });
      if (problem.kind === 'key' && typeof auth === 'function' && !refreshed) {
        refreshed = true;
        fresh = true;
        continue;
      }
      fresh = false;
      if (problem.kind === 'limit') {
        await limitReached(problem, res.headers, mayRepeat, attempt, where);
        continue;
      }
      if ((res.status >= 500 || res.status === 408) && mayRepeat && (await pause(retryAfterMs(res.headers, now()) ?? backOff(attempt)))) continue;
      throw problem;
    }
  }

  /** Waits if there is time for it; else throws the problem with the time to come back. */
  async function limitReached(problem: Problem, headers: Headers, mayRepeat: boolean, attempt: number, where: string): Promise<void> {
    const ms = problem.more.retryAt ? problem.more.retryAt.getTime() - now() : (retryAfterMs(headers, now()) ?? backOff(attempt + 3));
    if (mayRepeat && (await pause(ms))) return;
    throw new Problem('limit', `The service asks for a pause of ${seconds(Math.max(ms, 1000))} (${where}). It goes on by itself.`, { ...problem.more, retryAt: new Date(now() + Math.max(ms, 1000)) });
  }

  async function pause(ms: number): Promise<boolean> {
    if (ms > LONGEST_WAIT || ms > timeLeft() - reserve) return false;
    await wait(ms);
    return true;
  }

  const backOff = (attempt: number) => 1000 * 2 ** Math.min(attempt, 6) + Math.floor(Math.random() * 250);

  /** What went wrong while a body was being read: the run's time, or the connection. */
  const cut = (stop: Stopper, url: string): Problem => (stop.stopped && stop.byRun ? timeUp(now()) : new Problem('network', `The connection broke off (${redact(safeAddress(address(url, undefined)), secrets)}).`));

  async function read({ res, stop }: { res: Response; stop: Stopper }, url: string, max: number): Promise<Uint8Array> {
    const tooLarge = () => new Problem('format', `The answer is larger than ${Math.round(max / 1024 / 1024)} MB (${redact(safeAddress(address(url, undefined)), secrets)}).`, { code: TOO_LARGE });
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      if (Number(res.headers.get('content-length') ?? 0) > max) throw tooLarge();
      for await (const p of (res.body ?? []) as AsyncIterable<Uint8Array>) {
        size += p.length;
        if (size > max) throw tooLarge();
        parts.push(p);
      }
    } catch (err) {
      if (err instanceof Problem) {
        await res.body?.cancel().catch(() => undefined);
        throw err;
      }
      throw cut(stop, url);
    } finally {
      stop.clear();
    }
    return Buffer.concat(parts);
  }

  async function jsonCall(url: string, options: CallOptions): Promise<{ body: any; headers: Headers; status: number }> {
    for (let attempt = 0; ; attempt++) {
      const got = await call(url, options, true);
      const { res } = got;
      let text: string;
      let body: any;
      try {
        text = Buffer.from(await read(got, url, options.maxBytes ?? MAX_BYTES)).toString('utf8');
        body = text.trim() === '' ? undefined : JSON.parse(text);
      } catch (err) {
        if (err instanceof Problem && (err.kind === 'format' || err.more.code === TIME_UP)) throw err;
        if (!options.once && attempt < 2 && (await pause(backOff(attempt)))) continue; // half an answer: ask once more
        throw err instanceof Problem ? err : new Problem('format', `The service sent an answer that can't be read (${redact(safeAddress(address(url, undefined)), secrets)}).`);
      }
      const own = defaults.explain?.({ status: res.status, headers: res.headers, json: body, text });
      if (own?.kind === 'limit') {
        await limitReached(own, res.headers, !options.once && attempt < RETRIES, attempt, redact(safeAddress(address(url, undefined)), secrets));
        continue;
      }
      if (own) throw own;
      return { body, headers: res.headers, status: res.status };
    }
  }

  const http: Http = {
    json: async (url, options = {}) => (await jsonCall(url, options)).body,
    jsonWithHeaders: (url, options = {}) => jsonCall(url, options),
    text: async (url, options = {}) => Buffer.from(await http.bytes(url, options)).toString('utf8'),
    bytes: async (url, options = {}) => (await http.send(url, options)).data,
    send: async (url, options = {}) => {
      for (let attempt = 0; ; attempt++) {
        const got = await call(url, options, false);
        try {
          return { status: got.res.status, headers: got.res.headers, data: await read(got, url, options.maxBytes ?? MAX_BYTES) };
        } catch (err) {
          if (err instanceof Problem && err.kind === 'network' && !options.once && attempt < 2 && (await pause(backOff(attempt)))) continue;
          throw err;
        }
      }
    },
    stream: async (url, options = {}) => {
      const { res, stop } = await call(url, options, false, false);
      return (async function* () {
        try {
          yield* (res.body ?? []) as AsyncIterable<Uint8Array>;
        } catch (err) {
          throw err instanceof Problem ? err : cut(stop, url);
        } finally {
          stop.clear();
        }
      })();
    },
    with: (more) =>
      createHttp(deps, { ...defaults, ...more, headers: { ...defaults.headers, ...more.headers } }),
  };
  return http;
}

function lower(headers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
}
