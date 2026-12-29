// Names of files as they are shown, sent and saved. Every page takes them from here.

/**
 * Signs that nobody sees and that turn the writing direction. With one of them in it, "invoice[sign]fdp.exe" looks like
 * "invoiceexe.pdf": a program that seems to be a PDF.
 */
const TURNS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** The name without such signs. A name that is nothing but signs becomes "file". */
export function plainName(name: string): string {
  const plain = name.replace(TURNS, '');
  return plain || !name ? plain : 'file';
}

/** Where names of files stand in an answer of the archive: alone, or inside a sentence. */
const NAMED = new Set(['name', 'title', 'file', 'fromFile', 'snippet', 'people', 'message', 'statusText', 'error', 'reason', 'problem']);
/** What goes back to the archive as it came: the headings of a table, and the values of a form. */
const AS_IT_IS = new Set(['columns', 'values']);
/** An answer of the archive with plain names in it. Texts of messages and places of files stay as they are. */
export function withPlainNames<T>(answer: T): T {
  if (Array.isArray(answer)) { for (const x of answer) withPlainNames(x); return answer; }
  if (answer && typeof answer === 'object') {
    const o = answer as Record<string, unknown>;
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string') { if (NAMED.has(k)) o[k] = plainName(v); } else if (!AS_IT_IS.has(k)) withPlainNames(v);
    }
  }
  return answer;
}
