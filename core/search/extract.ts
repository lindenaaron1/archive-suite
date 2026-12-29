/**
 * The words of files, for the search. A file that isn't read, or only in part, is told with the reason; its name can always
 * be found. Every kind has a limit, because a file somebody else sent must never stop the search from being kept up to date.
 */
import './pdf-polyfill.js'; // first: pdf.js needs it while it loads
import { parseMail } from '../email.js';
import { textOf as decoded } from '../encoding.js';
import { htmlToText, tidyText } from '../text.js';
import { xmlElements, inside } from '../xml.js';
import { inMemory, openZip } from '../zip.js';

export const TEXT_LIMIT = 200_000;
export const LARGEST_FILE = 15 * 1024 * 1024;
const PDF_PAGES = 500;
const TIME = 60_000;
/** What an Office file may unpack to. */
const UNPACKED = 100 * 1024 * 1024;

export type FileKind = 'pdf' | 'docx' | 'xlsx' | 'text' | 'html' | 'mail' | 'picture';
export type Unread = 'picture' | 'not-supported' | 'no-text' | 'protected' | 'damaged' | 'too-large' | 'cut' | 'timed-out';

export const UNREAD_TEXT: Readonly<Record<Unread, string>> = {
  picture: 'a picture without words that could be read',
  'not-supported': 'a kind of file that isn\'t read',
  'no-text': 'no words in it (a scan?)',
  protected: 'locked with a password',
  damaged: 'damaged',
  'too-large': 'too large to be read',
  cut: 'read only in part',
  'timed-out': 'took too long to read',
};

export function kindOf(name: string, type = ''): FileKind | undefined {
  const end = (name.split('.').pop() ?? '').toLowerCase();
  const t = type.toLowerCase().split(';')[0].trim();
  if (t === 'application/pdf' || end === 'pdf') return 'pdf';
  if (t.endsWith('wordprocessingml.document') || end === 'docx') return 'docx';
  if (t.endsWith('spreadsheetml.sheet') || end === 'xlsx') return 'xlsx';
  if (t === 'message/rfc822' || end === 'eml') return 'mail';
  if (t === 'text/html' || end === 'html' || end === 'htm') return 'html';
  if (/^image\/(png|jpe?g|bmp|webp|tiff|gif)$/.test(t) || ['png', 'jpg', 'jpeg', 'bmp', 'webp', 'tif', 'tiff', 'gif'].includes(end)) return 'picture';
  if (t.startsWith('text/') || ['txt', 'csv', 'md', 'log', 'ics', 'vcf'].includes(end)) return 'text';
  return undefined;
}

async function pdf(data: Uint8Array, stop: (f: () => void) => void): Promise<{ text: string; cut: boolean }> {
  const { PDFParse } = await import('pdf-parse');
  // pdf.js takes over the memory it is given, so it gets a copy.
  const parser = new PDFParse({ data: Uint8Array.from(data), isEvalSupported: false, verbosity: 0 });
  stop(() => void parser.destroy().catch(() => undefined));
  try {
    const r = await parser.getText({ first: PDF_PAGES });
    return { text: r.text.replace(/^-- \d+ of \d+ --$/gm, ''), cut: r.total > PDF_PAGES };
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

/** The parts of an Office file, after a check that they don't unpack to something huge. */
async function office(data: Uint8Array): Promise<Map<string, () => Promise<Uint8Array>>> {
  const entries = await openZip(inMemory(data));
  if (entries.reduce((n, e) => n + e.size, 0) > UNPACKED) throw new TooLarge();
  return new Map(entries.map((e) => [e.name, () => e.bytes(UNPACKED)]));
}
class TooLarge extends Error {}

async function docx(data: Uint8Array): Promise<string> {
  const parts = await office(data);
  for (const read of parts.values()) await read(); // each part is what it says it is, or this stops
  const { default: mammoth } = await import('mammoth');
  return (await mammoth.extractRawText({ buffer: Buffer.from(data) })).value;
}

async function xlsx(data: Uint8Array): Promise<{ text: string; cut: boolean }> {
  const parts = await office(data);
  const shared: string[] = [];
  const strings = parts.get('xl/sharedStrings.xml');
  if (strings) for await (const si of xmlElements(await strings(), ['si'])) shared.push(inside(si, 't').map((t) => t.text).join(''));
  const names: string[] = [];
  const book = parts.get('xl/workbook.xml');
  if (book) for await (const s of xmlElements(await book(), ['sheet'])) names.push(s.attributes.name ?? '');
  const lines: string[] = [names.join('\t')];
  let size = 0;
  for (const [name, read] of [...parts].filter(([n]) => /^xl\/worksheets\/[^/]+\.xml$/.test(n)).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))) {
    void name;
    for await (const row of xmlElements(await read(), ['row'])) {
      const line = row.children
        .map((c) => {
          const v = c.children.find((x) => x.name === 'v')?.text ?? '';
          return c.attributes.t === 's' ? (shared[Number(v)] ?? '') : c.attributes.t === 'inlineStr' ? inside(c, 't').map((t) => t.text).join('') : v;
        })
        .join('\t');
      lines.push(line);
      if ((size += line.length + 1) > TEXT_LIMIT * 2) return { text: lines.join('\n'), cut: true };
    }
  }
  return { text: lines.join('\n'), cut: false };
}

async function read(kind: FileKind, data: Uint8Array, stop: (f: () => void) => void): Promise<{ text: string; cut: boolean }> {
  if (kind === 'pdf') return pdf(data, stop);
  if (kind === 'docx') return { text: await docx(data), cut: false };
  if (kind === 'xlsx') return xlsx(data);
  if (kind === 'mail') {
    const m = await parseMail(data);
    const people = [m.from, m.to, m.cc].flat().map((a) => a?.text ?? '');
    return { text: [m.subject ?? '', ...people, m.text?.trim() || (m.html ? htmlToText(m.html) : ''), ...m.attachments.map((a) => a.filename ?? '')].join('\n'), cut: false };
  }
  const most = TEXT_LIMIT * (kind === 'html' ? 20 : 4);
  const b = data.subarray(0, most);
  const text = decoded(b);
  return { text: kind === 'html' ? htmlToText(text) : text, cut: data.length > most };
}

export interface FileText {
  readonly text: string;
  readonly unread?: Unread;
}

/** Never throws: a file that can't be read is a note, not a failure of the item. */
export async function textOf(name: string, type: string | undefined, data: Uint8Array, time = TIME): Promise<FileText> {
  const kind = kindOf(name, type);
  if (kind === undefined) return { text: '', unread: 'not-supported' };
  if (kind === 'picture') return { text: '', unread: 'picture' };
  if (data.length > LARGEST_FILE) return { text: '', unread: 'too-large' };
  let stop = () => {};
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<'late'>((r) => (timer = setTimeout(() => (stop(), r('late')), time)));
    const work = read(kind, data, (f) => (stop = f));
    work.catch(() => undefined);
    const r = await Promise.race([work, late]);
    if (r === 'late') return { text: '', unread: 'timed-out' };
    const t = tidyText(r.text, TEXT_LIMIT);
    if (!t.text) return { text: '', unread: 'no-text' };
    return { text: t.text, ...(r.cut || t.cut ? { unread: 'cut' as const } : {}) };
  } catch (err) {
    if (err instanceof TooLarge) return { text: '', unread: 'too-large' };
    const e = err as { name?: string; message?: string };
    return { text: '', unread: e.name === 'PasswordException' || /password|encrypt/i.test(e.message ?? '') ? 'protected' : 'damaged' };
  } finally {
    clearTimeout(timer);
  }
}
