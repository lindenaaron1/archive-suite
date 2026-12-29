/**
 * The local mode's store: one folder with the archive, the catalogue and the keys. Files lie under the same names as in
 * the bucket. The catalogue is a file to which every change is added; a line that was cut off by a crash is left out.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, closeSync, createReadStream, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { link, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { typeOfName } from '../text.js';
import { MemoryTable } from './memory.js';
import { FileChanged, type Bytes, type FileInfo, type Files, type Put, type Row, type Secrets } from './types.js';

/** Signs the addresses under which the local server hands out and takes in single files. */
export class LocalLinks {
  private readonly key = randomBytes(32);
  constructor(readonly address: () => string) {}
  private sign(q: URLSearchParams): string {
    const all = [...q.entries()].filter(([k]) => k !== 'sig').sort(([a], [b]) => (a < b ? -1 : 1));
    return createHmac('sha256', this.key).update(JSON.stringify(all)).digest('hex');
  }
  make(what: Readonly<Record<string, string>>, seconds: number): string {
    const q = new URLSearchParams({ ...what, until: String(Date.now() + seconds * 1000) });
    q.set('sig', this.sign(q));
    return `${this.address()}/files?${q.toString()}`;
  }
  /** What a link stands for, or nothing if it is wrong or too old. */
  open(q: URLSearchParams): Record<string, string> | undefined {
    const a = Buffer.from(this.sign(q));
    const b = Buffer.from(q.get('sig') ?? '');
    if (a.length !== b.length || !timingSafeEqual(a, b) || Number(q.get('until')) < Date.now()) return undefined;
    return Object.fromEntries(q);
  }
}

async function hashFile(file: string): Promise<{ sha256: string; size: number }> {
  const h = createHash('sha256');
  let size = 0;
  for await (const p of createReadStream(file)) {
    h.update(p as Buffer);
    size += (p as Buffer).length;
  }
  return { sha256: h.digest('hex'), size };
}

const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR';

export class LocalFiles implements Files {
  private readonly root: string;
  private readonly work: string;
  constructor(folder: string, readonly name: string, private readonly links: LocalLinks) {
    this.root = path.resolve(folder, name);
    this.work = path.resolve(folder, 'work');
    mkdirSync(this.root, { recursive: true });
    mkdirSync(this.work, { recursive: true });
  }

  /** The place of a file. A name can never lead out of the folder. */
  at(key: string): string {
    const parts = key.split('/');
    if (!key || parts.some((p) => p === '' || p === '.' || p === '..' || /[\\:\u0000]/.test(p))) throw new Error('This is not the name of a file.');
    return path.join(this.root, ...parts);
  }

  async put(key: string, data: Bytes, o: { type: string; onlyNew?: boolean }): Promise<Put> {
    const to = this.at(key);
    if (o.onlyNew && existsSync(to)) return { written: false, ...(await hashFile(to)) };
    await mkdir(path.dirname(to), { recursive: true });
    const temp = path.join(this.work, randomBytes(12).toString('hex'));
    const h = createHash('sha256');
    let size = 0;
    const f = await open(temp, 'wx');
    try {
      for await (const p of data instanceof Uint8Array ? [data] : data) {
        h.update(p);
        size += p.length;
        await f.write(p);
      }
      await f.sync();
    } catch (err) {
      await f.close();
      await rm(temp, { force: true });
      throw err;
    }
    await f.close();
    if (!o.onlyNew) {
      await rename(temp, to);
      return { written: true, sha256: h.digest('hex'), size };
    }
    try {
      await link(temp, to); // fails if there is one already, so nothing is ever replaced
      return { written: true, sha256: h.digest('hex'), size };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return { written: false, ...(await hashFile(to)) };
      if (existsSync(to)) throw err;
      await rename(temp, to); // a drive without links
      return { written: true, sha256: h.digest('hex'), size };
    } finally {
      await rm(temp, { force: true });
    }
  }
  async head(key: string): Promise<FileInfo | undefined> {
    try {
      const s = await stat(this.at(key));
      return s.isFile() ? { key, size: s.size, type: typeOfName(key), modified: s.mtime.toISOString(), etag: `${s.size}-${Math.round(s.mtimeMs)}` } : undefined;
    } catch (err) {
      if (missing(err)) return undefined;
      throw err;
    }
  }
  async read(key: string): Promise<Uint8Array | undefined> {
    try {
      return await readFile(this.at(key));
    } catch (err) {
      if (missing(err)) return undefined;
      throw err;
    }
  }
  async stream(key: string, range?: { from: number; to: number }, only: { etag?: string } = {}): Promise<AsyncIterable<Uint8Array>> {
    const have = await this.head(key);
    if (only.etag && have?.etag !== only.etag) throw new FileChanged();
    if (!have) throw new Error('There is no such file.');
    if (range && range.to <= range.from) return (async function* () {})();
    return createReadStream(this.at(key), range ? { start: range.from, end: range.to - 1 } : {}) as AsyncIterable<Uint8Array>;
  }
  async list(prefix: string, o: { after?: string; limit?: number } = {}): Promise<{ files: FileInfo[]; next?: string }> {
    const keys: string[] = [];
    const walk = async (key: string): Promise<void> => {
      let all;
      try {
        all = await readdir(key ? this.at(key) : this.root, { withFileTypes: true });
      } catch (err) {
        if (missing(err)) return;
        throw err;
      }
      for (const e of all) {
        const k = key ? `${key}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (`${k}/`.startsWith(prefix) || prefix.startsWith(`${k}/`)) await walk(k);
        } else if (e.isFile() && k.startsWith(prefix) && (!o.after || k > o.after)) keys.push(k);
      }
    };
    await walk('');
    keys.sort((a, b) => (a < b ? -1 : 1));
    const limit = o.limit ?? 1000;
    const files: FileInfo[] = [];
    for (const k of keys.slice(0, limit)) {
      const h = await this.head(k);
      if (h) files.push(h);
    }
    return { files, next: keys.length > limit ? keys[limit - 1] : undefined };
  }
  async remove(key: string, only: { etag?: string } = {}): Promise<boolean> {
    const have = only.etag ? await this.head(key) : undefined;
    if (have && have.etag !== only.etag) return false;
    await rm(this.at(key), { force: true });
    return true;
  }
  async link(key: string, o: { seconds: number; fileName?: string; type?: string; download?: boolean }): Promise<string> {
    return this.links.make({ do: 'get', place: this.name, key, ...(o.fileName ? { name: o.fileName } : {}), ...(o.type ? { type: o.type } : {}), ...(o.download ? { download: '1' } : {}) }, o.seconds);
  }
  async uploadLink(key: string, o: { seconds: number; type: string; size: number }): Promise<{ url: string; headers: Record<string, string> }> {
    return { url: this.links.make({ do: 'put', place: this.name, key, size: String(o.size) }, o.seconds), headers: { 'content-type': o.type } };
  }
  private partFile(upload: string, part: number): string {
    if (!/^[0-9a-f]{24}$/.test(upload) || !(part >= 1 && part <= 10_000)) throw new Error('There is no such upload.');
    return path.join(this.work, `${upload}.${part}`);
  }
  async startParts(_key: string, _type: string): Promise<string> {
    return randomBytes(12).toString('hex');
  }
  async partLink(key: string, upload: string, part: number, seconds: number): Promise<string> {
    return this.links.make({ do: 'part', place: this.name, key, upload, part: String(part) }, seconds);
  }
  /** Takes one part; gives its etag. */
  async putPart(upload: string, part: number, data: AsyncIterable<Uint8Array>): Promise<string> {
    const h = createHash('md5');
    const f = await open(this.partFile(upload, part), 'w');
    try {
      for await (const p of data) {
        h.update(p);
        await f.write(p);
      }
    } finally {
      await f.close();
    }
    return h.digest('hex');
  }
  async finishParts(key: string, upload: string, parts: ReadonlyArray<{ part: number; etag: string }>): Promise<void> {
    const names = parts.map((p) => this.partFile(upload, p.part));
    const all = async function* (): AsyncGenerator<Uint8Array> {
      for (const [i, n] of names.entries()) {
        const h = createHash('md5');
        for await (const p of createReadStream(n)) {
          h.update(p as Buffer);
          yield p as Buffer;
        }
        if (h.digest('hex') !== parts[i].etag.replace(/"/g, '')) throw new Error('A part of the upload is not the one that was sent.');
      }
    };
    await this.put(key, all(), { type: '' });
    await this.dropParts(key, upload);
  }
  async dropParts(_key: string, upload: string): Promise<void> {
    if (!/^[0-9a-f]{24}$/.test(upload)) return;
    for (const n of await readdir(this.work)) if (n.startsWith(`${upload}.`)) await rm(path.join(this.work, n), { force: true });
  }
}

export class LocalTable extends MemoryTable {
  private out: number;
  private readonly file: string;
  constructor(folder: string) {
    super();
    this.file = path.join(folder, 'catalogue.jsonl');
    if (existsSync(this.file)) {
      for (const line of readFileSync(this.file, 'utf8').split('\n')) {
        if (!line) continue;
        let list: Array<{ pk: string; sk: string; row?: Row }>;
        try {
          list = JSON.parse(line) as typeof list;
        } catch {
          continue; // cut off by a crash: what it said was never confirmed to anyone
        }
        for (const c of list) c.row ? this.set(c.row) : this.drop(c.pk, c.sk);
      }
    }
    // Written new at every start, so that it holds each row once.
    const temp = `${this.file}.new`;
    const f = openSync(temp, 'w');
    let text = '';
    for (const row of this.rows.values()) {
      text += `${JSON.stringify([{ pk: row.pk, sk: row.sk, row }])}\n`;
      if (text.length > 1e6) {
        appendFileSync(f, text);
        text = '';
      }
    }
    appendFileSync(f, text);
    fsyncSync(f);
    closeSync(f);
    renameSync(temp, this.file);
    this.out = openSync(this.file, 'a');
  }
  protected override changed(rows: ReadonlyArray<{ pk: string; sk: string; row?: Row }>): void {
    appendFileSync(this.out, `${JSON.stringify(rows)}\n`);
    fsyncSync(this.out);
  }
  close(): void {
    closeSync(this.out);
  }
}

/** Keys in a file that only the person's own user account can open. */
export class LocalSecrets implements Secrets {
  private readonly file: string;
  private readonly all: Record<string, Record<string, string>>;
  constructor(folder: string) {
    this.file = path.join(folder, 'keys.json');
    this.all = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, Record<string, string>>) : {};
  }
  private save(): void {
    // On the disk before it takes the place of the old one: a key that was just made isn't lost when the power goes.
    const f = openSync(`${this.file}.new`, 'w', 0o600);
    try {
      writeFileSync(f, JSON.stringify(this.all));
      fsyncSync(f);
    } finally {
      closeSync(f);
    }
    renameSync(`${this.file}.new`, this.file);
  }
  async get(n: string): Promise<Record<string, string> | undefined> {
    return this.all[n] && { ...this.all[n] };
  }
  async set(n: string, values: Readonly<Record<string, string>>, only: { mustExist?: boolean } = {}): Promise<boolean> {
    if (only.mustExist && !this.all[n]) return false;
    this.all[n] = { ...values };
    this.save();
    return true;
  }
  async remove(n: string): Promise<void> {
    delete this.all[n];
    this.save();
  }
}
