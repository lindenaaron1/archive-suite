/**
 * What the programs for a computer of your own share: ZIP files that the archive reads, folders and files that only the
 * user of the program can open, and a lock, so that two runs never disturb each other. Nothing here goes to the internet.
 */
import { closeSync, copyFileSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { crc32 } from 'node:zlib';

/** Only for the user the program runs as. On Windows the rights of the folder above count. */
export const PRIVATE = { folder: 0o700, file: 0o600 };

export const makeFolder = (folder) => mkdirSync(folder, { recursive: true, mode: PRIVATE.folder });
export const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
/** Comes back only when the text stands on the disk, so that a power cut can't take it away again. */
const put = (file, flag, text) => {
  const fd = openSync(file, flag, PRIVATE.file);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};
/** All at once: whoever reads it sees the old text or the new one. */
export const write = (file, text) => {
  put(`${file}.part`, 'w', text);
  renameSync(`${file}.part`, file);
};
export const append = (file, text) => put(file, 'a', text);

/** An object or a list, or undefined if the text is no JSON. */
export const parsed = (text) => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The lines of a file that holds JSON in each line. A line that was only half written is left out, so that it doesn't
 * stop every later run, and so is one that `right` says no to. The whole file is kept as a copy, and `say` gets a
 * sentence about it.
 */
export function jsonLines(file, say, right = () => true) {
  const all = lines(file);
  const good = all.filter((l) => {
    const value = parsed(l);
    return value && right(value);
  });
  if (good.length < all.length) {
    let copy;
    for (let n = 1; existsSync((copy = `${file}.damaged-${n}`)); n++);
    copyFileSync(file, copy);
    write(file, good.map((l) => `${l}\n`).join(''));
    say(`${all.length - good.length} of ${all.length} lines in ${file} can't be read, probably after a power cut or a full disk. The program goes on without them. A copy of the file is in ${copy}.`);
  }
  return good;
}

/** A text file that the settings name, such as one with a key. `what`: what a person has to save in it. */
export function readText(file, what, settings) {
  const text = existsSync(file) && statSync(file).isFile() ? readFileSync(file, 'utf8').trim() : '';
  if (!text) throw new Error(`The file ${file} is missing or empty. Save ${what} in it, or name another file in ${settings}.`);
  return text;
}

/** The place where the last run stopped, or `first`. `advice` says what to do if the file can't be read, or `right` says no to it. */
export function readState(file, first, advice, right = () => true) {
  if (!existsSync(file)) return first;
  const state = parsed(readFileSync(file, 'utf8'));
  if (!state || !right(state)) throw new Error(`The file ${file} can't be read, probably after a power cut or a full disk. ${advice}`);
  return state;
}

/** A ZIP file that is written piece by piece, without packing: pictures and sounds don't get smaller. */
class Zip {
  constructor(file) {
    this.fd = openSync(file, 'w', PRIVATE.file);
    this.at = 0;
    this.entries = [];
  }
  put(data) {
    let done = 0;
    while (done < data.length) done += writeSync(this.fd, data, done, data.length - done, this.at + done);
    this.at += data.length;
  }
  static head(sign, e) {
    const h = Buffer.alloc(sign === 0x02014b50 ? 46 : 30);
    h.writeUInt32LE(sign, 0);
    let p = 4;
    if (h.length === 46) p = h.writeUInt16LE(20, p);
    p = h.writeUInt16LE(20, p); // version
    p = h.writeUInt16LE(0x0800, p); // names in UTF-8
    p = h.writeUInt16LE(0, p); // not packed
    p = h.writeUInt16LE(0, p);
    p = h.writeUInt16LE(0x21, p); // 1 January 1980
    p = h.writeUInt32LE(e.crc, p);
    p = h.writeUInt32LE(e.size, p);
    p = h.writeUInt32LE(e.size, p);
    p = h.writeUInt16LE(e.name.length, p);
    if (h.length === 46) h.writeUInt32LE(e.start, 42);
    return Buffer.concat([h, e.name]);
  }
  /** `pieces` may break off with an error; then nothing of this file stays. */
  async add(name, pieces) {
    const e = { name: Buffer.from(name), start: this.at, crc: 0, size: 0 };
    this.put(Zip.head(0x04034b50, e));
    try {
      for await (const piece of pieces) {
        this.put(piece);
        e.crc = crc32(piece, e.crc);
        e.size += piece.length;
      }
    } catch (err) {
      ftruncateSync(this.fd, e.start);
      this.at = e.start;
      throw err;
    }
    const head = Zip.head(0x04034b50, e);
    writeSync(this.fd, head, 0, head.length, e.start);
    this.entries.push(e);
  }
  close() {
    const start = this.at;
    for (const e of this.entries) this.put(Zip.head(0x02014b50, e));
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.entries.length, 8);
    end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(this.at - start, 12);
    end.writeUInt32LE(start, 16);
    this.put(end);
    fsyncSync(this.fd);
    closeSync(this.fd);
  }
}

/** A ZIP file of this kind holds 65,535 files at most. The rest is room for the files of the last message and the lists. */
export const MOST_FILES = 60_000;

/** The folder "out". A ZIP file gets its name only when it is complete: the archive leaves files alone that end in ".part". */
export class Outbox {
  constructor(folder) {
    makeFolder(folder);
    this.folder = folder;
    this.file = path.join(folder, 'next.zip.part');
  }
  open() {
    this.zip ??= new Zip(this.file);
    return this.zip;
  }
  /** Time to finish the open ZIP file: it has more bytes than `large`, or nearly as many files as it can hold. */
  full(large) {
    return Boolean(this.zip) && (this.zip.at > large || this.zip.entries.length >= MOST_FILES);
  }
  finish(name) {
    this.zip.close();
    this.zip = undefined;
    renameSync(this.file, path.join(this.folder, name));
  }
  /** Lets go of what isn't finished. */
  drop() {
    if (!this.zip) return;
    closeSync(this.zip.fd);
    this.zip = undefined;
    rmSync(this.file, { force: true });
  }
}

/** Without a sign of life for so long, the number of the run may belong to another program by now. */
const SILENT = 6 * 3_600_000;

const runs = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

/**
 * Lets only one run at a time work in this folder. Undefined: another one is at work. Call `alive` now and then, and
 * `free` at the end. The lock of a run that broke off is taken over as soon as its process is gone.
 */
export function takeLock(folder, now = () => Date.now()) {
  makeFolder(folder);
  const file = path.join(folder, 'running');
  const pid = `${process.pid}`;
  for (let again = false; ; again = true) {
    try {
      // "wx" fails if the file is there, so of two starts in the same moment only one gets it.
      const fd = openSync(file, 'wx', PRIVATE.file);
      writeSync(fd, pid);
      closeSync(fd);
      let last = now();
      return {
        alive: () => {
          if (now() - last < 30_000) return;
          last = now();
          utimesSync(file, last / 1000, last / 1000);
        },
        free: () => rmSync(file, { force: true }),
      };
    } catch (err) {
      if (err.code !== 'EEXIST' || again) {
        if (err.code === 'EEXIST') return undefined;
        throw err;
      }
    }
    let owner;
    try {
      owner = readFileSync(file, 'utf8');
      // Without a number yet, it was made in this very moment.
      const quiet = now() - statSync(file).mtimeMs;
      if (owner ? runs(Number(owner)) && quiet < SILENT : quiet < 60_000) return undefined;
      // Moved away first: if another start was quicker, its new lock is put back.
      const old = `${file}.${pid}.old`;
      renameSync(file, old);
      if (readFileSync(old, 'utf8') !== owner) {
        renameSync(old, file);
        return undefined;
      }
      rmSync(old, { force: true });
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}

/** Runs `main` when the file was started by itself, and ends with 1 if something needs a person. */
export function start(main) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
