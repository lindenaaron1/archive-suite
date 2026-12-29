// The build as the setup needs it: the list of connectors, the functions and the page, each in a process of its own,
// so that a small machine such as CloudShell gets its memory back in between.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
for (const args of [['generate.mjs'], ['build.mjs', 'functions'], ['build.mjs', 'web']]) {
  const r = spawnSync(process.execPath, [path.join(here, args[0]), ...args.slice(1)], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
