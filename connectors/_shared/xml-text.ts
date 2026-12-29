/** One element of a large XML file as XML of its own: the original that is kept with a single message. */
import { textPieces } from '../../core/encoding.js';
import type { XmlElement } from '../../core/xml.js';

const safe = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\r/g, '&#13;');

/** Steps to the right for what is inside, up to forty. */
const further = (indent: string): string => (indent.length < 40 ? `${indent} ` : indent);

export function xmlText(e: XmlElement, indent = ''): string {
  const head = `${indent}<${e.name}${Object.entries(e.attributes).map(([k, v]) => ` ${k}="${safe(v)}"`).join('')}`;
  if (!e.children.length) return e.text ? `${head}>${safe(e.text)}</${e.name}>` : `${head}/>`;
  // Words between the elements inside: rare in such files, but never dropped.
  const own = e.own.trim();
  return [`${head}>`, ...(own ? [`${further(indent)}${safe(own)}`] : []), ...e.children.map((c) => xmlText(c, further(indent))), `${indent}</${e.name}>`].join('\n');
}

export const xmlOriginal = (e: XmlElement, name = 'message.xml'): { readonly name: string; readonly type: string; readonly data: string } => ({ name, type: 'application/xml', data: `${xmlText(e)}\n` });

/** Signs that XML doesn't allow stop every reader of XML. Programs that write a chat into XML forget them now and then. */
export const cleanText = (s: string): string => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, ' ');
/** The same for a file, piece by piece, read in its own character set. `signs` counts signs that couldn't be read. */
export async function* cleanXml(source: AsyncIterable<Uint8Array>, signs?: { lost: number }): AsyncGenerator<string> {
  for await (const t of textPieces(source, signs)) yield cleanText(t);
}
