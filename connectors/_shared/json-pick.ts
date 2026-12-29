/** Takes single values out of a JSON file of any size, such as each message of a chat, without holding the rest of it. */
import { Problem } from '../../core/contract.js';
import { textPieces } from '../../core/encoding.js';
import { DEEPEST } from '../../core/readers/_json-text.js';

/** Most letters of one value that is read whole. */
const LARGEST = 50 * 1024 * 1024;

export interface Picked {
  /** The names on the way to it, from the outside. Places in lists have none. */
  readonly path: readonly string[];
  readonly value: unknown;
}
type Level = { readonly object: boolean; name?: string; atName: boolean };

/**
 * `want` is asked for each value by its path and its first sign: "{" for an object, "[" for a list. `inList`: it is an entry
 * of a list. What it wants is read whole, and nothing inside it is asked for. `what` names the file in the sentence of a Problem.
 */
export async function* pickJson(source: AsyncIterable<Uint8Array>, what: string, want: (path: readonly string[], first: string, inList: boolean) => boolean, signs?: { lost: number }): AsyncGenerator<Picked> {
  const damaged = () => new Problem('format', `${what} is not complete, or it is damaged.`);
  const levels: Level[] = [];
  const special = /["\\]/g;
  let quoted = false;
  let escaped = false;
  /** The name that is being read, in pieces. */
  let name: string[] | undefined;
  let taking: { readonly path: string[]; readonly parts: string[]; size: number; readonly depth: number; readonly plain: boolean } | undefined;
  let begun = false;
  let ended = false;
  const parse = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      throw damaged();
    }
  };

  function* piece(text: string): Generator<Picked> {
    let from = 0;
    const finish = (to: number): Picked => {
      const { path, parts } = taking!;
      parts.push(text.slice(from, to));
      taking = undefined;
      return { path, value: parse(parts.join('')) };
    };
    for (let i = 0; i < text.length; i++) {
      if (quoted) {
        if (escaped) {
          escaped = false;
          continue;
        }
        special.lastIndex = i;
        const next = special.exec(text);
        if (!next) break;
        i = next.index;
        if (next[0] === '\\') {
          escaped = true;
          continue;
        }
        quoted = false;
        if (name) {
          name.push(text.slice(from, i));
          levels[levels.length - 1].name = String(parse(`"${name.join('')}"`));
          name = undefined;
        } else if (taking && !taking.plain && taking.depth === levels.length) yield finish(i + 1);
        continue;
      }
      const c = text[i];
      if (c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === ':' || c === '\ufeff') continue;
      const top = levels[levels.length - 1] as Level | undefined;
      if (c === ',') {
        if (taking?.plain) yield finish(i);
        if (!top) throw damaged();
        if (top.object) top.atName = true;
        continue;
      }
      if (c === '}' || c === ']') {
        if (taking?.plain) yield finish(i);
        if (!top || top.object !== (c === '}')) throw damaged();
        levels.pop();
        if (taking && taking.depth === levels.length) yield finish(i + 1);
        if (!levels.length) ended = true;
        continue;
      }
      if (ended) throw damaged();
      begun = true;
      if (top?.object && top.atName) {
        if (c !== '"') throw damaged();
        top.atName = false;
        quoted = true;
        if (!taking) {
          name = [];
          from = i + 1;
        }
        continue;
      }
      const plain = c !== '{' && c !== '[' && c !== '"';
      if (!taking) {
        const path = levels.flatMap((l) => (l.name === undefined ? [] : [l.name]));
        if (want(path, c, top !== undefined && !top.object)) {
          taking = { path, parts: [], size: 0, depth: levels.length, plain };
          from = i;
        }
      }
      if (c === '"') quoted = true;
      else if (!plain && levels.push({ object: c === '{', atName: c === '{' }) > DEEPEST) throw damaged();
    }
    if (taking) {
      taking.parts.push(text.slice(from));
      if ((taking.size += text.length - from) > LARGEST) throw new Problem('format', `One entry in ${what} is larger than ${LARGEST / 1024 / 1024} MB, too large to be read.`);
    } else if (name) {
      name.push(text.slice(from));
      if (name.length > 1000) throw damaged();
    }
  }

  for await (const t of textPieces(source, signs)) yield* piece(t);
  if (levels.length || quoted || !begun) throw damaged();
}
