/** Plain text out of web pages and other markup, in time proportional to the length. */
import { Tokenizer } from 'htmlparser2';

const SKIP = new Set(['script', 'style', 'head', 'template', 'noscript', 'svg']);
const BREAKS = new Set(['p', 'div', 'br', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'ul', 'ol', 'section', 'article', 'header', 'footer', 'blockquote', 'pre', 'hr']);

export function htmlToText(html: string): string {
  const out: string[] = [];
  const nothing = () => {};
  let skip = 0;
  let name = '';
  // The tokenizer alone, without a list of open elements: its work stays in step with the length, however deep the page is.
  const t = new Tokenizer(
    { decodeEntities: true },
    {
      onopentagname(start, end) {
        name = html.slice(start, end).toLowerCase();
        if (name === 'body') skip = 0;
        else if (SKIP.has(name)) skip += 1;
        else if (BREAKS.has(name)) out.push('\n');
        else if (name === 'td' || name === 'th') out.push('\t');
      },
      onselfclosingtag() {
        if (name === 'svg') skip = Math.max(0, skip - 1);
      },
      onclosetag(start, end) {
        const closed = html.slice(start, end).toLowerCase();
        if (SKIP.has(closed)) skip = Math.max(0, skip - 1);
        else if (BREAKS.has(closed) && closed !== 'br') out.push('\n');
      },
      ontext(start, end) {
        if (!skip) out.push(html.slice(start, end).replace(/[ \t\r\n\u00a0]+/g, ' '));
      },
      ontextentity(code) {
        if (!skip) out.push(code === 0xa0 ? ' ' : String.fromCodePoint(code));
      },
      onattribdata: nothing, onattribentity: nothing, onattribend: nothing, onattribname: nothing, oncdata: nothing, oncomment: nothing,
      ondeclaration: nothing, onend: nothing, onopentagend: nothing, onprocessinginstruction: nothing,
    },
  );
  t.write(html);
  t.end();
  return tidyText(out.join('')).text;
}

/** Same line ends everywhere, no spaces at line ends, no more than one empty line, and a bound. */
export function tidyText(raw: string, limit = 1_000_000): { text: string; cut: boolean } {
  let cut = raw.length > limit * 2;
  let s = (cut ? raw.slice(0, limit * 2) : raw).replace(/\r\n?/g, '\n').replace(/\u0000/g, '').replace(/^\ufeff/, '');
  s = s
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .replace(/\n +/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (s.length > limit) {
    s = s.slice(0, limit);
    cut = true;
  }
  return { text: s, cut };
}

const TYPES: Readonly<Record<string, string>> = {
  txt: 'text/plain', log: 'text/plain', csv: 'text/csv', md: 'text/markdown', html: 'text/html', htm: 'text/html', json: 'application/json', xml: 'application/xml',
  eml: 'message/rfc822', mbox: 'application/mbox', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', warc: 'application/warc',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp', svg: 'image/svg+xml',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', amr: 'audio/amr', flac: 'audio/flac', wma: 'audio/x-ms-wma', gsm: 'audio/gsm', '3gp': 'video/3gpp',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', avi: 'video/x-msvideo', mkv: 'video/x-matroska', vcf: 'text/vcard', ics: 'text/calendar',
};

/** The media type for a file name. */
export function typeOfName(name: string): string {
  return TYPES[(name.split('.').pop() ?? '').toLowerCase()] ?? 'application/octet-stream';
}

const TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,99}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,99}$/;
/** The type itself, in small letters and without what follows a semicolon. */
export const bareType = (type: string | undefined): string => String(type ?? '').split(';')[0].trim().toLowerCase();

/**
 * A media type as the archive writes it down: type/subtype in small letters, with its charset if it names one. A sender
 * can write anything into this field; what isn't a media type is replaced by the type that fits the file name.
 */
export function cleanType(type: string | undefined, name: string): string {
  const bare = bareType(type);
  if (!TYPE.test(bare)) return typeOfName(name);
  const charset = /;\s*charset\s*=\s*"?([a-z0-9][a-z0-9._:-]{0,40})"?\s*(;|$)/i.exec(String(type))?.[1];
  return charset ? `${bare}; charset=${charset.toLowerCase()}` : bare;
}

/**
 * The opening tags of one kind in the code of a page: each from its "<" on, and at most 8000 signs of it. The search goes
 * on behind the tag, so a page is looked through once, however it is written. A tag without an end within reach is
 * skipped whole.
 */
export function* openTags(html: string, name: string): Generator<string> {
  const start = new RegExp(`<${name}\\s`, 'gi');
  for (let m = start.exec(html); m; m = start.exec(html)) {
    const tag = html.slice(m.index, m.index + 8000);
    yield tag;
    const end = tag.indexOf('>');
    start.lastIndex = m.index + (end < 0 ? tag.length : end + 1);
  }
}

/** Without the signs that turn the writing direction: with one of them a program can look like a PDF. */
export const plainName = (name: string): string => name.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
/** A file name that is safe on every computer and in every address. Keeps letters of all languages. */
export function safeName(name: string, fallback = 'file'): string {
  const base = (plainName(name).split(/[/\\]/).pop() ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"|?*%#&{}$!'@+`=^~[\]]+/g, '_').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '');
  const m = /^(.*?)(\.[A-Za-z0-9]{1,8})?$/s.exec(base);
  const cut = [...(m?.[1] ?? base)].slice(0, 80).join('') + (m?.[2] ?? '');
  // Names Windows keeps for devices can't be the name of a file there.
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(cut) ? `_${cut}` : cut || fallback;
}
