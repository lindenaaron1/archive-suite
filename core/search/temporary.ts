/** Folders for the files of the index while they are worked on, and clearing away what a stopped program left of them. */
import { randomBytes } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Problem } from '../contract.js';

export const diskFull = () => new Problem('setup', 'The disk the search works on is full. On your own computer, make some room on it. In AWS, try again in a few minutes.');

const ours = new Set<string>();
/** The name of a new folder for temporary files: "archive-search-<process>-<random>". */
export function ownFolder(kind: 'archive-search-' | 'archive-index-'): string {
  const name = `${kind}${process.pid}-${randomBytes(4).toString('hex')}`;
  ours.add(name);
  clearLeft(kind);
  return path.join(tmpdir(), name);
}

function lives(pid: number): boolean {
  try {
    process.kill(pid, 0); // asks only
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Takes away what a stopped program left behind. AWS keeps the disk when it stops a function for time or memory, and
 * begins the next one on it, perhaps with the same process number; nobody else uses that disk. Elsewhere other copies of
 * this program can be at work, so only the folders of processes that are gone are cleared.
 */
export function clearLeft(kind: string): void {
  const alone = !!process.env.AWS_LAMBDA_FUNCTION_NAME;
  for (const name of readdirSync(tmpdir()).filter((n) => n.startsWith(kind) && !ours.has(n))) {
    const pid = Number(/^\d+/.exec(name.slice(kind.length))?.[0]);
    if (!pid || (!alone && lives(pid))) continue;
    try {
      rmSync(path.join(tmpdir(), name), { recursive: true, force: true });
    } catch {
      // Not ours to take away, or still open. It is tried again next time.
    }
  }
}
