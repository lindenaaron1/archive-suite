/** The Graph API of Meta and its webhooks, for WhatsApp, Facebook and Instagram. */
import { isGeneral, type Care } from '../../core/careful/care.js';
import { isCursor, Problem, WrongSignature, type Attachment, type Bytes, type Checked, type Ctx, type HookRequest } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { sameSecret } from '../../core/ids.js';
import type { Stream } from '../../core/many.js';
import { bodyJson, hmac } from '../../core/webhook.js';

export const GRAPH = 'https://graph.facebook.com/v27.0';

/** For fields that only hold a number. */
export const digits = (v: string): string | undefined => (/^\d{6,}$/.test(v.trim()) ? undefined : 'This is a number without spaces.');

const LIMITS = new Set([4, 17, 32, 341, 368, 613, 130429, 131056, 133016]);

interface GraphError {
  readonly error?: { readonly message?: string; readonly code?: number; readonly error_subcode?: number; readonly is_transient?: boolean };
}

/** Minutes until requests are allowed again, as Meta says in a header. */
function pause(headers: Headers): number {
  let most = 0;
  try {
    for (const list of Object.values(JSON.parse(headers.get('x-business-use-case-usage') ?? '{}') as Record<string, Array<{ estimated_time_to_regain_access?: number }>>)) {
      for (const u of list) most = Math.max(most, Number(u.estimated_time_to_regain_access) || 0);
    }
  } catch {
    // no header that can be read
  }
  return most || 15;
}

export interface GraphOptions {
  /** Left out where the request itself makes a token. */
  readonly token?: string;
  readonly base?: string;
  /** What to say when a right is missing. */
  readonly denied: string;
}

export function graph(ctx: Ctx, o: GraphOptions): Http {
  return ctx.http.with({
    base: o.base ?? GRAPH,
    ...(o.token ? { headers: { authorization: `Bearer ${o.token}` } } : {}),
    explain: ({ status, headers, json }) => {
      const e = (json as GraphError | undefined)?.error;
      if (!e || typeof e !== 'object') return undefined;
      const code = Number(e.code);
      const more = { status, code: [code, e.error_subcode].filter((x) => x !== undefined).join('/') };
      if (code === 190 || code === 102) return new Problem('key', 'Meta doesn\'t accept the token any more. Make a new one and paste it here.', more);
      if (LIMITS.has(code) || (code >= 80_000 && code <= 80_014)) return new Problem('limit', 'Meta asks for a pause.', { ...more, retryAt: new Date(ctx.now().getTime() + pause(headers) * 60_000) });
      if (code === 10 || code === 3 || (code >= 200 && code <= 299)) return new Problem('permission', o.denied, more);
      if (code === 100 && e.error_subcode === 33) return new Problem('gone', 'Meta doesn\'t find this any more, or the token has no right to it.', more);
      if (code === 100 && status === 400) return new Problem('service', 'Meta didn\'t accept the request (400, code 100).', more);
      return undefined;
    },
  });
}

/** Only addresses of Meta itself get the token. */
export const metaOwn = (address: string): boolean => {
  if (!URL.canParse(address)) return false;
  const u = new URL(address);
  return u.protocol === 'https:' && /(^|\.)(facebook\.com|fbsbx\.com|fbcdn\.net|whatsapp\.net|instagram\.com|cdninstagram\.com)$/.test(u.hostname);
};

/** For `check`: the proof of the address (GET), or the signature of a message (POST). Anything else throws WrongSignature. */
export function metaCheck(ctx: Ctx, request: HookRequest, ...appSecrets: readonly string[]): Checked {
  if (request.method === 'GET') {
    if (request.query['hub.mode'] !== 'subscribe' || !sameSecret(request.query['hub.verify_token'] ?? '', ctx.webhookKey)) throw new WrongSignature('The verify token is not the one of this connection.');
    return { reply: { status: 200, headers: { 'content-type': 'text/plain' }, body: (request.query['hub.challenge'] ?? '').replace(/[^\w.-]/g, '') }, skip: true };
  }
  const signature = request.headers['x-hub-signature-256'];
  const fits = appSecrets.filter(Boolean).some((key) => sameSecret((signature ?? '').trim().toLowerCase(), `sha256=${hmac('sha256', key, request.body)}`));
  if (!fits) throw new WrongSignature();
  return {};
}

export type Entry<T> = { readonly id: string; readonly time?: number } & T;

/** For `receive`: what a request holds about `object`, such as "page". */
export function metaEntries<T>(request: HookRequest, object: string): ReadonlyArray<Entry<T>> {
  const body = bodyJson<{ object?: string; entry?: ReadonlyArray<Entry<T>> }>(request);
  if (!body || typeof body !== 'object') throw new Problem('format', 'Meta sent a message that can\'t be read.');
  return body.object === object && Array.isArray(body.entry) ? body.entry : [];
}

/**
 * Asks Meta to send what happens at `id` (a Page, an Instagram or a WhatsApp account) to this app. Meta stops doing so
 * when nobody answered for an hour, so every run asks. Asking twice does no harm. `steps`: what to do if Meta refuses.
 */
export async function switchOn(http: Http, id: string, steps: string, fields: readonly string[] = []): Promise<void> {
  const refused = (more?: Problem['more']) => new Problem('setup', `Meta doesn't send new things by itself, and refused to switch that on. ${steps}`, more);
  let done: unknown;
  try {
    done = (await http.json<{ success?: unknown }>(`/${encodeURIComponent(id)}/subscribed_apps`, { method: 'POST', ...(fields.length ? { query: { subscribed_fields: fields.join(',') } } : {}) })).success;
  } catch (err) {
    if (isGeneral(err)) throw err;
    throw refused((err as Problem).more);
  }
  if (String(done) !== 'true') throw refused();
}

/** A stream that only stops itself. If Meta as a whole is in trouble, the run fails instead. */
export const alone = (care: Care, probe: () => Promise<unknown>, s: Stream): Stream => ({
  key: s.key,
  name: s.name,
  async *walk(cursor, older) {
    try {
      for await (const x of s.walk(cursor, older)) {
        // A place says that Meta answered, also when there was nothing new. Nobody asks for what stands behind the last one.
        if (isCursor(x)) care.works(s.key);
        yield x;
      }
      care.works(s.key);
    } catch (err) {
      if (!isGeneral(err)) await probe();
      await care.only(s.key, s.name, err);
    }
  },
});

const ENDINGS: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/3gpp': '.3gp', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a',
  'audio/aac': '.aac', 'audio/amr': '.amr', 'application/pdf': '.pdf', 'text/plain': '.txt',
};
export const endingOf = (type?: string): string => ENDINGS[(type ?? '').split(';')[0].trim().toLowerCase()] ?? '';

export interface Paging {
  readonly cursors?: { readonly after?: string };
  readonly next?: string;
}
/** The mark of the next page. The address in `next` holds the token, so it is never kept. */
export const nextMark = (p?: Paging): string | undefined => (p?.next ? (p.cursors?.after ?? (URL.canParse(p.next) ? new URL(p.next).searchParams.get('after') : null) ?? undefined) : undefined);

/** Meta writes times as 2026-03-01T10:00:00+0000, or as seconds or milliseconds since 1970. */
export function metaTime(v?: string | number): string | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  const t = Number.isFinite(n) ? new Date(n > 1e11 ? n : n * 1000) : new Date(v);
  return Number.isNaN(t.getTime()) ? undefined : t.toISOString();
}

/** How a file is given to the archive: by `care.file` in a look, by `hookFile` after a webhook. */
export type GiveFile = (name: string, type: string | undefined, open: () => Promise<Bytes>) => Attachment;

/** A picture or video from Meta's own servers. Its address holds for a few days and needs no token. */
export function metaFile(ctx: Ctx, give: GiveFile, name: string, url?: string, type?: string): Attachment[] {
  if (!url || !metaOwn(url)) return [];
  const http = ctx.http.with({
    explain: ({ status }) => {
      if (status === 404 || status === 410) return new Problem('gone', 'Meta doesn\'t give this file any more.', { status });
      // An address that has run out. The next try asks Meta for a fresh one.
      return status === 403 ? new Problem('format', 'Meta didn\'t give this file at its address.', { status }) : undefined;
    },
  });
  return [give(name, type, () => http.stream(url))];
}

export const unixTime = (seconds: string | number): string => new Date(Number(seconds) * 1000).toISOString();
