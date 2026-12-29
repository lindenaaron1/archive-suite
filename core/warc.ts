/**
 * Writes a WARC file (ISO 28500), the format web archives use: everything the browser asked for and got while it showed a
 * page. The browser hands over unpacked bodies, so the headers about packing and length are left out.
 */
import { WARCRecord, WARCSerializer } from 'warcio';
import { sha256 } from './ids.js';

export interface Exchange {
  readonly url: string;
  readonly method: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly status: number;
  readonly statusText: string;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly at: Date;
}

const warcVersion = 'WARC/1.1';
const DROP = new Set(['content-encoding', 'content-length', 'transfer-encoding']);
const gz = (r: WARCRecord) => WARCSerializer.serialize(r, { gzip: true });
async function* body(b?: Uint8Array): AsyncGenerator<Uint8Array> {
  if (b) yield b;
}
/** A header must stay on its line. */
const lines = (h: Readonly<Record<string, string>>) => Object.fromEntries(Object.entries(h).filter(([k]) => !k.startsWith(':')).map(([k, v]) => [k, v.replace(/\s*\r?\n\s*/g, ', ')]));

export async function makeWarc(name: string, info: Record<string, string>, all: readonly Exchange[]): Promise<Buffer> {
  const parts: Uint8Array[] = [await gz(await WARCRecord.createWARCInfo({ filename: name, warcVersion }, info))];
  const seen = new Map<string, { url: string; date: string }>();
  for (const x of all) {
    if (!/^https?:/.test(x.url)) continue;
    const u = new URL(x.url);
    const date = x.at.toISOString();
    parts.push(await gz(await WARCRecord.create({ url: x.url, date, type: 'request', warcVersion, statusline: `${x.method} ${u.pathname}${u.search} HTTP/1.1`, httpHeaders: { host: u.host, ...lines(x.requestHeaders) } }, body())));
    const httpHeaders = Object.fromEntries(Object.entries(lines(x.responseHeaders)).filter(([k]) => !DROP.has(k.toLowerCase())));
    const statusline = `HTTP/1.1 ${x.status} ${x.statusText}`.trim();
    const hash = sha256(x.body);
    const before = x.body.length ? seen.get(hash) : undefined;
    if (before) {
      // The same bytes again: a note that points at the first copy.
      parts.push(await gz(await WARCRecord.create({ url: x.url, date, type: 'revisit', warcVersion, statusline, httpHeaders, refersToUrl: before.url, refersToDate: before.date, warcHeaders: { 'WARC-Profile': 'http://netpreserve.org/warc/1.1/revisit/identical-payload-digest' } }, body())));
    } else {
      parts.push(await gz(await WARCRecord.create({ url: x.url, date, type: 'response', warcVersion, statusline, httpHeaders }, body(x.body))));
      if (x.body.length) seen.set(hash, { url: x.url, date });
    }
  }
  return Buffer.concat(parts);
}
