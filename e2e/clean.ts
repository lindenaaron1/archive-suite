import { rmSync } from 'node:fs';

/** Deletes the archive of this run. */
export default function clean(): void {
  const folder = process.env.E2E_FOLDER;
  if (folder && /archive-suite-e2e-\d+$/.test(folder)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}
