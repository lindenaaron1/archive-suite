/** What the tests need to know about a folder: every file in it with its size, its time and what it holds. */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export function everything(folder: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, e.name);
      if (e.isDirectory()) walk(at);
      else out.push(`${path.relative(folder, at)}|${statSync(at).size}|${statSync(at).mtimeMs}|${createHash('sha256').update(readFileSync(at)).digest('hex')}`);
    }
  };
  walk(folder);
  return out.sort();
}
