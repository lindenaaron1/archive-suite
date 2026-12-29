/** Signing in to Webex as a compliance officer, and the lists of its programming interface. */
import { Problem, type Ctx, type Field, type SignIn, type Step } from '../../core/contract.js';
import type { CallOptions, Http } from '../../core/http.js';
import { accessToken } from '../../core/oauth.js';
import { nextLink } from '../../core/paging.js';

const BASE = 'https://webexapis.com/v1';
const DAY = 86_400_000;

export const webexFields: Field[] = [
  { id: 'clientId', label: 'Client ID', kind: 'text', help: 'Webex shows it when the integration is made (step 3).', example: 'Cmadeupmadeupmadeup' },
  { id: 'clientSecret', label: 'Client secret', kind: 'secret', help: 'Shown once, right below the client ID.' },
];

/** The account of everything: one sign-in reads one organization, also what people from outside write in its rooms. */
export const ACCOUNT = 'Whole organization';

/** Webex adds spark:kms to every integration by itself; without it messages stay encrypted. */
const all = (scopes: readonly string[]): string[] => [...scopes, 'spark:kms'];

export const webexSignIn = (scopes: readonly string[]): SignIn => ({ authorizeUrl: `${BASE}/authorize`, tokenUrl: `${BASE}/access_token`, scopes: all(scopes), clientId: 'clientId', clientSecret: 'clientSecret' });

export function webexSteps(scopes: readonly string[]): Step[] {
  return [
    { text: 'In Webex Control Hub, open Users, choose the person who will sign in here, and give them the role Compliance Officer. A full administrator can do that. Best is an account made only for this archive, so that nothing stops when somebody leaves.', link: { label: 'Control Hub', url: 'https://admin.webex.com' } },
    { text: 'Sign in to the Webex developer page with that account. Open My Webex Apps from the picture at the top right, press Create a New App, then Create an Integration. Give it a name and choose any icon.', link: { label: 'My Webex Apps', url: 'https://developer.webex.com/my-apps' } },
    { text: `Copy the address below into the box Redirect URI. Under Scopes tick only these: ${scopes.join(', ')}. Press Add Integration. Copy the client ID and the client secret into the boxes here.`, copy: 'return-address' },
    { text: 'Press Save, then "Sign in with Webex", and sign in as the compliance officer.' },
    { text: 'Press Test.' },
  ];
}

const own = (address: string): boolean => {
  if (!URL.canParse(address)) return false;
  const u = new URL(address);
  return u.protocol === 'https:' && (/(^|\.)(webexapis|webex)\.com$/.test(u.hostname));
};

export interface Webex {
  readonly http: Http;
  /** One page of a list. `next` is the address of the next page. */
  list<T>(path: string, query: CallOptions['query'], next?: string): Promise<{ items: T[]; next?: string }>;
  /** A file. Only an address of Webex itself gets the token. */
  file(address: string): Promise<AsyncIterable<Uint8Array>>;
  /** The name and the type of a file, as far as Webex says them. */
  about(address: string): Promise<{ readonly name?: string; readonly type?: string }>;
}

export function webex(ctx: Ctx, connector: Parameters<typeof accessToken>[1], denied: string): Webex {
  const http = ctx.http.with({
    base: BASE,
    auth: accessToken(ctx, connector),
    explain: ({ status, json }) => {
      const more = { status, ...(json?.trackingId ? { code: String(json.trackingId) } : {}) };
      if (status === 403) return new Problem('permission', denied, more);
      if (status === 423) return new Problem('service', 'Webex is still checking this file for viruses.', more);
      if (status === 428) return new Problem('gone', 'Webex couldn\'t check this file for viruses and didn\'t give it out.', more);
      return undefined;
    },
  });
  const check = (address: string): string => {
    if (!own(address)) throw new Problem('gone', 'Webex gave an address that isn\'t its own, so nothing was fetched from there.');
    return address;
  };
  /** Webex can't look into some files, such as locked ones. It gives them only to somebody who says that this is fine. */
  const alsoUnchecked = async <T>(address: string, ask: (address: string) => Promise<T>): Promise<T> => {
    try {
      return await ask(check(address));
    } catch (err) {
      if (!(err instanceof Problem) || err.more.status !== 428) throw err;
      const u = new URL(address);
      u.searchParams.set('allow', 'unscannable');
      return ask(u.href);
    }
  };
  return {
    http,
    file: (address) => alsoUnchecked(address, (a) => http.stream(a)),
    async about(address) {
      const { headers } = await alsoUnchecked(address, (a) => http.send(a, { method: 'HEAD' }));
      const name = fileNameOf(headers);
      const type = headers.get('content-type')?.split(';')[0];
      return { ...(name ? { name } : {}), ...(type ? { type } : {}) };
    },
    async list<T>(path: string, query: CallOptions['query'], next?: string) {
      const r = next ? await http.jsonWithHeaders<{ items?: T[] }>(check(next)) : await http.jsonWithHeaders<{ items?: T[] }>(path, { query });
      const more = nextLink(r.headers);
      return { items: r.body.items ?? [], ...(more ? { next: more } : {}) };
    },
  };
}

/**
 * Webex keeps events for 90 days; older ones need its Pro Pack. Without it older time is simply empty. `next`: a page
 * mark is refused for reasons of its own. If the newest events are refused too, it isn't the age.
 */
export async function olderMayBeClosed<T>(ctx: Ctx, range: { from: string; to: string; next?: string }, page: (range: { from: string; to: string; next?: string }) => Promise<{ items: T[]; next?: string }>): Promise<{ items: T[]; next?: string }> {
  try {
    return await page(range);
  } catch (err) {
    const now = ctx.now().getTime();
    const edge = new Date(now - 90 * DAY + 3_600_000).toISOString();
    if (range.next !== undefined || range.from >= edge || !(err instanceof Problem) || (err.more.status !== 400 && err.more.status !== 403)) throw err;
    await page({ from: new Date(now - 3_600_000).toISOString(), to: new Date(now).toISOString() });
    return range.to <= edge ? { items: [] } : page({ from: edge, to: range.to });
  }
}

/** The name in Content-Disposition. */
export function fileNameOf(headers: Headers): string | undefined {
  const d = headers.get('content-disposition') ?? '';
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(d)?.[1];
  if (star) {
    try {
      return decodeURIComponent(star);
    } catch {
      // the plain name below
    }
  }
  return /filename\s*=\s*"([^"]+)"/.exec(d)?.[1] ?? /filename\s*=\s*([^;\s]+)/.exec(d)?.[1];
}
