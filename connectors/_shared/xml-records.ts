/**
 * Messages in XML files whose form nobody has published. The element that stands there again and again with a time and a
 * text is the message. What the elements around it say (the number of the chat, its name) counts for each message in it.
 */
import { SaxesParser } from 'saxes';
import { Problem } from '../../core/contract.js';
import { guessColumns, type Target } from '../../core/readers/_mapping.js';
import type { InFile } from '../../core/readers/_reader.js';
import { bareName, DEEPEST, write, type XmlElement } from '../../core/xml.js';
import { textOf } from '../../core/encoding.js';
import { cleanText, cleanXml } from './xml-text.js';

export type Row = Record<string, string>;
export interface XmlRecord {
  readonly e: XmlElement;
  /** Its own values and those of the elements around it, by their path: "Sender.Name". */
  readonly row: Row;
}

const LONGEST = 2000;
/** What stands around the messages counts for each of them, so it has an end: so many values, each no longer than LONGEST. */
const MOST_AROUND = 200;
const LONGEST_PATH = 500;

function put(row: Row, key: string, value: string): void {
  const v = value.trim();
  if (!v) return;
  if (row[key] === undefined) row[key] = v;
  else if (row[key].length < LONGEST) row[key] += `, ${v}`;
}

/** All values in an element, by their path. The same one several times stands there with commas between. */
export function rowOf(e: XmlElement, before = '', row: Row = {}): Row {
  for (const [k, v] of Object.entries(e.attributes)) put(row, before + k, v);
  for (const c of e.children) {
    if (c.children.length) rowOf(c, `${before}${c.name}.`.slice(0, LONGEST_PATH), row);
    else {
      put(row, before + c.name, c.text);
      for (const [k, v] of Object.entries(c.attributes)) put(row, `${before}${c.name}.${k}`, v);
    }
  }
  return row;
}

type Frame = { name: string; attributes: Record<string, string>; children: XmlElement[]; text: string; own: string; above: Row; known: number; held: boolean };
const attributesOf = (a: unknown): Record<string, string> => Object.fromEntries(Object.entries(a as Record<string, string>).filter(([k]) => !/^xmlns(:|$)/.test(k)).map(([k, v]) => [bareName(k), v]));

/** Notes a value that stands around the messages. */
function around(f: Frame, path: string, value: string): void {
  const key = path.slice(0, LONGEST_PATH);
  if (f.above[key] === undefined && (f.known += 1) > MOST_AROUND) return;
  put(f.above, key, value.slice(0, LONGEST));
}

/** Walks through the file. `wanted` elements are given with what stands around them; of all others only the values stay. */
async function* walk(source: AsyncIterable<string>, wanted: (name: string) => boolean, cut: boolean): AsyncGenerator<XmlRecord> {
  const stack: Frame[] = [];
  let within = 0;
  let ready: XmlRecord[] = [];
  let fault = false;
  const parser = new SaxesParser({ xmlns: false });
  parser.on('error', () => (fault = true));
  parser.on('opentag', (t) => {
    if (stack.length >= DEEPEST) fault = true;
    if (fault) return;
    const attributes = attributesOf(t.attributes);
    const f: Frame = { name: bareName(t.name), attributes, children: [], text: '', own: '', above: {}, known: 0, held: false };
    if (!within) for (const [k, v] of Object.entries(attributes)) around(f, k, v);
    stack.push(f);
    if (wanted(f.name)) within += 1;
  });
  const text = (t: string) => {
    const f = stack[stack.length - 1];
    if (!f) return;
    f.text += t;
    f.own += t;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => {
    const f = fault ? undefined : stack.pop();
    if (!f) return;
    const e: XmlElement = { name: f.name, attributes: f.attributes, children: f.children, text: f.text, own: f.own };
    const parent = stack[stack.length - 1];
    if (wanted(f.name)) {
      within -= 1;
      if (!within) {
        for (const a of stack) a.held = true;
        const row: Row = {};
        for (const a of stack) for (const [k, v] of Object.entries(a.above)) put(row, `${a.name}.${k}`, v);
        ready.push({ e, row: rowOf(e, '', row) });
        return;
      }
    }
    if (!parent) return;
    if (within) {
      parent.children.push(e);
      parent.text += e.text;
    } else if (f.held) return; // a chat that is over says nothing about the next one
    else if (Object.keys(f.above).length === 0) around(parent, f.name, f.text);
    else for (const [k, v] of Object.entries(f.above)) around(parent, `${f.name}.${k}`, v);
  });
  for await (const p of source) {
    write(parser, p, () => fault);
    const out = ready;
    ready = [];
    yield* out;
    if (fault) break;
  }
  if (!fault && !cut) parser.close();
  yield* ready;
  if (fault && !cut) throw new Problem('format', 'The XML file is damaged or not complete.');
}

export interface Survey {
  /** The element that is a message. */
  readonly name: string;
  readonly columns: readonly string[];
  readonly guess: Readonly<Record<string, string>>;
  readonly rows: readonly Row[];
}

/** Every element at the start of a file that has something in it. The end may be cut off. */
function elementsIn(start: string): XmlElement[] {
  const out: XmlElement[] = [];
  const stack: Array<{ name: string; attributes: Record<string, string>; children: XmlElement[]; text: string; own: string }> = [];
  let fault = false;
  const parser = new SaxesParser({ xmlns: false });
  parser.on('error', () => (fault = true));
  parser.on('opentag', (t) => {
    if (stack.length >= DEEPEST) fault = true;
    if (!fault) stack.push({ name: bareName(t.name), attributes: attributesOf(t.attributes), children: [], text: '', own: '' });
  });
  const text = (t: string) => {
    if (stack.length) stack[stack.length - 1].text += t;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => {
    const e = fault ? undefined : stack.pop();
    if (!e) return;
    if (e.children.length || Object.keys(e.attributes).length) out.push(e);
    stack[stack.length - 1]?.children.push(e);
  });
  write(parser, start, () => fault);
  return out;
}

/** Looks at the start of the file: which element is the message, and what it holds. */
export async function surveyXml(file: Pick<InFile, 'size' | 'random'>, targets: readonly Target[]): Promise<Survey | undefined> {
  const start = cleanText(textOf(await file.random.read(0, Math.min(file.size, 1 << 18))));
  const seen = new Map<string, { n: number; readonly own: Set<string> }>();
  for (const e of elementsIn(start)) {
    const s = seen.get(e.name) ?? { n: 0, own: new Set<string>() };
    seen.set(e.name, s);
    // The time and the text have to be its own. Those of the elements around it are the same for all.
    if ((s.n += 1) <= 200) for (const k of Object.keys(rowOf(e))) s.own.add(k);
  }
  let best: { readonly name: string; readonly n: number; readonly score: number; readonly deep: number; readonly first: Record<string, string>; readonly own: ReadonlySet<string> } | undefined;
  for (const [name, { n, own }] of seen) {
    const first = guessColumns([...own], targets);
    const score = ['sentAt', 'text', 'from', 'to'].filter((t) => first[t]).length + (first.text && first.sentAt ? 10 : 0);
    const deep = (first.text ?? '').split('.').length;
    if (!best || score > best.score || (score === best.score && (n > best.n || (n === best.n && deep < best.deep)))) best = { name, n, score, deep, first, own };
  }
  if (!best?.score) return undefined;
  const { name, first, own } = best;
  const rows: Row[] = [];
  const one = async function* () { yield start; };
  for await (const r of walk(one(), (n) => n === name, true)) if (rows.push(r.row) >= 200) break;
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return { name, columns, rows, guess: { ...guessColumns(columns.filter((c) => !own.has(c)), targets.filter((t) => !first[t.id])), ...first } };
}

/** `signs` counts signs that couldn't be read. */
export const xmlRecords = (source: AsyncIterable<Uint8Array>, name: string, signs?: { lost: number }): AsyncGenerator<XmlRecord> => walk(cleanXml(source, signs), (n) => n === name, false);
