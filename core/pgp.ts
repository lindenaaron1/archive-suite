/** Opens files that a service locked with the person's PGP key. */
import { Readable } from 'node:stream';
import { Problem } from './contract.js';

export interface PgpKey {
  /** The private key as text, "-----BEGIN PGP PRIVATE KEY BLOCK-----". */
  readonly privateKey: string;
  readonly passphrase?: string;
}

/**
 * The most an opened file may hold. The file is opened piece by piece, so only what comes out is held in memory, and
 * the function that reads files has 1,024 MB for it and for the reader behind it. A larger file is kept as it came.
 */
export const MOST_OPENED = 250 * 1024 * 1024;

/**
 * The opened file in pieces. The locked file is read as a stream, and a file made for another key is known from its
 * first bytes, before the rest is fetched. Nothing of the result is handed on before all of it has been checked.
 */
export async function openPgp(source: Uint8Array | AsyncIterable<Uint8Array>, k: PgpKey, most = MOST_OPENED): Promise<Uint8Array[]> {
  const pgp = await import('openpgp');
  let key;
  try {
    key = await pgp.readPrivateKey({ armoredKey: k.privateKey.replace(/\\n/g, '\n').trim() });
    if (!key.isDecrypted()) key = await pgp.decryptKey({ privateKey: key, passphrase: k.passphrase ?? '' });
  } catch {
    throw new Problem('setup', 'The PGP key can\'t be opened. Paste the whole private key and check its passphrase.');
  }

  // A fault of the place the file comes from is no fault of the file. It is kept here and thrown as it is.
  let fromSource: { readonly error: unknown } | undefined;
  const it = source instanceof Uint8Array ? (async function* () { yield source; })() : source[Symbol.asyncIterator]();
  const next = async (): Promise<IteratorResult<Uint8Array>> => {
    try {
      return await it.next();
    } catch (error) {
      fromSource = { error };
      throw error;
    }
  };
  const first = await next();
  const start = first.done ? new Uint8Array() : first.value;
  const again = async function* (): AsyncGenerator<Uint8Array> {
    try {
      if (!first.done) yield start;
      for (let r = first.done ? first : await next(); !r.done; r = await next()) yield r.value;
    } finally {
      await it.return?.();
    }
  };
  const armored = Buffer.from(start.subarray(0, 64)).toString('latin1').includes('-----BEGIN PGP');
  const bytes = Readable.toWeb(Readable.from(again(), { objectMode: true })) as ReadableStream<Uint8Array>;
  const failed = (problem: Problem): unknown => (fromSource ? fromSource.error : problem);

  let message;
  try {
    message = armored ? await pgp.readMessage({ armoredMessage: bytes.pipeThrough(new TextDecoderStream('latin1') as never) as never }) : await pgp.readMessage({ binaryMessage: bytes as never });
  } catch {
    await bytes.cancel().catch(() => undefined);
    throw failed(new Problem('format', 'The PGP file is damaged.'));
  }
  const forWhom = message.getEncryptionKeyIDs().map((id) => id.toHex());
  const mine = new Set(key.getKeys().map((x) => x.getKeyID().toHex()));
  if (forWhom.length && !forWhom.some((id) => mine.has(id) || /^0+$/.test(id))) {
    await bytes.cancel().catch(() => undefined);
    throw failed(new Problem('key', 'The PGP file was made for another key. Give the service your public key again, or enter the key it was made for.'));
  }
  try {
    const out = await pgp.decrypt({ message, decryptionKeys: key, format: 'binary', config: { allowUnauthenticatedStream: true } });
    const opened: Uint8Array[] = [];
    let size = 0;
    for await (const piece of out.data as unknown as AsyncIterable<Uint8Array>) {
      size += piece.length;
      if (size > most) throw new Problem('format', `The PGP file holds more than ${Math.round(most / 1024 / 1024)} MB when it is opened. That is too much to be read here.`);
      opened.push(piece);
    }
    return opened;
  } catch (err) {
    await bytes.cancel().catch(() => undefined);
    if (fromSource) throw fromSource.error;
    if (err instanceof Problem) throw err;
    throw /session key/i.test((err as Error).message) ? new Problem('key', 'The PGP file was made for another key. Give the service your public key again, or enter the key it was made for.') : new Problem('format', 'The PGP file is damaged.');
  }
}
