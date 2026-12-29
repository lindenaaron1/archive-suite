/** Signatures and sums with the browser's own functions. They give what `signDevice` of core/webhook.ts gives. */

const hex = (b: ArrayBuffer): string => Array.from(new Uint8Array(b), (n) => n.toString(16).padStart(2, '0')).join('');
const bytes = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);

/**
 * The key as the browser keeps it: it can sign, and the browser gives it to no page and no script. In the files of the
 * browser's profile it isn't encrypted, so whoever can open that folder can read it.
 */
export const signingKey = (key: string): Promise<CryptoKey> => crypto.subtle.importKey('raw', bytes(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

/** "sha256=" + HMAC-SHA256(key, time + "." + METHOD + "." + path + "." + body). */
export async function sign(key: CryptoKey, time: string, method: string, path: string, body: string): Promise<string> {
  return `sha256=${hex(await crypto.subtle.sign('HMAC', key, bytes(`${time}.${method}.${path}.${body}`)))}`;
}

export const sha256 = async (data: string | ArrayBuffer): Promise<string> => hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? bytes(data) : data));
