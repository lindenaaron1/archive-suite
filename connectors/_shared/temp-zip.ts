/** A ZIP file that can be too large for the memory: it is written into the temporary folder and read from there, piece by piece. A small one stays in memory. */
import { mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Problem } from '../../core/contract.js';
import { TOO_LARGE } from '../../core/http.js';
import { Gathered, openZip, type ZipEntry } from '../../core/zip.js';

/** The program has 2 GB of temporary storage for one run, and other files stand there too. */
export const TEMP_ROOM = 1200 * 1024 * 1024;
/** Up to this size it is held in memory. A look at new messages mostly gives a small one, and files take longer than reading it. */
const HELD = 4 * 1024 * 1024;

export interface TempZip {
  readonly entries: readonly ZipEntry[];
  /** Frees the room. The entries can't be read any more afterwards. */
  close(): Promise<void>;
}

/** Throws a Problem with the code TOO_LARGE when the file is larger than `most`. */
export async function tempZip(from: AsyncIterable<Uint8Array>, most = TEMP_ROOM, held = HELD): Promise<TempZip> {
  let folder: string | undefined;
  let file: FileHandle | undefined;
  const close = async () => {
    await file?.close().catch(() => undefined);
    if (folder) await rm(folder, { recursive: true, force: true });
  };
  try {
    const small = new Gathered(held);
    let size = 0;
    const write = async (piece: Uint8Array, to: number) => {
      for (let at = 0; at < piece.length; ) at += (await file!.write(piece, at, piece.length - at, to + at)).bytesWritten;
    };
    for await (const piece of from) {
      if (size + piece.length > most) throw new Problem('format', `The export is larger than ${Math.round(most / 1024 / 1024)} MB.`, { code: TOO_LARGE });
      if (!file && size + piece.length <= held) small.add(piece);
      else {
        if (!file) {
          folder = await mkdtemp(path.join(tmpdir(), 'archive-zip-'));
          file = await open(path.join(folder, 'export.zip'), 'w+');
          await write(small.all(), 0);
        }
        await write(piece, size);
      }
      size += piece.length;
    }
    if (!file) return { entries: await openZip(small.all()), close };
    const kept = file;
    const read = async (a: number, b: number): Promise<Uint8Array> => {
      const out = Buffer.alloc(b - a);
      let n = 0;
      while (n < out.length) {
        const { bytesRead } = await kept.read(out, n, out.length - n, a + n);
        if (!bytesRead) break;
        n += bytesRead;
      }
      return out.subarray(0, n);
    };
    return { entries: await openZip({ size, read }), close };
  } catch (err) {
    await close();
    throw err;
  }
}
