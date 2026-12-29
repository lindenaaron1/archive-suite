/** Files the program reads while it runs: beside the bundle in a function, in node_modules when it runs from the source. */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const here = import.meta.dirname;

/** `name` beside the bundle, or `inPackage` ("package/path/file") from node_modules. */
export function asset(name: string, inPackage: string): string {
  const beside = path.join(here, name);
  if (existsSync(beside)) return beside;
  const parts = inPackage.split('/');
  const pkg = parts.splice(0, inPackage.startsWith('@') ? 2 : 1).join('/');
  const require = createRequire(import.meta.url);
  for (const dir of require.resolve.paths(pkg) ?? []) {
    const file = path.join(dir, pkg, ...parts);
    if (existsSync(file)) return file;
  }
  throw new Error(`A part of the program is missing: ${name}`);
}
