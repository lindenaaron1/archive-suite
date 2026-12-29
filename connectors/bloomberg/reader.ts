/**
 * The daily files of Bloomberg: chats (Instant Bloomberg, "ib"), mail (Bloomberg Message, "msg"), a TAR with the files of
 * each ("att"), and disclaimers ("dscl"). Bloomberg gives the description of what is inside to its customers only. So the
 * reader takes the names of the fields as they are seen in public, in the older and the newer way, and every daily file
 * is kept whole as well.
 */
import { Problem, type Captured, type Person } from '../../core/contract.js';
import { nothingLost, textOf } from '../../core/encoding.js';
import { sha256, versionOf } from '../../core/ids.js';
import { directionOf, numberer } from '../../core/readers/_mapping.js';
import { defineReader, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { readTar } from '../../core/tar.js';
import { gunzip } from '../../core/zip.js';
import { typeOfName } from '../../core/text.js';
import { readTime } from '../../core/time.js';
import { child, childText, xmlElements, type XmlElement } from '../../core/xml.js';
import { baseName, Damaged } from '../_shared/recorded.js';
import { FilesToCome, type Come } from '../_shared/files-to-come.js';
import { cleanXml, xmlOriginal } from '../_shared/xml-text.js';

/**
 * "f123.ib19.260302.xml", "f123.msg.att.260302.0.tar.gz", and ".xml1", ".tar.gz1" of a day that was too large for one
 * file. A package may be called "f123.att.260302.tar.gz" too, without a word on what its files belong to.
 */
const NAME = /(?:^|[./_-])(?:(ib\d{0,3}|msg|dscl)(?:\.att)?|att)\.(\d{6,8})[\w.-]*?\.(xml\d*|tar\.gz\d*|tgz|tar)$/i;
const LARGEST = 200 * 1024 * 1024;
const LOCKED = /\.(gpg|pgp)$/i;
/** So many people of a room are named with each message. A room with more says how many there are. */
const MOST_NAMED = 500;
const PARTS = ['RoomID', 'ParticipantEntered', 'ParticipantLeft', 'Message', 'Attachment', 'FileTransferStarted'];

const isTar = (f: InFile): boolean => /\.(tar\.gz\d*|tgz|tar)$/i.test(f.name);
/** What a file holds: "ib19", "msg", "dscl", or "" for a package that doesn't say it. */
const kindOf = (f: InFile): string => (NAME.exec(f.name)?.[1] ?? '').toLowerCase();
/** "260302": the same for everything of one day. */
const dateOf = (f: InFile): string => NAME.exec(f.name)?.[2].slice(-6) ?? f.name;
/** The same for the chats of a day and for the files that belong to them. */
const dayOf = (f: InFile): string => (NAME.test(f.name) ? `${kindOf(f)} ${NAME.exec(f.name)![2]}`.trim() : f.name);

export default defineReader({
  id: 'bloomberg',
  name: 'Bloomberg: daily files of chats and mail',
  endings: ['.xml', '.tar.gz', '.gpg'],
  together: true,
  look(file, start) {
    if (NAME.test(file.name.replace(LOCKED, ''))) return { sure: 95, what: LOCKED.test(file.name) ? 'A locked daily file of Bloomberg' : 'A daily file of Bloomberg' };
    return /<FileDump[\s>]/.test(textOf(start)) ? { sure: 88, what: 'A daily file of Bloomberg' } : { sure: 0 };
  },
  async *read(ctx, files) {
    // A file that is still locked stays where it is until the key is there. An upload has no key to wait for.
    const locked = files.find((f) => LOCKED.test(f.name));
    if (locked) throw new Problem(ctx.final ? 'format' : 'setup', `"${baseName(locked.name)}" is locked with PGP. ${ctx.final ? 'Unlock it first, or add Bloomberg as a connection with its PGP key.' : 'Enter the PGP private key of this connection.'}`);
    const damaged = new Damaged(ctx);
    // Day by day, so that a delivery of many days is never in memory as a whole.
    const days = new Map<string, InFile[]>();
    for (const f of files) {
      const day = days.get(dateOf(f));
      if (day) day.push(f);
      else days.set(dateOf(f), [f]);
    }
    for (const day of days.values()) yield* oneDay(ctx, day, damaged);
    damaged.tell();
  },
});

async function* oneDay(ctx: ReadCtx, all: readonly InFile[], damaged: Damaged): AsyncGenerator<Captured> {
  // Disclaimers are kept whole; the messages name the number of theirs.
  const day = all.filter((f) => kindOf(f) !== 'dscl');
  const toCome = new FilesToCome();
  for (const f of day) if (!isTar(f)) yield* damaged.skip(f, () => talk(ctx, f, toCome));
  for (const f of day) {
    if (!isTar(f)) continue;
    yield* damaged.skip(f, async function* () {
      for await (const e of filesIn(f)) {
        const ready = toCome.give(e, f);
        if (ready) yield* ready;
        else if (e.data instanceof Problem) damaged.note(f, e.data.message);
        else if (ctx.final) yield loneFile(ctx, f, e.name, e.data, e.modified);
        // The message that names it may stand in another part of the day, which is still on its way.
        else ctx.wait(f, 'The messages of this day haven\'t all come yet.', day);
      }
    });
  }
  yield* toCome.rest(ctx, 'The files of this day haven\'t come yet.', 'Bloomberg\'s delivery didn\'t hold this file.', day);
}

async function* filesIn(f: InFile): AsyncGenerator<Come & { readonly modified?: string }> {
  const large: Come[] = [];
  const open = async (tooLarge: (name: string, size: number) => void) => readTar(/\.tar$/i.test(f.name) ? await f.stream() : gunzip(await f.stream(), baseName(f.name)), LARGEST, tooLarge);
  const again = async (at: number): Promise<Uint8Array> => {
    let i = 0;
    for await (const e of await open(() => undefined)) if (i++ === at) return e.data;
    throw new Problem('format', `"${baseName(f.name)}" is damaged or not complete.`);
  };
  const tooLarge = (name: string, size: number) => {
    const data = new Problem('format', `"${baseName(name)}" in "${baseName(f.name)}" is larger than ${LARGEST / 1024 / 1024} MB, too large to be read. It is in the package, which is kept whole.`);
    large.push({ name, size, data, again: () => Promise.reject(data) });
  };
  try {
    let n = 0;
    for await (const e of await open(tooLarge)) {
      yield* large.splice(0);
      const at = n++;
      yield { name: e.name, size: e.data.length, data: e.data, modified: e.modified, again: () => again(at) };
    }
    yield* large.splice(0);
  } catch (err) {
    if (!(err instanceof Problem) || err.kind !== 'format') throw err;
    throw new Problem('format', `The files in "${baseName(f.name)}" can't all be read. ${err.message}`);
  }
}

/** A file that no message names. */
const loneFile = (ctx: ReadCtx, from: InFile, name: string, data: Uint8Array, modified?: string): Captured => ({
  sourceId: `${dayOf(from)} ${name}`,
  version: sha256(data).slice(0, 32),
  kind: 'file',
  account: ctx.account,
  sentAt: modified ?? from.modified,
  title: baseName(name).slice(0, 80),
  original: { name: baseName(name).slice(0, 80), type: typeOfName(name), data },
  extra: { withoutMessage: true, file: baseName(from.name) },
});

async function* talk(ctx: ReadCtx, f: InFile, toCome: FilesToCome): AsyncGenerator<Captured> {
  let room = '';
  const here = new Map<string, Person>();
  const number = numberer();
  let n = 0;
  const signs = { lost: 0 };
  try {
    for await (const e of xmlElements(cleanXml(await f.stream(), signs), PARTS)) {
      if (e.name === 'RoomID') {
        room = e.text.trim();
        here.clear();
      } else if (e.name === 'ParticipantEntered' || e.name === 'ParticipantLeft') {
        const p = personOf(e);
        if (p && e.name === 'ParticipantEntered') here.set(keyOf(p), p);
        else if (p) here.delete(keyOf(p));
      } else {
        n += 1;
        const names = filesOf(e);
        const item = child(e, 'Sender') || child(e, 'MsgID') ? mail(ctx, e) : chat(ctx, e, room, here, number);
        if (names.length) toCome.add(item, names, f);
        else yield item;
      }
    }
  } catch (err) {
    if (err instanceof Problem && err.kind === 'format') throw new Problem('format', `"${baseName(f.name)}" is damaged or not complete. Its first ${n} messages are read.`);
    throw err;
  }
  nothingLost(baseName(f.name), signs);
}

const keyOf = (p: Person): string => (p.address ?? p.name ?? '').toLowerCase();
const firstOf = (e: XmlElement, names: readonly string[]): string => names.map((n) => childText(e, n)).find(Boolean) ?? '';

/** Somebody at Bloomberg: the person's own firm address if there is one, else the one at Bloomberg. */
function personOf(e: XmlElement): Person | undefined {
  const u = child(e, 'User') ?? child(e, 'UserInfo') ?? e;
  const name = `${childText(u, 'FirstName')} ${childText(u, 'LastName')}`.trim();
  const address = firstOf(u, ['CorporateEmailAddress', 'CorporateEmailID', 'EmailAddress', 'BloombergEmailAddress', 'LoginName', 'AccountName', 'BloombergUUID', 'UUID']);
  return name || address ? { ...(name ? { name } : {}), ...(address ? { address } : {}) } : undefined;
}

function timeOf(ctx: ReadCtx, e: XmlElement): string | undefined {
  const utc = firstOf(e, ['DateTimeUTC', 'MsgTimeUTC']);
  // "2026-03-02-10.31.26.000000"
  const plain = firstOf(e, ['DateTime', 'MsgTime']).replace(/^(\d{4}-\d{2}-\d{2})-(\d{2})\.(\d{2})\.(\d{2})/, '$1 $2:$3:$4').replace(/(\.\d{3})\d+$/, '$1');
  return readTime(utc, 'UTC') ?? readTime(plain, ctx.timeZone);
}

/** The files that belong to an element: those inside a mail, or the one a chat shows by itself. */
const filesOf = (e: XmlElement): Array<{ readonly id: string; readonly name: string }> =>
  (e.name === 'Message' ? e.children.filter((c) => c.name === 'Attachment') : [e]).map((a) => ({ id: childText(a, 'FileID'), name: childText(a, 'FileName') || childText(a, 'FileID') })).filter((x) => x.name);

function chat(ctx: ReadCtx, e: XmlElement, room: string, here: Map<string, Person>, number: (r: unknown) => string): Captured {
  const sender = personOf(e);
  const own = sender && keyOf(sender);
  // Bloomberg's files leave out some arrivals. Who writes is there.
  if (sender) here.set(own!, sender);
  const others = here.size - (sender ? 1 : 0);
  const recipients: Person[] = [];
  for (const [k, p] of here) {
    if (recipients.length >= MOST_NAMED) break;
    if (k !== own) recipients.push(p);
  }
  const text = childText(e, 'Content');
  const time = timeOf(ctx, e);
  const id = firstOf(e, ['MessageID', 'MsgID']);
  return {
    sourceId: id ? `${room} ${id}` : `chat ${number({ room, time, who: sender?.address ?? sender?.name, text, file: childText(e, 'FileID') || childText(e, 'FileName') })}`,
    version: versionOf({ xml: xmlOriginal(e).data }),
    kind: 'message',
    account: ctx.account,
    sender,
    recipients,
    sentAt: time,
    ...(room ? { conversation: { id: room } } : {}),
    direction: directionOf('', sender ? [sender] : [], recipients, ctx.own),
    ...(e.name === 'Message' ? {} : { title: `File: ${childText(e, 'FileName') || childText(e, 'FileID')}` }),
    text,
    original: xmlOriginal(e),
    extra: { ...extraOf(e, 'Instant Bloomberg'), ...(others > MOST_NAMED ? { peopleInTheRoom: here.size } : {}) },
  };
}

function mail(ctx: ReadCtx, e: XmlElement): Captured {
  const from = child(e, 'Sender');
  const sender = from ? personOf(from) : undefined;
  const recipients = e.children.filter((c) => c.name === 'Recipient').flatMap((r) => personOf(r) ?? []);
  const id = firstOf(e, ['MsgID', 'MessageID']);
  const original = xmlOriginal(e);
  return {
    sourceId: id ? `msg ${id}` : `msg ${sha256(original.data).slice(0, 40)}`,
    version: versionOf({ xml: original.data }),
    kind: 'message',
    account: ctx.account,
    sender,
    recipients,
    sentAt: timeOf(ctx, e),
    direction: directionOf('', sender ? [sender] : [], recipients, ctx.own),
    title: firstOf(e, ['Subject', 'MsgSubject']) || undefined,
    text: firstOf(e, ['MsgBody', 'Content', 'Body']),
    original,
    extra: extraOf(e, 'Bloomberg Message'),
  };
}

const extraOf = (e: XmlElement, from: string): Captured['extra'] => {
  const disclaimer = childText(e, 'DisclaimerReference');
  return { from, ...(disclaimer ? { disclaimer: disclaimer.slice(0, 80) } : {}) };
};
