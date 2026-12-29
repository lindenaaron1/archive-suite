/**
 * What the button keeps on this computer: its key, and pages that wait until the archive has them. Pages are encrypted
 * (AES-256-GCM), and the key for that lies in the same store: no page and no script gets it, but whoever can open the
 * folder of the browser's profile has both. Pages are deleted as soon as the archive has them.
 */
import type { Connection } from './archive.js';

export interface WaitingFile {
  readonly name: string;
  readonly type: string;
  readonly sha256: string;
  readonly size: number;
}
/** What is encrypted: everything that says which page it is. */
export interface PageFacts {
  readonly url: string;
  readonly title: string;
  readonly takenAt: string;
  readonly text: string;
  readonly files: readonly WaitingFile[];
  readonly extra: Readonly<Record<string, string | number | boolean>>;
}
/** What stands beside it in the open. */
export interface Waiting {
  readonly id: string;
  readonly at: string;
  readonly size: number;
  /** The address of the archive it was made for. */
  readonly to: string;
  readonly tries: number;
  readonly why?: string;
  /** The archive has it and is at work on it. */
  readonly there?: boolean;
  /** The archive will never take it, for the reason in `why`. It stays until the person deletes it. */
  readonly refused?: boolean;
  /** Seconds the clock of this computer was ahead when the page was first sent, if it was wrong. */
  readonly clock?: number;
}
/** The archive a page was made for isn't connected any more. */
export class OtherArchive extends Error {}
interface Sealed {
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly data: ArrayBuffer;
}

const done = <T>(r: IDBRequest<T>) =>
  new Promise<T>((ok, bad) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => bad(r.error);
  });
const through = (t: IDBTransaction) =>
  new Promise<void>((ok, bad) => {
    t.oncomplete = () => ok();
    t.onerror = t.onabort = () => bad(t.error);
  });

export class Store {
  private constructor(private readonly db: IDBDatabase) {}

  static async open(name = 'archive-suite'): Promise<Store> {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('keys');
      r.result.createObjectStore('waiting', { keyPath: 'id' });
      r.result.createObjectStore('sealed');
    };
    const db = await done(r);
    db.onversionchange = () => db.close();
    return new Store(db);
  }

  private read<T>(from: string, key: string): Promise<T | undefined> {
    return done(this.db.transaction(from).objectStore(from).get(key) as IDBRequest<T | undefined>);
  }

  connection(): Promise<Connection | undefined> {
    return this.read<Connection>('keys', 'connection');
  }
  /**
   * Connects, unless pages wait here that were made for another archive. Then it gives their number and changes nothing;
   * `move` says that they go to this one.
   */
  async connect(c: Connection, move = false): Promise<number> {
    const t = this.db.transaction(['keys', 'waiting'], 'readwrite');
    const waiting = t.objectStore('waiting');
    const others = ((await done(waiting.getAll())) as Waiting[]).filter((w) => w.to !== c.address);
    if (!others.length || move) {
      for (const w of others) waiting.put({ ...w, to: c.address });
      t.objectStore('keys').put(c, 'connection');
    }
    await through(t);
    return move ? 0 : others.length;
  }
  /** Forgets the key and every page that waits. */
  async forget(): Promise<void> {
    const t = this.db.transaction(['keys', 'waiting', 'sealed'], 'readwrite');
    for (const s of ['keys', 'waiting', 'sealed']) t.objectStore(s).clear();
    await through(t);
  }

  private async lock(): Promise<CryptoKey> {
    const have = await this.read<CryptoKey>('keys', 'lock');
    if (have) return have;
    const made = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const t = this.db.transaction('keys', 'readwrite');
    // Two at once: the first one counts.
    const s = t.objectStore('keys');
    const there = (await done(s.get('lock'))) as CryptoKey | undefined;
    if (!there) s.put(made, 'lock');
    await through(t);
    return there ?? made;
  }

  /** Puts a page here for the archive at `to`. If that one isn't connected any more, nothing is kept (`OtherArchive`). */
  async add(id: string, to: string, facts: PageFacts, files: readonly ArrayBuffer[]): Promise<void> {
    const lock = await this.lock();
    const seal = async (data: BufferSource): Promise<Sealed> => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      return { iv, data: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, lock, data) };
    };
    const sealed = [await seal(new TextEncoder().encode(JSON.stringify(facts)))];
    for (const f of files) sealed.push(await seal(f));
    const w: Waiting = { id, at: new Date().toISOString(), size: files.reduce((n, f) => n + f.byteLength, 0), to, tries: 0 };
    const t = this.db.transaction(['keys', 'waiting', 'sealed'], 'readwrite');
    const c = (await done(t.objectStore('keys').get('connection'))) as Connection | undefined;
    if (c?.address !== to) {
      // The key for the pages may have been made above, after everything here was forgotten.
      if (!c) t.objectStore('keys').delete('lock');
      await through(t).catch(() => undefined);
      throw new OtherArchive();
    }
    sealed.forEach((s, i) => t.objectStore('sealed').put(s, `${id}/${i}`));
    t.objectStore('waiting').put(w);
    await through(t);
  }

  private async open(id: string, n: number): Promise<ArrayBuffer> {
    const s = await this.read<Sealed>('sealed', `${id}/${n}`);
    const lock = await this.read<CryptoKey>('keys', 'lock');
    if (!s || !lock) throw new Error('A page that waited is not there any more.');
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: s.iv }, lock, s.data);
  }
  async facts(id: string): Promise<PageFacts> {
    return JSON.parse(new TextDecoder().decode(await this.open(id, 0))) as PageFacts;
  }
  /** One file of a page, counted from 0. */
  file(id: string, n: number): Promise<ArrayBuffer> {
    return this.open(id, n + 1);
  }

  /** The oldest first. */
  async waiting(): Promise<Waiting[]> {
    const all = await done(this.db.transaction('waiting').objectStore('waiting').getAll() as IDBRequest<Waiting[]>);
    return all.sort((a, b) => a.at.localeCompare(b.at));
  }
  async note(id: string, change: Partial<Omit<Waiting, 'id'>>): Promise<void> {
    const t = this.db.transaction('waiting', 'readwrite');
    const s = t.objectStore('waiting');
    const w = (await done(s.get(id))) as Waiting | undefined;
    if (w) s.put({ ...w, ...change });
    await through(t);
  }
  async remove(id: string): Promise<void> {
    const t = this.db.transaction(['waiting', 'sealed'], 'readwrite');
    t.objectStore('waiting').delete(id);
    t.objectStore('sealed').delete(IDBKeyRange.bound(`${id}/`, `${id}/\uffff`));
    await through(t);
  }
}
