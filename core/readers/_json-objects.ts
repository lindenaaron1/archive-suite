/** Large files of JSON, one object at a time: one after the other, one a line, or in a list. `signs` counts signs that couldn't be read. */
import { Problem } from '../contract.js';
import { textPieces } from '../encoding.js';
import { DEEPEST } from './_json-text.js';

const MAX_ONE = 50 * 1024 * 1024;

export async function* jsonObjects(source: AsyncIterable<Uint8Array>, name: string, signs?: { lost: number }): AsyncGenerator<Readonly<Record<string, unknown>>> {
  const damaged = () => new Problem('format', `"${name}" is not JSON, or it is damaged or not complete.`);
  /** The open object, in the pieces it came in. */
  let open: string[] = [];
  let length = 0;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for await (const text of textPieces(source, signs)) {
    let start = depth ? 0 : -1;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === 92) escaped = true;
        else if (c === 34) quoted = false;
      } else if (c === 34) {
        if (!depth) throw damaged();
        quoted = true;
      } else if (c === 123 || (c === 91 && depth)) {
        if (!depth) start = i;
        if ((depth += 1) > DEEPEST) throw damaged();
      } else if ((c === 125 || c === 93) && depth) {
        depth -= 1;
        if (depth) continue;
        let one: unknown;
        try {
          one = JSON.parse(open.join('') + text.slice(start, i + 1));
        } catch {
          throw damaged();
        }
        yield one as Record<string, unknown>;
        open = [];
        length = 0;
        start = -1;
      }
      // Between two objects only what a list or lines need: spaces, commas, brackets, and the mark at the start of a file.
      else if (!depth && !(c <= 32 || c === 44 || c === 91 || c === 93 || c === 0xfeff)) throw damaged();
    }
    if (depth) open.push(text.slice(start));
    length += depth ? text.length - start : 0;
    if (length > MAX_ONE) throw new Problem('format', `One record in "${name}" is larger than ${MAX_ONE / 1024 / 1024} MB, too large to be read. Export a shorter time, or as one record a line.`);
  }
  if (depth) throw damaged();
}
