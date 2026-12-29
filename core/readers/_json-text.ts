/** JSON that somebody else wrote. */

/** No service writes lists and objects deeper into each other. What walks through deeper ones would break off. */
export const DEEPEST = 100;

function isDeeper(text: string): boolean {
  // Each level needs a sign at its beginning and one at its end.
  if (text.length <= DEEPEST * 2) return false;
  const signs = /["{}[\]]/g;
  let depth = 0;
  for (let m = signs.exec(text); m; m = signs.exec(text)) {
    const c = m[0];
    if (c === '{' || c === '[') {
      if ((depth += 1) > DEEPEST) return true;
    } else if (c !== '"') depth -= 1;
    else {
      // Goes on behind the end of the string.
      let end = text.indexOf('"', signs.lastIndex);
      while (end > 0 && isEscaped(text, end)) end = text.indexOf('"', end + 1);
      if (end < 0) return false;
      signs.lastIndex = end + 1;
    }
  }
  return false;
}
function isEscaped(text: string, at: number): boolean {
  let n = 0;
  while (text[at - 1 - n] === '\\') n += 1;
  return n % 2 === 1;
}

/** Like JSON.parse. It refuses a text that is deeper than any service writes. */
export function parseJson(text: string): unknown {
  if (isDeeper(text)) throw new SyntaxError('Too many lists and objects in each other.');
  return JSON.parse(text);
}
