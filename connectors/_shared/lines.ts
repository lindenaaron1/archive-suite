/** Files that are read line by line. */
import { textPieces } from '../../core/encoding.js';
import type { InFile } from '../../core/readers/_reader.js';
import { parseJson } from '../../core/readers/_json-text.js';

/** Joins the pieces of a file to lines. */
export async function* linesOf(text: AsyncIterable<string>): AsyncGenerator<string> {
  let open: string[] = [];
  for await (const t of text) {
    let from = 0;
    for (let i = t.indexOf('\n'); i >= 0; i = t.indexOf('\n', from)) {
      open.push(t.slice(from, i));
      const line = open.join('');
      open = [];
      from = i + 1;
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
    }
    if (from < t.length) open.push(t.slice(from));
  }
  if (open.length) yield open.join('');
}

/** The lines of a file with one JSON object a line, without the empty ones. `value` is undefined for a line that is none. */
export async function* jsonLines(f: InFile): AsyncGenerator<{ readonly line: string; readonly value: unknown }> {
  for await (const raw of linesOf(textPieces(await f.stream()))) {
    const line = raw.trim();
    if (!line) continue;
    // Looked at first, because a million broken lines take long to be tried.
    yield { line, value: line.startsWith('{') && line.endsWith('}') ? orNothing(line) : undefined };
  }
}
export function orNothing(text: string): unknown {
  try {
    return parseJson(text);
  } catch {
    return undefined;
  }
}
