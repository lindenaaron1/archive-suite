/** Reads XML element by element, so that a large file never has to fit into memory. No outside parts are ever loaded. */
import { SaxesParser } from 'saxes';
import { Problem } from './contract.js';
import { TextReader } from './encoding.js';

export interface XmlElement {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly XmlElement[];
  /** Its own text and that of everything in it. */
  readonly text: string;
  /** Only its own, without what stands in the elements inside. */
  readonly own: string;
}

type Open = { name: string; attributes: Record<string, string>; children: XmlElement[]; text: string; own: string };

/** No service writes elements into each other deeper than this. A file that does would take time and memory without an end. */
export const DEEPEST = 100;
/** The name without its prefix. Names are short; what an outsider makes of them has an end. */
export const bareName = (n: string): string => n.slice(n.indexOf(':') + 1).slice(0, 200);

/**
 * Gives a parser its text in small steps, and no more of it once `over` says so. A parser goes on after a fault and
 * reports the next one, up to one for each sign, which takes long.
 */
export function write(parser: { write(text: string): unknown }, text: string, over: () => boolean): void {
  for (let i = 0; i < text.length && !over(); i += 2048) parser.write(text.slice(i, i + 2048));
}

/** The name of the outermost element. What may stand before it is skipped, so that each sign is looked at once. */
export function rootName(text: string): string | undefined {
  const name = /<(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)[\s/>]/y;
  const ofDoctype = /[[>]/g;
  const behind = (end: string, from: number): number => {
    const i = text.indexOf(end, from);
    return i < 0 ? text.length : i + end.length;
  };
  for (let i = text.indexOf('<'); i >= 0; ) {
    if (text.startsWith('<?', i)) i = behind('?>', i);
    else if (text.startsWith('<!--', i)) i = behind('-->', i + 4);
    else if (text.startsWith('<!', i)) {
      ofDoctype.lastIndex = i;
      const sign = ofDoctype.exec(text);
      i = !sign ? text.length : sign[0] === '>' ? sign.index + 1 : behind('>', behind(']', sign.index));
    } else {
      name.lastIndex = i;
      const m = name.exec(text);
      if (m) return m[1];
      i += 1;
    }
    i = text.indexOf('<', i);
  }
  return undefined;
}

/**
 * Gives each element with one of these names, complete with what is in it. An element inside another one that is given
 * comes only as its child. Names are compared without a prefix ("a:Message" counts as "Message"). Bytes are read in the
 * character set the file names.
 */
export async function* xmlElements(source: AsyncIterable<Uint8Array | string> | Uint8Array | string, names: readonly string[]): AsyncGenerator<XmlElement> {
  const wanted = new Set(names);
  const stack: Open[] = [];
  let ready: XmlElement[] = [];
  let fault: Error | undefined;
  /** How deep the reading stands, also in elements that nobody asked for. */
  let level = 0;
  const parser = new SaxesParser({ xmlns: false });
  parser.on('error', (e) => (fault ??= e));
  parser.on('opentag', (t) => {
    const name = bareName(t.name);
    if ((level += 1) > DEEPEST) fault ??= new Error('too deep');
    if (fault || (!stack.length && !wanted.has(name))) return;
    stack.push({ name, attributes: Object.fromEntries(Object.entries(t.attributes as Record<string, string>).map(([k, v]) => [bareName(k), v])), children: [], text: '', own: '' });
  });
  const text = (t: string) => {
    const e = stack[stack.length - 1];
    if (!e) return;
    e.text += t;
    e.own += t;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => {
    level -= 1;
    const e = fault ? undefined : stack.pop();
    if (!e) return;
    const parent = stack[stack.length - 1];
    if (parent) {
      parent.children.push(e);
      parent.text += e.text;
    } else ready.push(e);
  });
  const reader = new TextReader();
  const pieces: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string> = typeof source === 'string' || source instanceof Uint8Array ? [source] : source;
  for await (const p of pieces) {
    write(parser, typeof p === 'string' ? p : reader.push(p), () => fault !== undefined);
    if (fault) break;
    const out = ready;
    ready = [];
    yield* out;
  }
  write(parser, reader.end(), () => fault !== undefined);
  if (!fault) parser.close();
  yield* ready;
  if (fault) throw new Problem('format', 'The XML file is damaged or not complete.');
}

export const child = (e: XmlElement | undefined, name: string): XmlElement | undefined => e?.children.find((c) => c.name === name);
export const childText = (e: XmlElement | undefined, name: string): string => (child(e, name)?.text ?? '').trim();
/** Every element of this name inside, at any depth. */
export function inside(e: XmlElement, name: string): XmlElement[] {
  return e.children.flatMap((c) => (c.name === name ? [c, ...inside(c, name)] : inside(c, name)));
}
