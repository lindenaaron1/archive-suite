/**
 * Opens the keys of an encrypted iPhone backup with the backup password.
 *
 * Apple publishes the idea (Apple Platform Security, "Keybags for Data Protection": the backup keybag is protected by the
 * password run through PBKDF2), not the layout of the file. The layout used here is the one others have worked out and
 * described in public; no code was taken from any of them:
 *   - "iPhone data protection in depth", J.-B. Bédrune and J. Sigwald, and the notes of their iphone-dataprotection project
 *   - the answer "How to decrypt an encrypted Apple iTunes iPhone backup?" on Stack Overflow, which adds the second
 *     PBKDF2 round and the encrypted Manifest.db of iOS 10.2 and later
 *
 * The layout: `BackupKeyBag` in Manifest.plist is a row of entries, each a name of four letters, a length of four bytes
 * (big end first) and the value. First come the entries of the bag itself (VERS, TYPE, UUID, HMCK, WRAP, SALT, ITER, and
 * since iOS 10.2 DPWT, DPIC, DPSL). Every further UUID starts one class key with CLAS, WRAP, KTYP and WPKY, the wrapped key.
 *
 * The password becomes a key in two steps: PBKDF2-HMAC-SHA256(password, DPSL, DPIC) gives 32 bytes, and
 * PBKDF2-HMAC-SHA1(those, SALT, ITER) gives the 32 bytes that unwrap each class key by AES key wrap (RFC 3394).
 * Older backups know only the second step, with the password itself. A class key unwraps the key of each file in turn.
 */
import { createDecipheriv, pbkdf2 } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(pbkdf2);
/** The start value that RFC 3394 lays down. Unwrapping checks it, so a wrong key is noticed. */
const WRAP_START = Buffer.from('a6a6a6a6a6a6a6a6', 'hex');
/** Bit in WRAP: this class key is wrapped with the key made from the password. */
const WRAPPED_BY_PASSWORD = 2;

export class WrongPassword extends Error {
  constructor() {
    super('This password does not open the backup.');
  }
}
export class KeybagError extends Error {}

interface ClassKey {
  readonly wrap: number;
  readonly wrapped?: Buffer;
}
export interface Keybag {
  readonly salt: Buffer;
  readonly rounds: number;
  /** Since iOS 10.2. */
  readonly firstSalt?: Buffer;
  readonly firstRounds?: number;
  readonly classes: ReadonlyMap<number, ClassKey>;
}
/** Class keys, opened. */
export type Keys = ReadonlyMap<number, Buffer>;

export function parseKeybag(data: Uint8Array): Keybag {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const head = new Map<string, Buffer>();
  const classes = new Map<number, ClassKey>();
  let current: { clas?: number; wrap?: number; wrapped?: Buffer } | undefined;
  const finish = () => {
    if (current?.clas !== undefined) classes.set(current.clas, { wrap: current.wrap ?? 0, wrapped: current.wrapped });
  };
  for (let at = 0; at + 8 <= b.length; ) {
    const tag = b.subarray(at, at + 4).toString('latin1');
    const length = b.readUInt32BE(at + 4);
    const value = b.subarray(at + 8, at + 8 + length);
    if (value.length !== length) throw new KeybagError('The keys of this backup are cut off.');
    at += 8 + length;
    const number = () => (value.length === 4 ? value.readUInt32BE(0) : 0);
    if (tag === 'UUID' && head.has('UUID')) {
      finish();
      current = {};
    } else if (current && tag === 'CLAS') current.clas = number();
    else if (current && tag === 'WRAP') current.wrap = number();
    else if (current && tag === 'WPKY') current.wrapped = Buffer.from(value);
    else if (!current) head.set(tag, Buffer.from(value));
  }
  finish();
  const salt = head.get('SALT');
  const rounds = head.get('ITER')?.readUInt32BE(0);
  if (!salt || !rounds || !classes.size) throw new KeybagError('The keys of this backup could not be read.');
  const firstSalt = head.get('DPSL');
  const firstRounds = head.get('DPIC')?.readUInt32BE(0);
  return { salt, rounds, ...(firstSalt && firstRounds ? { firstSalt, firstRounds } : {}), classes };
}

/** AES key wrap, RFC 3394, backwards. Throws if the key doesn't fit. */
export function unwrap(key: Uint8Array, wrapped: Uint8Array): Buffer {
  if (key.length !== 32 || wrapped.length < 24 || wrapped.length % 8 !== 0) throw new KeybagError('A key of this backup has the wrong length.');
  const d = createDecipheriv('id-aes256-wrap', key, WRAP_START);
  return Buffer.concat([d.update(wrapped), d.final()]);
}

/** The class keys, opened with the password. Takes some seconds: Apple asks for ten million rounds. */
export async function unlock(bag: Keybag, password: string): Promise<Keys> {
  const typed = Buffer.from(password, 'utf8');
  const first = bag.firstSalt && bag.firstRounds ? await derive(typed, bag.firstSalt, bag.firstRounds, 32, 'sha256') : typed;
  const key = await derive(first, bag.salt, bag.rounds, 32, 'sha1');
  const keys = new Map<number, Buffer>();
  for (const [clas, c] of bag.classes) {
    if (!c.wrapped || !(c.wrap & WRAPPED_BY_PASSWORD)) continue;
    try {
      keys.set(clas, unwrap(key, c.wrapped));
    } catch {
      throw new WrongPassword();
    }
  }
  if (!keys.size) throw new KeybagError('This backup has no key that a password opens.');
  return keys;
}

/**
 * The key of one file. Its wrapped key comes with the number of its class in front: four bytes, small end first, in
 * `ManifestKey`; in the record of a file the class stands in a field of its own and the same four bytes are skipped.
 */
export function fileKey(keys: Keys, clas: number, wrapped: Uint8Array): Buffer {
  const classKey = keys.get(clas);
  if (!classKey) throw new KeybagError('This backup uses a key that the password does not open.');
  try {
    return unwrap(classKey, wrapped);
  } catch {
    throw new KeybagError('A key of this backup is damaged.');
  }
}
