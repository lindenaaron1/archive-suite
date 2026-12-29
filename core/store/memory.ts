/** Files, table and secrets in memory, for tests, and the base of the local mode. Behaves like the AWS version. */
import { sha256 } from '../ids.js';
import { FileChanged, type Bytes, type Change, type FileInfo, type Files, type NewRow, type Put, type Row, type Secrets, type Table } from './types.js';

export async function collect(data: Bytes): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  const parts: Uint8Array[] = [];
  for await (const p of data) parts.push(p);
  return Buffer.concat(parts);
}

type Stored = { data: Uint8Array; type: string; sha256: string; modified: string };

export class MemoryFiles implements Files {
  readonly all = new Map<string, Stored>();
  private readonly parts = new Map<string, { key: string; type: string; parts: Map<number, Uint8Array> }>();
  private uploads = 0;

  async put(key: string, data: Bytes, o: { type: string; onlyNew?: boolean }): Promise<Put> {
    const bytes = Buffer.from(await collect(data));
    const have = this.all.get(key);
    if (o.onlyNew && have) return { written: false, sha256: have.sha256, size: have.data.length };
    const s = { data: bytes, type: o.type, sha256: sha256(bytes), modified: new Date().toISOString() };
    this.all.set(key, s);
    return { written: true, sha256: s.sha256, size: bytes.length };
  }
  async head(key: string): Promise<FileInfo | undefined> {
    const f = this.all.get(key);
    return f && { key, size: f.data.length, type: f.type, sha256: f.sha256, etag: f.sha256.slice(0, 32), modified: f.modified };
  }
  async read(key: string): Promise<Uint8Array | undefined> {
    return this.all.get(key)?.data;
  }
  async stream(key: string, range?: { from: number; to: number }, only: { etag?: string } = {}): Promise<AsyncIterable<Uint8Array>> {
    const f = this.all.get(key);
    if (only.etag && (await this.head(key))?.etag !== only.etag) throw new FileChanged();
    if (!f) throw new Error('no such file');
    const data = range ? f.data.subarray(range.from, range.to) : f.data;
    return (async function* () {
      for (let i = 0; i < data.length; i += 65_536) yield data.subarray(i, i + 65_536);
    })();
  }
  async list(prefix: string, o: { after?: string; limit?: number } = {}): Promise<{ files: FileInfo[]; next?: string }> {
    const keys = [...this.all.keys()].filter((k) => k.startsWith(prefix) && (!o.after || k > o.after)).sort();
    const limit = o.limit ?? 1000;
    const files = await Promise.all(keys.slice(0, limit).map(async (k) => (await this.head(k))!));
    return { files, next: keys.length > limit ? files[files.length - 1].key : undefined };
  }
  async remove(key: string, only: { etag?: string } = {}): Promise<boolean> {
    const have = await this.head(key);
    if (only.etag && have && have.etag !== only.etag) return false;
    this.all.delete(key);
    return true;
  }
  async link(key: string, _o: unknown): Promise<string> {
    return `memory:${key}`;
  }
  async uploadLink(key: string, o: { type: string }): Promise<{ url: string; headers: Record<string, string> }> {
    return { url: `memory:${key}`, headers: { 'content-type': o.type } };
  }
  async startParts(key: string, type: string): Promise<string> {
    const id = `upload-${++this.uploads}`;
    this.parts.set(id, { key, type, parts: new Map() });
    return id;
  }
  async partLink(key: string, upload: string, part: number): Promise<string> {
    return `memory:${key}?upload=${upload}&part=${part}`;
  }
  /** Stands in for the PUT to a part's address. */
  async putPart(upload: string, part: number, data: Uint8Array): Promise<string> {
    const u = this.parts.get(upload);
    if (!u) throw new Error('no such upload');
    u.parts.set(part, Buffer.from(data));
    return sha256(data).slice(0, 32);
  }
  async finishParts(key: string, upload: string, parts: ReadonlyArray<{ part: number; etag: string }>): Promise<void> {
    const u = this.parts.get(upload);
    if (!u || u.key !== key) throw new Error('no such upload');
    const data = parts.map((p) => {
      const d = u.parts.get(p.part);
      if (!d || sha256(d).slice(0, 32) !== p.etag.replace(/"/g, '')) throw new Error('a part is missing');
      return d;
    });
    await this.put(key, Buffer.concat(data), { type: u.type });
    this.parts.delete(upload);
  }
  async dropParts(_key: string, upload: string): Promise<void> {
    this.parts.delete(upload);
  }
}

const name = (pk: string, sk: string) => `${pk}\u0000${sk}`;
const plain = (row: object) => JSON.parse(JSON.stringify(row)) as Row;

export class MemoryTable implements Table {
  readonly rows = new Map<string, Row>();
  private readonly byPk = new Map<string, Set<string>>();
  /** Called once after each change with everything it changed; the local mode writes it to its file. */
  protected changed(_rows: ReadonlyArray<{ readonly pk: string; readonly sk: string; readonly row?: Row }>): void {}

  protected set(row: Row): void {
    this.rows.set(name(row.pk, row.sk), row);
    const list = this.byPk.get(row.pk);
    if (list) list.add(row.sk);
    else this.byPk.set(row.pk, new Set([row.sk]));
  }
  protected drop(pk: string, sk: string): boolean {
    const list = this.byPk.get(pk);
    list?.delete(sk);
    if (list?.size === 0) this.byPk.delete(pk);
    return this.rows.delete(name(pk, sk));
  }
  private store(rows: readonly Row[]): void {
    const all = rows.map(plain);
    this.changed(all.map((row) => ({ pk: row.pk, sk: row.sk, row })));
    for (const r of all) this.set(r);
  }
  async get<T>(pk: string, sk: string): Promise<T | undefined> {
    const r = this.rows.get(name(pk, sk));
    return r && (structuredClone(r) as T);
  }
  async put(row: Row): Promise<void> {
    this.store([row]);
  }
  async putAll(rows: readonly NewRow[]): Promise<boolean> {
    const other = ({ row, when }: NewRow): boolean => Object.entries(when ?? {}).some(([k, v]) => this.rows.get(name(row.pk, row.sk))?.[k] !== v);
    if (rows.some((r) => (r.onlyNew && this.rows.has(name(r.row.pk, r.row.sk))) || other(r))) return false;
    this.store(rows.map((r) => r.row));
    return true;
  }
  async change(pk: string, sk: string, c: Change): Promise<boolean> {
    const have = this.rows.get(name(pk, sk));
    if (c.mustExist && !have) return false;
    for (const [k, v] of Object.entries(c.when ?? {})) if (have?.[k] !== v) return false;
    const next: Record<string, unknown> = { ...have, pk, sk };
    for (const [k, v] of Object.entries(c.set ?? {})) if (v !== undefined) next[k] = v;
    for (const [k, n] of Object.entries(c.add ?? {})) next[k] = Number(next[k] ?? 0) + n;
    for (const k of c.remove ?? []) delete next[k];
    this.store([next as Row]);
    return true;
  }
  async remove(pk: string, sk: string): Promise<void> {
    if (!this.rows.has(name(pk, sk))) return;
    this.changed([{ pk, sk }]);
    this.drop(pk, sk);
  }
  async query<T>(pk: string, o: { begins?: string; after?: string; limit?: number; newestFirst?: boolean } = {}): Promise<{ rows: T[]; next?: string }> {
    let list = [...(this.byPk.get(pk) ?? [])].filter((sk) => !o.begins || sk.startsWith(o.begins)).sort((a, b) => (a < b ? -1 : 1));
    if (o.newestFirst) list.reverse();
    if (o.after !== undefined) list = list.filter((sk) => (o.newestFirst ? sk < o.after! : sk > o.after!));
    const limit = o.limit ?? 1000;
    const rows = list.slice(0, limit).flatMap((sk) => this.rows.get(name(pk, sk)) ?? []);
    return { rows: structuredClone(rows) as T[], next: list.length > limit ? list[limit - 1] : undefined };
  }
}

export class MemorySecrets implements Secrets {
  readonly all = new Map<string, Record<string, string>>();
  async get(n: string): Promise<Record<string, string> | undefined> {
    const s = this.all.get(n);
    return s && { ...s };
  }
  async set(n: string, values: Readonly<Record<string, string>>, only: { mustExist?: boolean } = {}): Promise<boolean> {
    if (only.mustExist && !this.all.has(n)) return false;
    this.all.set(n, { ...values });
    return true;
  }
  async remove(n: string): Promise<void> {
    this.all.delete(n);
  }
}
