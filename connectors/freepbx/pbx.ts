/** The folders of a FreePBX over SFTP. Tells a day without calls from a folder that can't be read, and connects again once. */
import { Problem } from '../../core/contract.js';
import type { RemoteFile, RemoteFolder } from '../../core/sftp.js';

/** The folder has more files than the archive can list. */
export const isFull = (err: unknown): boolean => err instanceof Problem && /more than \d+ files/.test(err.message);
const stops = (err: unknown): boolean => !(err instanceof Problem) || err.kind === 'limit' || err.kind === 'key' || isFull(err);

export interface Opened {
  readonly there: boolean;
  readonly files: readonly RemoteFile[];
  /** Why it can't be read: the right is missing, or it has too many files. */
  readonly bad?: 'right' | 'full';
}

export class Pbx {
  private server: RemoteFolder | undefined;
  constructor(private readonly root: string, private readonly connect: () => Promise<RemoteFolder>) {}

  async open(): Promise<void> {
    this.server = await this.connect();
  }
  close(): void {
    this.server?.close();
  }

  private path(folder: string): string {
    return folder.startsWith('/') || !folder ? folder || this.root : `${this.root.replace(/\/$/, '')}/${folder}`;
  }

  /** Runs `get`. If it fails although the connection works, the reason lies with what was asked for: undefined. */
  private async ask<T>(get: (s: RemoteFolder) => Promise<T>): Promise<T | undefined> {
    for (let again = false; ; again = true) {
      try {
        return await get(this.server!);
      } catch (err) {
        if (stops(err)) throw err;
        try {
          await this.server!.list(this.root, 0);
          return undefined;
        } catch (dead) {
          if (isFull(dead)) return undefined;
          if (again || stops(dead)) throw dead;
          this.close();
          await this.open();
        }
      }
    }
  }

  /** The folder of a file that was listed here, in the way the other questions take it. */
  folderOf(path: string): string {
    const folder = path.slice(0, path.lastIndexOf('/'));
    const root = this.root.replace(/\/+$/, '');
    return folder === root ? '' : folder.startsWith(`${root}/`) ? folder.slice(root.length + 1) : folder;
  }

  /** The files of one folder, without the folders in it. Undefined: it can't be opened. */
  list(folder: string, deep = 0): Promise<RemoteFile[] | undefined> {
    return this.ask((s) => s.list(this.path(folder), deep));
  }

  /**
   * Files of a year, a month or a day, such as "2026/03/02". Nothing if there is no such folder. `sure`: finds out if a
   * folder that doesn't open is missing or closed.
   */
  async filesOf(folder: string, sure = true): Promise<Opened> {
    try {
      const files = await this.list(folder);
      if (files) return { there: true, files };
    } catch (err) {
      if (!isFull(err)) throw err;
      return { there: true, files: [], bad: 'full' };
    }
    if (!sure) return { there: false, files: [] };
    const cut = folder.lastIndexOf('/');
    const [above, name] = [folder.slice(0, Math.max(0, cut)), folder.slice(cut + 1)];
    // The server gives the same answer for "not there" and "not allowed". If everything beside it opens, it isn't there.
    let all: readonly RemoteFile[] | undefined;
    try {
      all = await this.list(above, 1);
    } catch (err) {
      if (!isFull(err)) throw err;
      // So much beside it opens that this one can only be missing.
      return { there: false, files: [] };
    }
    if (!all) {
      // Perhaps the folder above isn't there either.
      const up = above && !above.startsWith('/') ? await this.filesOf(above) : undefined;
      return up && !up.there && !up.bad ? { there: false, files: [] } : { there: false, files: [], bad: 'right' };
    }
    const mine = all.filter((f) => f.name.startsWith(`${name}/`)).map((f) => ({ ...f, name: f.name.slice(name.length + 1) }));
    return { there: mine.length > 0, files: mine };
  }

  /** The first piece is read here, so that a file that isn't given out is noticed before the item is made. */
  async read(file: RemoteFile): Promise<AsyncIterable<Uint8Array>> {
    const got = await this.ask(async (s) => {
      const it = s.stream(file.path)[Symbol.asyncIterator]();
      return { it, first: await it.next() };
    });
    if (!got) throw new Problem('permission', `The PBX doesn't give out "${file.name}". The user of the archive needs the right to read it, or it was deleted a moment ago.`);
    const { it, first } = got;
    return (async function* () {
      try {
        for (let r = first; !r.done; r = await it.next()) yield r.value;
      } finally {
        await it.return?.();
      }
    })();
  }
}
