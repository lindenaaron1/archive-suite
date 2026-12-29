#!/usr/bin/env node
/**
 * Fetches the kept chats of WeCom and writes them into ZIP files that the archive reads.
 *
 *   node wecom.mjs [settings file]        Start it every hour. WeCom gives out only the last five days.
 *
 * It runs on a computer of your own whose internet address is on WeCom's list of trusted addresses. It needs WeCom's own
 * SDK, which you download from WeCom, and Node 22.20 or newer. Copy wecom.json.example to wecom.json and fill it in:
 *
 *   corpId       My Company, Company Information, Company ID
 *   secretFile   a text file with the secret of the chat archive
 *   sdk          WeWorkFinanceSdk.dll (Windows) or libWeWorkFinanceSdk_C.so (Linux)
 *   keys         for each version of the public key in WeCom: the file with the private key that belongs to it
 *   out          the folder for the ZIP files
 *   proxy        "http://10.0.0.1:8081", and proxyLogin "name:password", if this computer needs one
 *
 * A file names.json beside it, such as { "pat": "Pat Example" }, gives names to the IDs of people. Nothing is changed or
 * deleted at WeCom. Ends with 0 if all is well, and with 1 if something needs you.
 */
import { constants, createHash, createPublicKey, privateDecrypt, publicEncrypt } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { append, jsonLines, lines, makeFolder, MOST_FILES, Outbox, parsed, readState, readText, start, takeLock, write } from './outbox.mjs';

const LIMIT = 1000;
/** A ZIP file is closed when it is larger than this. */
const LARGE = 500 * 1024 * 1024;
const FIVE_DAYS = 5 * 86_400_000;
/** WeCom doesn't have the file, or no longer has it. */
const GONE = [10005, 10010];
/** Files in trouble are asked for again for so long in one run. The others are first in the next one. */
const RETRY = 3_600_000;
const PAUSES = [1000, 3000, 9000, 27_000];

/** The numbers in WeCom's own header file. */
const REASONS = {
  10000: 'A setting is wrong.',
  10001: 'WeCom can\'t be reached.',
  10002: 'WeCom\'s answer can\'t be read.',
  10003: 'WeCom\'s SDK has a fault.',
  10004: 'The key is wrong.',
  10005: 'WeCom doesn\'t know this file.',
  10006: 'It can\'t be decrypted.',
  10007: 'There is no private key for this version of the public key.',
  10008: 'The key of the message can\'t be read.',
  10009: 'The internet address of this computer isn\'t on WeCom\'s list of trusted addresses.',
  10010: 'WeCom no longer has it. It keeps chats for five days.',
  10011: 'The certificate of WeCom can\'t be checked.',
};

export class SdkError extends Error {
  constructor(code, what) {
    super(`${what}: ${REASONS[code] ?? 'WeCom\'s SDK refused it.'} (${code})`);
    this.code = code;
    this.reason = `${REASONS[code] ?? 'WeCom\'s SDK refused it.'} (${code})`;
  }
}

/** WeCom's SDK, in the few words this program needs. `koffi` calls functions of a library from Node. */
export function openSdk(koffi, { file, corpId, secret, proxy = '', proxyLogin = '' }) {
  const lib = koffi.load(file);
  const f = Object.fromEntries(
    [
      'void *NewSdk()',
      'int Init(void *sdk, const char *corpid, const char *secret, const char *cert_path)',
      'int GetChatData(void *sdk, uint64_t seq, uint32_t limit, const char *proxy, const char *passwd, int timeout, void *out)',
      'int DecryptData(const char *encrypt_key, const char *encrypt_msg, void *out)',
      'int GetMediaData(void *sdk, const char *indexbuf, const char *file, const char *proxy, const char *passwd, int timeout, void *out)',
      'void DestroySdk(void *sdk)',
      'void *NewSlice()',
      'void FreeSlice(void *slice)',
      'void *GetContentFromSlice(void *slice)',
      'int GetSliceLen(void *slice)',
      'void *NewMediaData()',
      'void FreeMediaData(void *media)',
      'const char *GetOutIndexBuf(void *media)',
      'void *GetData(void *media)',
      'uint64_t GetDataLen(void *media)',
      'int IsMediaDataFinish(void *media)',
    ].map((line) => [/(\w+)\(/.exec(line)[1], lib.func(line)]),
  );
  const check = (code, what) => {
    if (code !== 0) throw new SdkError(code, what);
  };
  const bytes = (pointer, length) => (length ? Buffer.from(koffi.decode(pointer, 'uint8_t', length)) : Buffer.alloc(0));
  const text = (get, what) => {
    const slice = f.NewSlice();
    try {
      check(get(slice), what);
      return bytes(f.GetContentFromSlice(slice), f.GetSliceLen(slice)).toString('utf8').replace(/\0+$/, '');
    } finally {
      f.FreeSlice(slice);
    }
  };
  const sdk = f.NewSdk();
  check(f.Init(sdk, corpId, secret, ''), 'Starting the SDK');
  return {
    chats: (seq, limit) => text((out) => f.GetChatData(sdk, seq, limit, proxy, proxyLogin, 30, out), 'Fetching chats'),
    decrypt: (key, message) => text((out) => f.DecryptData(key, message, out), 'Decrypting a message'),
    media(file, index) {
      const media = f.NewMediaData();
      try {
        check(f.GetMediaData(sdk, index, file, proxy, proxyLogin, 30, media), 'Fetching a file');
        return { data: bytes(f.GetData(media), Number(f.GetDataLen(media))), next: f.GetOutIndexBuf(media) ?? '', done: f.IsMediaDataFinish(media) !== 0 };
      } finally {
        f.FreeMediaData(media);
      }
    },
    close: () => f.DestroySdk(sdk),
  };
}

/** The name of a file of WeCom inside the ZIP file. */
export const mediaName = (sdkfileid) => `media/${createHash('sha256').update(sdkfileid).digest('hex').slice(0, 32)}`;

/** Every file that a message names, however deep it stands. Parts of a mixed message are JSON inside of JSON. */
export function filesIn(value, out = new Map()) {
  if (typeof value === 'string' && /^\s*\{/.test(value)) {
    try {
      filesIn(JSON.parse(value), out);
    } catch {
      // only words that begin with a bracket
    }
  } else if (value && typeof value === 'object') {
    if (typeof value.sdkfileid === 'string' && value.sdkfileid) out.set(value.sdkfileid, value.md5sum);
    for (const v of Object.values(value)) filesIn(v, out);
  }
  return out;
}

/** Large numbers would lose their last digits in JavaScript. */
const parse = (text) => JSON.parse(text, (k, v, c) => (k === 'seq' && c?.source ? BigInt(c.source) : v));
const store = (value) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? String(v) : v));

/** Older versions of Node can't open what WeCom sealed. That must not look as if a key were wrong. */
function checkNode(keys, decrypt) {
  for (const pem of Object.values(keys)) {
    let sealed;
    try {
      sealed = publicEncrypt({ key: createPublicKey(pem), padding: constants.RSA_PKCS1_PADDING }, Buffer.from('try'));
    } catch {
      continue; // this key is no key; the messages that need it say so
    }
    try {
      if (decrypt({ key: pem, padding: constants.RSA_PKCS1_PADDING }, sealed).toString() === 'try') return;
    } catch {
      // said below
    }
    throw new Error(`This version of Node.js (${process.version}) can't decrypt chats of WeCom. Install Node.js 22.20 or newer.`);
  }
}

/**
 * One run: everything that is new since the last one. `folder` holds the place (state.json), messages that couldn't be
 * decrypted yet (unread.jsonl), messages that aren't in the form WeCom describes (strange.jsonl), and messages with a file
 * that couldn't be fetched yet (again.jsonl). Gives what was done, and in `trouble` what a person has to do. `alive` is
 * called again and again while it works.
 */
export async function run({ sdk, folder, out, keys, names, now = () => Date.now(), wait = (ms) => new Promise((r) => setTimeout(r, ms)), large = LARGE, decrypt = privateDecrypt, alive = () => undefined }) {
  checkNode(keys, decrypt);
  makeFolder(folder);
  const box = new Outbox(out);
  const [stateFile, unreadFile, strangeFile, againFile] = ['state.json', 'unread.jsonl', 'strange.jsonl', 'again.jsonl'].map((n) => path.join(folder, n));
  const state = readState(stateFile, { seq: '0' }, 'Delete it, and start the program again. It then fetches the last five days anew, and the archive keeps nothing twice.', (s) => /^\d+$/.test(s.seq) && (s.at === undefined || typeof s.at === 'string'));
  const done = { messages: 0, files: 0, zips: [], trouble: [] };
  const say = (what) => void done.trouble.push(what);
  if (state.at && now() - Date.parse(state.at) > FIVE_DAYS) done.trouble.push(`The last run was on ${state.at.slice(0, 10)}. WeCom gives out only the last five days, so messages in between may be missing. Start this program every hour.`);

  /** Tries again after a short fault of the network. */
  const patient = async (get) => {
    for (let n = 0; ; n++) {
      alive();
      try {
        return await get();
      } catch (err) {
        if (err?.code !== 10001 || n >= PAUSES.length) throw err;
        await wait(PAUSES[n]);
      }
    }
  };
  const chats = async (seq, limit) => {
    const answer = parse(await patient(() => sdk.chats(BigInt(seq), limit)));
    if (answer.errcode) throw new Error(`WeCom refused to give out chats: ${answer.errmsg} (${answer.errcode})`);
    return answer.chatdata ?? [];
  };

  /** Messages with files that are to be tried again: { text, until, files }. */
  let again = jsonLines(againFile, say, (a) => typeof a.text === 'string' && parsed(a.text) && Array.isArray(a.files) && a.files.every(Array.isArray) && Number.isFinite(a.until)).map((l) => JSON.parse(l));
  let zip;
  /** `had`: the files that were asked for already, and if they are to be asked for again. */
  const open = () => {
    zip ??= { zip: box.open(), lines: [], late: [], missing: [], unread: [], strange: [], had: new Map(), again: [] };
    return zip;
  };
  const full = () => box.full(large) || zip?.lines.length >= MOST_FILES;
  /** The ZIP file is finished before the place moves on: a run that breaks off is only done again. */
  const close = async (from, to) => {
    if (!zip) return;
    const { lines: all, late, missing, unread, strange } = zip;
    if (unread.length) write(unreadFile, [...new Set([...lines(unreadFile), ...unread])].join('\n') + '\n');
    if (strange.length) {
      append(strangeFile, strange.map((l) => `${l}\n`).join(''));
      say(`${strange.length} ${strange.length === 1 ? 'message' : 'messages'} of WeCom could be decrypted, but what came out isn't in the form that WeCom describes. The archive can't take that. It is kept as it came in ${strangeFile}. Ask WeCom about it.`);
    }
    if (all.length || late.length) {
      for (const [name, list] of [['messages.jsonl', all], ['again.jsonl', late], ['missing.jsonl', missing]]) if (list.length) await zip.zip.add(name, [Buffer.from(list.join('\n') + '\n')]);
      if (names) await zip.zip.add('names.json', [Buffer.from(JSON.stringify(names))]);
      const name = `wecom-${from}-${to}-${new Date(now()).toISOString().replace(/\D/g, '').slice(0, 14)}-${done.zips.length + 1}.zip`;
      box.finish(name);
      done.messages += all.length;
      done.zips.push(name);
    } else box.drop();
    if (zip.again.length) {
      again.push(...zip.again);
      write(againFile, again.map((a) => JSON.stringify(a)).join('\n') + '\n');
    }
    zip = undefined;
  };

  async function* media(id, md5) {
    const hash = createHash('md5');
    for (let index = ''; ; ) {
      const part = await patient(() => sdk.media(id, index));
      hash.update(part.data);
      yield part.data;
      if (part.done) break;
      if (!part.next || part.next === index) throw new SdkError(10002, 'Fetching a file');
      index = part.next;
    }
    if (md5 && hash.digest('hex') !== md5.toLowerCase()) throw Object.assign(new Error('damaged'), { code: 0, reason: 'It arrived damaged from WeCom.' });
  }


  /** Decrypts one message and fetches its files. False: it can't be decrypted. */
  const take = async (entry) => {
    const pem = keys[String(entry.publickey_ver)];
    let text;
    try {
      if (!pem) throw new SdkError(10007, 'Decrypting a message');
      const key = decrypt({ key: pem, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(entry.encrypt_random_key, 'base64')).toString('utf8');
      text = sdk.decrypt(key, entry.encrypt_chat_msg).replace(/[\r\n]+/g, ' ');
    } catch (err) {
      const why = err instanceof SdkError ? err.reason : 'The private key doesn\'t belong to the public key in WeCom.';
      if (!done.trouble.some((t) => t.includes(`version ${entry.publickey_ver}`))) done.trouble.push(`Messages with the public key of version ${entry.publickey_ver} can't be read: ${why} They are kept in unread.jsonl. Put the right private key into "keys", and the next run reads them.`);
      return false;
    }
    const z = open();
    const message = parsed(text);
    if (!message) {
      z.strange.push(store(entry));
      return true;
    }
    const failed = [];
    for (const [id, md5] of filesIn(message)) {
      const name = mediaName(id);
      if (z.had.has(name)) {
        if (z.had.get(name)) failed.push([id, md5]);
        continue;
      }
      const err = await fetched(z, name, id, md5);
      const gone = GONE.includes(err?.code);
      z.had.set(name, Boolean(err) && !gone);
      if (!err) continue;
      if (!gone) failed.push([id, md5]);
      z.missing.push(JSON.stringify({ file: name, reason: gone ? err.reason : `${err.reason} It is tried again for five days.` }));
    }
    if (failed.length) z.again.push({ text, until: now() + FIVE_DAYS, files: failed });
    z.lines.push(text);
    return true;
  };

  /** Puts a file into the ZIP file. Gives the reason if that isn't possible. */
  const fetched = async (z, name, id, md5) => {
    try {
      for (let twice = false; ; twice = true) {
        try {
          await z.zip.add(name, media(id, md5));
          done.files += 1;
          return undefined;
        } catch (err) {
          if (twice || typeof err?.code !== 'number' || err.code === 10001 || GONE.includes(err.code)) throw err;
        }
      }
    } catch (err) {
      if (typeof err?.code !== 'number') throw err;
      // If chats still come, the fault is with this one file.
      if (err.code === 10001) await chats(state.seq, 1);
      return err;
    }
  };

  /**
   * Files that couldn't be fetched in an earlier run, after everything new. When everything is there that can still
   * come, the message goes to the archive once more, with all its files.
   */
  const tryAgain = async (before) => {
    again = again.filter((a) => !before.includes(a));
    const began = now();
    let lost = 0;
    const save = async (rest) => {
      await close('again', now());
      write(againFile, [...again, ...rest].map((a) => `${JSON.stringify(a)}\n`).join(''));
    };
    for (const [n, a] of before.entries()) {
      if (now() - began > RETRY) {
        again = [...before.slice(n), ...again];
        break;
      }
      const z = open();
      const all = [...filesIn(JSON.parse(a.text))];
      const notes = [];
      let [some, still, given] = [false, false, 0];
      for (const [id, md5] of [...a.files, ...all.filter(([x]) => !a.files.some(([f]) => f === x))]) {
        const name = mediaName(id);
        const err = z.had.has(name) ? undefined : await fetched(z, name, id, md5);
        if (!err) {
          z.had.set(name, false);
          some ||= a.files.some(([f]) => f === id);
        } else if (GONE.includes(err.code) || now() >= a.until) {
          notes.push(JSON.stringify({ file: name, reason: err.reason }));
          given += a.files.some(([f]) => f === id) ? 1 : 0;
        } else {
          still = true;
          break;
        }
      }
      if (still) again.push(a);
      else {
        lost += given;
        if (some) {
          z.late.push(a.text);
          z.missing.push(...notes);
        }
      }
      if (full()) await save(before.slice(n + 1));
    }
    await save([]);
    if (lost) say(`${lost} ${lost === 1 ? 'file' : 'files'} of WeCom couldn't be fetched for days, and WeCom keeps files for five days. The program has given up. The messages stand in the archive without ${lost === 1 ? 'it' : 'them'}.`);
  };

  try {
    const before = [...again];
    const waiting = jsonLines(unreadFile, say);
    const still = [];
    const save = async (rest) => {
      await close('unread', now());
      write(unreadFile, [...still, ...rest].map((l) => `${l}\n`).join(''));
    };
    for (const [n, line] of waiting.entries()) {
      if (!(await take(JSON.parse(line)))) still.push(line);
      if (full()) await save(waiting.slice(n + 1));
    }
    if (still.length < waiting.length) await save([]);

    for (;;) {
      const list = await chats(state.seq, LIMIT);
      if (!list.length) break;
      const before = BigInt(state.seq);
      let from = state.seq;
      const save = async (seq) => {
        await close(from, seq);
        Object.assign(state, { seq, at: new Date(now()).toISOString() });
        write(stateFile, JSON.stringify(state));
        from = seq;
      };
      for (const entry of list) {
        open();
        if (!(await take(entry))) zip.unread.push(store(entry));
        if (full()) await save(String(entry.seq));
      }
      const last = list.reduce((a, e) => (e.seq > a ? e.seq : a), before);
      if (zip || last > BigInt(from)) await save(String(last));
      if (last === before) break;
    }
    Object.assign(state, { at: new Date(now()).toISOString() });
    write(stateFile, JSON.stringify(state));
    if (before.length) await tryAgain(before);
  } finally {
    box.drop();
  }
  return done;
}

async function main() {
  const file = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'wecom.json'));
  const folder = path.dirname(file);
  if (!existsSync(file)) throw new Error(`There is no settings file ${file}. Copy wecom.json.example to wecom.json and fill it in.`);
  const s = JSON.parse(readFileSync(file, 'utf8'));
  for (const k of ['corpId', 'secretFile', 'sdk', 'keys', 'out']) if (!s[k]) throw new Error(`"${k}" is missing in ${file}.`);
  const text = (name, what) => readText(path.resolve(folder, name), what, file);
  const secret = text(s.secretFile, 'the secret of the chat archive of WeCom');
  const keys = Object.fromEntries(Object.entries(s.keys).map(([version, name]) => [version, text(name, `the private key that belongs to version ${version} of the public key in WeCom`)]));
  const place = path.join(folder, 'work');
  const lock = takeLock(place);
  if (!lock) return console.log('The last run is still going on.');
  let sdk;
  try {
    const { default: koffi } = await import('koffi');
    sdk = openSdk(koffi, { file: path.resolve(folder, s.sdk), corpId: s.corpId, secret, proxy: s.proxy, proxyLogin: s.proxyLogin });
    const own = path.join(folder, 'names.json');
    const names = existsSync(own) ? JSON.parse(readFileSync(own, 'utf8')) : undefined;
    const r = await run({ sdk, folder: place, out: path.resolve(folder, s.out), keys, names, alive: lock.alive });
    console.log(`${new Date().toISOString()} ${r.messages} messages, ${r.files} files${r.zips.length ? `: ${r.zips.join(', ')}` : ''}`);
    for (const t of r.trouble) console.error(t);
    if (r.trouble.length) process.exitCode = 1;
  } finally {
    sdk?.close();
    lock.free();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start(main);
}
