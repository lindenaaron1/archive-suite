// Talks to the archive's own server.
import type { ApiError as Said, PageConfig } from '../../../core/client/types.js';
import type { SignIn } from '../../../core/client/signin.js';
import { isOnlyHere } from './devices';
import { withPlainNames } from './names';

/** A refusal, with a sentence for the person. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly fields: Readonly<Record<string, string>> = {}, readonly waiting?: Said['waiting']) { super(message); }
}

export const NO_CONNECTION = isOnlyHere(globalThis.location?.origin ?? '')
  ? 'Archive Suite isn\'t running on this computer. Start it again with "npm run local", then try again.'
  : 'There is no connection to your archive. Check your internet and try again.';
export const SIGNED_OUT = 'archive:signed-out';
export const SIGNED_IN = 'archive:signed-in';
const BY_STATUS: Readonly<Record<number, string>> = {
  401: 'Your sign-in has ended. Sign in again.', 403: 'The archive refused this.', 404: 'This is not there (any more).', 413: 'This is too large to be sent in one go.',
  429: 'The archive is busy. Wait a minute and try again.', 502: 'The archive doesn\'t answer right now. Try again in a minute.', 503: 'The archive is busy right now. Try again in a minute.', 504: 'The archive took too long to answer. Try it once more.',
};
export const sentenceFor = (status: number): string => BY_STATUS[status] ?? (status >= 500 ? 'Something went wrong inside the archive. Try it once more.' : `The archive refused this (${status}).`);

let signIn: SignIn | null = null;
/** Who is asked for the sign-in token. */
export function useTokensOf(s: SignIn | null): void { signIn = s; }
/** How many times somebody signed in. A refusal of an older sign-in says nothing about the present one. */
let signIns = 0;
/** The sign-in ended, and nobody has signed in since. */
let out = false;
export function signedIn(): void { signIns += 1; out = false; window.dispatchEvent(new Event(SIGNED_IN)); }

/** Refused because the sign-in ended. The questions of the next one lie over the page, so nothing else has to say it. */
export const waitsForSignIn = (e: unknown): boolean => out && e instanceof ApiError && e.status === 401;

/** Does the work. If the sign-in ended meanwhile, it waits until the person has signed in again, and does it once more. */
export async function throughSignIn<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (;;) {
    const before = signIns;
    try { return await work(); } catch (e) {
      signal.throwIfAborted();
      if (!(e instanceof ApiError && e.status === 401)) throw e;
      if (before === signIns) await new Promise<void>((done, fail) => {
        const end = (): void => { window.removeEventListener(SIGNED_IN, go); signal.removeEventListener('abort', stop); };
        const go = (): void => { end(); done(); };
        const stop = (): void => { end(); fail(new DOMException('Stopped', 'AbortError')); };
        window.addEventListener(SIGNED_IN, go);
        signal.addEventListener('abort', stop);
      });
    }
  }
}

export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const at = signIns;
  const ended = (): void => { if (at === signIns) { out = true; window.dispatchEvent(new Event(SIGNED_OUT)); } };
  let token: string | undefined;
  try { token = await signIn?.token(); } catch { throw new ApiError(0, NO_CONNECTION); }
  if (!token) { ended(); throw new ApiError(401, sentenceFor(401)); }
  let res: Response;
  let text: string;
  try {
    res = await fetch(path, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    text = await res.text();
  } catch { throw new ApiError(0, NO_CONNECTION); }
  const said = read(text);
  if (res.ok) {
    if (said === undefined && text) throw new ApiError(res.status, 'The archive sent an answer this page can\'t read. Load the page again.');
    return said as T;
  }
  if (res.status === 401) ended();
  const e = (said && typeof said === 'object' ? said : {}) as Partial<Said>;
  throw new ApiError(res.status, typeof e.error === 'string' && e.error ? e.error : sentenceFor(res.status), e.fields && typeof e.fields === 'object' ? e.fields : {}, e.waiting);
}
function read(text: string): unknown { try { return text ? withPlainNames(JSON.parse(text) as unknown) : undefined; } catch { return undefined; } }

export const get = <T,>(path: string): Promise<T> => call<T>('GET', path);
export const post = <T,>(path: string, body: unknown = {}): Promise<T> => call<T>('POST', path, body);
export const put = <T,>(path: string, body: unknown): Promise<T> => call<T>('PUT', path, body);
export const patch = <T,>(path: string, body: unknown): Promise<T> => call<T>('PATCH', path, body);
export const del = <T,>(path: string): Promise<T> => call<T>('DELETE', path);

export const words = (e: unknown): string => (e instanceof Error && e.message ? e.message : 'Something went wrong. Try it once more.');

/** Which archive this page belongs to. */
export async function readConfig(): Promise<PageConfig> {
  let res: Response;
  try { res = await fetch('/config.json', { cache: 'no-store' }); } catch { throw new ApiError(0, NO_CONNECTION); }
  const c = res.ok ? read(await res.text()) as PageConfig | undefined : undefined;
  if (!c || (c.mode !== 'local' && c.mode !== 'aws')) throw new ApiError(res.status, 'This page doesn\'t know which archive it belongs to. Run the setup once more, then load the page again.');
  return c;
}
