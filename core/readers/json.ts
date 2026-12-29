/** Records in JSON: a list, a list inside an object, or one record a line. Also the simple form that the steps of the connection "Signed webhook" name. */
import { Problem } from '../contract.js';
import { nothingLost, textOf, TextReader } from '../encoding.js';
import { jsonObjects } from './_json-objects.js';
import { parseJson } from './_json-text.js';
import { at, guessColumns, numberer, paths, pick } from './_mapping.js';
import { defineReader, type InFile, type Mapping } from './_reader.js';
import type { DateOrder } from '../time.js';
import { mappingFor, MESSAGE_TARGETS, messagesOf, orderFrom, short } from './_records.js';

type Rec = Record<string, unknown>;
const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The longest list of records in it, up to three levels down; else the object itself as the only record. */
export function recordsIn(v: unknown, depth = 0): Rec[] {
  if (Array.isArray(v)) return v.filter(isRecord);
  if (!isRecord(v) || depth > 3) return [];
  let best: Rec[] = [];
  for (const [k, x] of Object.entries(v)) {
    if (k === 'files' || k === 'to' || k === 'recipients') continue;
    const r = Array.isArray(x) || isRecord(x) ? recordsIn(x, depth + 1) : [];
    if ((Array.isArray(x) || depth < 3) && r.length > best.length && !(isRecord(x) && r.length === 1 && r[0] === x)) best = r;
  }
  return best.length ? best : [v];
}

export function parseRecords(text: string, name: string): Rec[] {
  const t = text.replace(/^\ufeff/, '').trim();
  try {
    return recordsIn(parseJson(t));
  } catch {
    // one record a line
    const lines = t.split(/\r?\n/).filter((l) => l.trim() !== '');
    try {
      const all = lines.map((l) => parseJson(l));
      if (lines.length > 1 && all.every(isRecord)) return all as Rec[];
    } catch {
      // falls through
    }
    throw new Problem('format', `"${short(name)}" is not JSON, or it is damaged.`);
  }
}

const columnsOf = (records: readonly Rec[]) => [...new Set(records.slice(0, 50).flatMap((r) => paths(r)))].filter((p) => p !== 'files');
/** Up to this size a file is read whole: its records may stand anywhere in it. A larger one has to be a list, or one record a line. */
export const JSON_WHOLE = 30 * 1024 * 1024;

/** The records of a file, up to five hundred at a time. */
export async function* recordLots(file: InFile, signs: { lost: number }): AsyncGenerator<Rec[]> {
  if (file.size <= JSON_WHOLE) {
    const r = new TextReader();
    const text = r.push(await file.bytes()) + r.end();
    signs.lost = r.lost;
    const all = parseRecords(text, file.name);
    for (let i = 0; i < all.length; i += 500) yield all.slice(i, i + 500);
    return;
  }
  let lot: Rec[] = [];
  for await (const o of jsonObjects(await file.stream(), short(file.name), signs)) {
    if (lot.push(o) < 500) continue;
    yield lot;
    lot = [];
  }
  if (lot.length) yield lot;
}

export async function firstRecords(file: InFile): Promise<Rec[]> {
  for await (const lot of recordLots(file, { lost: 0 })) return lot;
  return [];
}

export default defineReader({
  id: 'json',
  name: 'Records (.json)',
  endings: ['.json', '.jsonl', '.ndjson'],
  targets: MESSAGE_TARGETS.map(({ id, label, needed }) => ({ id, label, needed })),
  look(file, start) {
    if (!/\.(json|jsonl|ndjson)$/i.test(file.name)) return { sure: 0 };
    const s = textOf(start);
    return /"(text|message|body|content)"/i.test(s) && /"(sentAt|date|time|timestamp|created\w*)"/i.test(s) ? { sure: 60, what: 'A list of messages' } : { sure: 20, what: 'Records' };
  },
  async columns(file) {
    const records = await firstRecords(file);
    const columns = columnsOf(records);
    return { columns, guess: { columns: guessColumns(columns, MESSAGE_TARGETS) }, sample: records.slice(0, 5).map((r) => columns.map((c) => String(at(r, c) ?? '').slice(0, 200))) };
  },
  async *read(ctx, files) {
    for (const file of files) {
      const signs = { lost: 0 };
      const number = numberer();
      let mapping: Mapping | undefined;
      let order: DateOrder = 'mdy';
      for await (const records of recordLots(file, signs)) {
        if (!mapping) {
          mapping = mappingFor(ctx, columnsOf(records), MESSAGE_TARGETS, file.name);
          order = orderFrom(mapping, records.map((r) => pick(r, mapping!, 'sentAt')));
        }
        yield* messagesOf(ctx, records.map((record) => ({ record, original: { name: 'message.json', type: 'application/json', data: JSON.stringify(record) } })), mapping, order, number);
      }
      nothingLost(short(file.name), signs);
    }
  },
});
