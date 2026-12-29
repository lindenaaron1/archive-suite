/** The files of the index a search has opened lately, kept on the machine's own disk as long as there is room. */
import { mkdirSync, rmSync, statfsSync } from 'node:fs';
import path from 'node:path';
import type { Files } from '../store/types.js';
import { download, type SegmentInfo } from './indexer.js';
import { Segment } from './segment.js';
import { clearLeft, diskFull, ownFolder } from './temporary.js';

/** All copies together. In AWS the disk of the function has 10 GB. */
const MOST = 8 * 1024 ** 3;
/** Stays free on the disk. */
const SPARE = 300 * 1024 ** 2;

/** The time a request has was over before the file was there. */
export class TimeUp extends Error {}

interface Copy {
  readonly file: string;
  readonly bytes: number;
  readonly ready: Promise<Segment>;
  readonly stop: AbortController;
  segment?: Segment;
  users: number;
  used: number;
}

export class Copies {
  private readonly all = new Map<string, Copy>();
  private readonly folder = ownFolder('archive-search-');
  private count = 0;
  constructor(private readonly from: Files, private readonly most = MOST) {}

  /** Opens one file and works on it. It isn't cleared away meanwhile. Throws `TimeUp` if it isn't there at `until`. */
  async use<T>(info: SegmentInfo, until: number, work: (s: Segment) => T): Promise<T> {
    const c = this.all.get(info.key) ?? this.fetch(info);
    c.users += 1;
    c.used = ++this.count;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_ok, no) => {
      if (Number.isFinite(until)) timer = setTimeout(() => no(new TimeUp()), Math.max(0, until - Date.now()));
    });
    try {
      return work(c.segment ?? (await Promise.race([c.ready, late])));
    } finally {
      clearTimeout(timer);
      c.users -= 1;
      // Nobody waits for it any more.
      if (!c.users && !c.segment) {
        this.forget(info.key, c);
        c.stop.abort();
      }
    }
  }

  private fetch(info: SegmentInfo): Copy {
    mkdirSync(this.folder, { recursive: true });
    this.makeRoom(info.bytes);
    const file = path.join(this.folder, `${++this.count}.db`);
    const stop = new AbortController();
    const ready = download(this.from, info.key, file, stop.signal).then(
      () => {
        stop.signal.throwIfAborted();
        return (c.segment = new Segment(file, true));
      },
    ).catch((err: unknown) => {
      this.forget(info.key, c);
      rmSync(file, { force: true });
      throw err;
    });
    ready.catch(() => undefined); // told to those who wait
    const c: Copy = { file, bytes: info.bytes, ready, stop, users: 0, used: 0 };
    this.all.set(info.key, c);
    return c;
  }

  /** Clears away what was not used for the longest time. */
  private makeRoom(bytes: number): void {
    const space = () => {
      const disk = statfsSync(this.folder);
      return disk.bavail * disk.bsize - SPARE;
    };
    let free = space();
    if (free < bytes) {
      clearLeft('archive-search-');
      free = space();
    }
    let together = 0;
    for (const c of this.all.values()) {
      together += c.bytes;
      if (!c.segment) free -= c.bytes;
    }
    for (const [key, c] of [...this.all].filter(([, x]) => x.segment && !x.users).sort((a, b) => a[1].used - b[1].used)) {
      if (free >= bytes && together + bytes <= this.most) return;
      this.drop(key, c);
      free += c.bytes;
      together -= c.bytes;
    }
    // The copies in use go away when their work is done, so a later try can go well.
    if (free < bytes) throw diskFull();
  }

  /** Clears away what the index no longer has. */
  keepOnly(keys: ReadonlySet<string>): void {
    for (const [key, c] of this.all) if (!keys.has(key) && !c.users) this.drop(key, c);
  }

  /** The copy of this file is no good. */
  throwAway(key: string): void {
    const c = this.all.get(key);
    if (c && !c.users) this.drop(key, c);
  }

  private forget(key: string, c: Copy): void {
    if (this.all.get(key) === c) this.all.delete(key);
  }
  private drop(key: string, c: Copy): void {
    this.forget(key, c);
    if (!c.segment) return c.stop.abort();
    c.segment.close();
    rmSync(c.file, { force: true });
  }

  close(): void {
    for (const [key, c] of this.all) this.drop(key, c);
    try {
      rmSync(this.folder, { recursive: true, force: true });
    } catch {
      // A file that was just being fetched is still open for a moment. It lies in the folder for temporary files.
    }
  }
}
