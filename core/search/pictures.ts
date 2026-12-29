/**
 * Reads the words in pictures with Tesseract, on this machine: nothing is sent anywhere and nothing is loaded while it runs.
 * What it finds may hold mistakes, so it is kept apart from the item and always shown with that note.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { Worker } from 'tesseract.js';
import { asset } from '../assets.js';
import type { Deps, Row } from '../store/types.js';
import { readItem } from '../archive.js';
import { pictureTextKey, type Item, type ItemFile } from '../item.js';
import { tidyText } from '../text.js';
import { kindOf } from './extract.js';

/** Smaller ones are logos and dots, larger ones would take minutes. */
const SMALLEST = 3 * 1024;
const LARGEST = 15 * 1024 * 1024;
const MOST_PIXELS = 40_000_000;
const TIME = 90_000;
/** Tesseract's own number for how sure it is, 0 to 100. Below this it is mostly noise. */
const SURE = 40;

export const READ_BY_COMPUTER = 'Read by the computer out of a picture. It may hold mistakes.';

export interface PictureText {
  readonly path: string;
  readonly name: string;
  readonly text: string;
  readonly sure: number;
}

/** Pictures of an item worth reading. A picture of a page whose words were taken from the page itself is left out. */
export function picturesOf(item: Item): ItemFile[] {
  if (item.extra?.pagePicture === true) return [];
  return item.files.filter((f) => kindOf(f.name, f.type) === 'picture' && f.type !== 'image/gif' && f.size >= SMALLEST && f.size <= LARGEST);
}

/** Width and height out of the first bytes, for the kinds that are read; undefined if they can't be told. */
export function pixelsOf(b: Uint8Array): { width: number; height: number } | undefined {
  const v = Buffer.from(b.buffer, b.byteOffset, b.length);
  if (v.length > 24 && v.readUInt32BE(0) === 0x89504e47) return { width: v.readUInt32BE(16), height: v.readUInt32BE(20) };
  if (v.length > 26 && v.toString('latin1', 0, 2) === 'BM') return { width: v.readInt32LE(18), height: Math.abs(v.readInt32LE(22)) };
  if (v.length > 30 && v.toString('latin1', 8, 12) === 'WEBP') {
    const k = v.toString('latin1', 12, 16);
    if (k === 'VP8X') return { width: 1 + v.readUIntLE(24, 3), height: 1 + v.readUIntLE(27, 3) };
    if (k === 'VP8 ') return { width: v.readUInt16LE(26) & 0x3fff, height: v.readUInt16LE(28) & 0x3fff };
    if (k === 'VP8L') return { width: 1 + (v.readUInt32LE(21) & 0x3fff), height: 1 + ((v.readUInt32LE(21) >> 14) & 0x3fff) };
  }
  if (v.length > 4 && v.readUInt16BE(0) === 0xffd8) {
    for (let p = 2; p + 9 < v.length; ) {
      if (v[p] !== 0xff) return undefined;
      const m = v[p + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: v.readUInt16BE(p + 7), height: v.readUInt16BE(p + 5) };
      p += 2 + v.readUInt16BE(p + 2);
    }
  }
  return undefined;
}

export class PictureReader {
  private worker: Promise<Worker> | undefined;

  private start(): Promise<Worker> {
    return (this.worker ??= (async () => {
      const { createWorker } = await import('tesseract.js');
      return createWorker('eng', 1, {
        workerPath: asset('tesseract-worker.cjs', 'tesseract.js/src/worker-script/node/index.js'),
        langPath: path.dirname(asset('eng.traineddata.gz', '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz')),
        cacheMethod: 'none',
        gzip: true,
        errorHandler: () => undefined,
      });
    })());
  }

  /** The words in one picture, "" if there are none or it can't be read. */
  async read(data: Uint8Array): Promise<{ text: string; sure: number }> {
    const none = { text: '', sure: 0 };
    const size = pixelsOf(data);
    if (!size || size.width < 60 || size.height < 20 || size.width * size.height > MOST_PIXELS) return none;
    let timer: NodeJS.Timeout | undefined;
    try {
      const worker = await this.start();
      const late = new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), TIME)));
      const r = await Promise.race([worker.recognize(Buffer.from(data)), late]);
      if (!r) {
        await this.close(); // it is still busy with this picture
        return none;
      }
      const text = tidyText(r.data.text, 50_000).text;
      return r.data.confidence >= SURE && /[\p{L}\p{N}]{2}/u.test(text) ? { text, sure: Math.round(r.data.confidence) } : none;
    } catch {
      await this.close();
      return none;
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    const w = this.worker;
    this.worker = undefined;
    await w?.then((x) => x.terminate()).catch(() => undefined);
  }
}

const textKey = pictureTextKey;

/** What was read in the pictures of an item; undefined as long as nobody looked. */
export async function readPictureTexts(deps: Pick<Deps, 'index'>, id: string): Promise<PictureText[] | undefined> {
  const b = await deps.index.read(textKey(id));
  return b ? (JSON.parse(Buffer.from(b).toString('utf8')) as PictureText[]) : undefined;
}

/** Puts an item on the list of those whose pictures are to be read. */
export const askForPictures = (deps: Pick<Deps, 'table'>, item: Item): Promise<void> => deps.table.put({ pk: 'PICQ', sk: `${item.capturedAt}#${item.id}`, id: item.id });

/** Reads the pictures that wait, until the time is up. Each item is then indexed once more, with the new words. */
export async function runPictures(deps: Pick<Deps, 'archive' | 'index' | 'table' | 'now' | 'log'>, budgetMs: number, reader = new PictureReader()): Promise<{ read: number; more: boolean }> {
  const until = Date.now() + budgetMs;
  let read = 0;
  let more = false;
  try {
    for (;;) {
      const { rows } = await deps.table.query<Row & { id: string; tries?: number }>('PICQ', { limit: 20 });
      if (!rows.length) break;
      for (const row of rows) {
        if (Date.now() > until - TIME) {
          more = true;
          break;
        }
        // A picture that brings the program down is given up after three times.
        await deps.table.change(row.pk, row.sk, { add: { tries: 1 } });
        const found = await readItem(deps, row.id);
        const texts: PictureText[] = [];
        if (found && (row.tries ?? 0) < 3) {
          for (const f of picturesOf(found.item)) {
            const data = await deps.archive.read(found.row.folder + f.path);
            const t = data ? await reader.read(data) : { text: '', sure: 0 };
            if (t.text) texts.push({ path: f.path, name: f.name, ...t });
          }
          await deps.index.put(textKey(row.id), Buffer.from(JSON.stringify(texts)), { type: 'application/json' });
          await deps.table.put({ pk: 'INDEXQ', sk: `${found.item.capturedAt}#${row.id}#${randomBytes(3).toString('hex')}`, id: row.id, folder: found.row.folder, again: true });
          read += 1;
        }
        await deps.table.remove(row.pk, row.sk);
      }
      if (more) break;
    }
  } finally {
    await reader.close();
  }
  // The words wait for the index now. The clock starts it within a minute.
  if (read) deps.log({ event: 'pictures', read, more });
  return { read, more };
}
