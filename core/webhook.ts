/**
 * Signatures of webhooks. Every service signs in its own way; these parts cover them. Compare first, read after:
 * a request with a wrong signature throws WrongSignature and nothing of it is kept.
 */
import { createHmac, createPublicKey, verify } from 'node:crypto';
import { WrongSignature, type HookRequest } from './contract.js';
import { sameSecret, toBytes } from './ids.js';

export type HmacName = 'sha1' | 'sha256' | 'sha512';

export function hmac(algorithm: HmacName, key: string | Uint8Array, text: string | Uint8Array, as: 'hex' | 'base64' | 'base64url' = 'hex'): string {
  return createHmac(algorithm, key).update(text).digest(as);
}

export interface HmacCheck {
  readonly key: string | Uint8Array;
  /** What was signed, exactly as the service says: often the body, or time + "." + body. */
  readonly signed: string | Uint8Array;
  /** The signature that came with the request. Undefined is refused. */
  readonly signature: string | undefined;
  readonly algorithm?: HmacName;
  readonly encoding?: 'hex' | 'base64' | 'base64url';
  /** Text in front of the signature: "sha256=", "v0=". */
  readonly prefix?: string;
}

/** Throws WrongSignature unless the signature is right. */
export function checkHmac(c: HmacCheck): void {
  if (!c.key || c.key.length === 0) throw new WrongSignature('This connection has no key to check the signature with.');
  const wanted = (c.prefix ?? '') + hmac(c.algorithm ?? 'sha256', c.key, c.signed, c.encoding ?? 'hex');
  const got = (c.signature ?? '').trim();
  if (!sameSecret(c.encoding === undefined || c.encoding === 'hex' ? got.toLowerCase() : got, wanted)) throw new WrongSignature();
}

/** Refuses a time stamp that is more than `minutes` off, so that an old request can't be sent again. Seconds or milliseconds since 1970, or ISO. */
export function checkTime(stamp: string | undefined, now: Date, minutes = 5): void {
  const n = Number(stamp);
  const at = !stamp ? Number.NaN : Number.isFinite(n) ? (n > 1e11 ? n : n * 1000) : Date.parse(stamp);
  if (Number.isNaN(at) || Math.abs(now.getTime() - at) > minutes * 60_000) throw new WrongSignature('The time stamp of this message is missing or too old.');
}

/** An Ed25519 signature (hex or base64) with the service's public key: 32 bytes as hex or base64, or PEM. */
export function checkEd25519(publicKey: string, signed: string | Uint8Array, signature: string | undefined): void {
  const raw = (s: string) => Buffer.from(s, /^[0-9a-f]+$/i.test(s) && s.length % 2 === 0 ? 'hex' : 'base64');
  let ok = false;
  try {
    const key = publicKey.includes('BEGIN')
      ? createPublicKey(publicKey)
      : createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw(publicKey)]), format: 'der', type: 'spki' });
    ok = verify(null, toBytes(signed), key, raw(signature ?? ''));
  } catch {
    ok = false;
  }
  if (!ok) throw new WrongSignature();
}

/** The body as text and as JSON. */
export const bodyText = (r: Pick<HookRequest, 'body'>): string => Buffer.from(r.body).toString('utf8');
export function bodyJson<T = any>(r: Pick<HookRequest, 'body'>): T | undefined {
  try {
    return JSON.parse(bodyText(r)) as T;
  } catch {
    return undefined;
  }
}

// --- The archive's own signed webhook ------------------------------------------------------------------------------------
// For feeds without a format of their own, for automation services and for own programs. The steps of the connection
// "Signed webhook" (connectors/_rows/signed-webhook.json) tell a person how to sign, with a value to check against.

export const TIME_HEADER = 'x-archive-time';
export const SIGNATURE_HEADER = 'x-archive-signature';

/** "sha256=" + HMAC-SHA256(key, time + "." + body) as hex. `time` is in seconds since 1970. */
export function signBody(key: string, time: string | number, body: string | Uint8Array): string {
  return `sha256=${hmac('sha256', key, Buffer.concat([Buffer.from(`${time}.`), toBytes(body)]))}`;
}

export function checkOwnSignature(key: string, request: Pick<HookRequest, 'headers' | 'body'>, now: Date): void {
  const time = request.headers[TIME_HEADER];
  checkTime(time, now);
  if (!key || !sameSecret(signBody(key, time!, request.body), (request.headers[SIGNATURE_HEADER] ?? '').trim().toLowerCase())) throw new WrongSignature();
}

/**
 * Phones, the computer helper and the browser button sign the way and the path too:
 * "sha256=" + HMAC-SHA256(key, time + "." + METHOD + "." + path + "." + body). The path starts with "/device/", without a query.
 */
export function signDevice(key: string, time: string | number, method: string, path: string, body: string | Uint8Array): string {
  return `sha256=${hmac('sha256', key, Buffer.concat([Buffer.from(`${time}.${method.toUpperCase()}.${path}.`), toBytes(body)]))}`;
}
