/** The store of store.ts, in memory. The real one is tried in the browser. */
import { createHash } from 'node:crypto';
import type { Connection } from '../src/archive.js';
import { OtherArchive, type PageFacts, type Store, type Waiting } from '../src/store.js';

export class Memory implements Pick<Store, 'connection' | 'connect' | 'forget' | 'add' | 'facts' | 'file' | 'waiting' | 'note' | 'remove'> {
  readonly list = new Map<string, { w: Waiting; facts: PageFacts; files: readonly ArrayBuffer[] }>();
  private n = 0;
  constructor(public c?: Connection) {}

  /** Puts a made-up page here, as if a click had made it. */
  page(url: string, takenAt: string, data: Buffer[], text = 'Made-up words'): string {
    const id = `p${++this.n}`;
    const files = data.map((d) => new Uint8Array(d).buffer);
    this.list.set(id, { w: { id, at: `2026-01-01T00:00:0${this.n}Z`, size: 0, to: this.c?.address ?? '', tries: 0 }, files, facts: { url, title: `Page ${id}`, takenAt, text, files: data.map((d, i) => ({ name: `page-${i}.png`, type: 'image/png', sha256: createHash('sha256').update(d).digest('hex'), size: d.length })), extra: { address: url, pagePicture: true } } });
    return id;
  }

  connection = async () => this.c;
  connect = async (c: Connection) => {
    this.c = c;
    return 0;
  };
  forget = async () => {
    this.c = undefined;
    this.list.clear();
  };
  add = async (id: string, to: string, facts: PageFacts, files: readonly ArrayBuffer[]) => {
    if (this.c?.address !== to) throw new OtherArchive();
    this.list.set(id, { w: { id, at: new Date().toISOString(), size: 0, to, tries: 0 }, facts, files });
  };
  waiting = async () => [...this.list.values()].map((x) => x.w);
  facts = async (id: string) => {
    const x = this.list.get(id);
    if (!x) throw new Error('not here');
    return x.facts;
  };
  file = async (id: string, n: number) => this.list.get(id)!.files[n];
  note = async (id: string, change: Partial<Waiting>) => {
    const x = this.list.get(id);
    if (x) x.w = { ...x.w, ...change };
  };
  remove = async (id: string) => void this.list.delete(id);
}
