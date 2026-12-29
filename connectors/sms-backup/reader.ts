/**
 * Backups of the Android app "SMS Backup & Restore": sms-*.xml with texts and picture messages, calls-*.xml with the list
 * of calls. The files are large, because the pictures stand in them as text. So they are read element by element.
 */
import { Problem, type Attachment, type Captured, type Person } from '../../core/contract.js';
import { nothingLost } from '../../core/encoding.js';
import { sha256 } from '../../core/ids.js';
import { short } from '../../core/readers/_records.js';
import { defineReader, type InFile, type ReadCtx, type ReadItem } from '../../core/readers/_reader.js';
import { rootName, xmlElements, type XmlElement } from '../../core/xml.js';
import { callTitle } from '../_shared/calls.js';
import { lacking } from '../_shared/export-package.js';
import { cleanXml, xmlOriginal } from '../_shared/xml-text.js';

/** Most letters of one value. A longer one is a film that is left out and named; all behind it is read. */
const LONGEST = 150 * 1024 * 1024;
/** Stands at the end of a value that was cut. It is no sign of Base64. */
const CUT = '!';
/** The app writes this in place of the person's own number. */
const OWN = 'insert-address-token';

/**
 * The app writes an emoji as two numbers, "&#55357;&#56832;". XML doesn't allow that, nor the signs below a space. Here
 * both halves become the sign they mean.
 */
const repair = (s: string): string =>
  s.includes('&#')
    ? s
        .replace(/&#(?:x([0-9a-f]{1,6})|(\d{1,7}));/gi, (whole, hex: string | undefined, dec: string | undefined) => {
          const n = hex ? Number.parseInt(hex, 16) : Number(dec);
          if (n >= 0xd800 && n <= 0xdfff) return String.fromCharCode(n);
          return n > 0x10ffff || n === 0xfffe || n === 0xffff || (n < 32 && n !== 9 && n !== 10 && n !== 13) ? ' ' : whole;
        })
        .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd')
    : s;

export async function* readable(source: AsyncIterable<Uint8Array>, signs: { lost: number }, longest = LONGEST): AsyncGenerator<string> {
  let rest = '';
  /** So many letters came since the last quotation mark. */
  let run = 0;
  const shortened = (s: string): string => {
    const first = s.indexOf('"');
    const over = run > longest;
    if (first < 0) {
      run += s.length;
      return over ? '' : run > longest ? s + CUT : s;
    }
    run = s.length - s.lastIndexOf('"');
    return over ? s.slice(first) : s;
  };
  for await (const t of cleanXml(source, signs)) {
    const all = rest + t;
    // Two numbers that belong together may stand in two pieces.
    let open = all.indexOf('&', Math.max(0, all.length - 24));
    if (open > 0) open -= /&#\w{4,6};$/.exec(all.slice(Math.max(0, open - 10), open))?.[0].length ?? 0;
    rest = open < 0 ? '' : all.slice(open);
    yield shortened(repair(open < 0 ? all : all.slice(0, open)));
  }
  yield shortened(repair(rest));
}

const value = (e: XmlElement, name: string): string => {
  const v = (e.attributes[name] ?? '').trim();
  return v === 'null' ? '' : v;
};
/** Milliseconds since 1970; very old picture messages have seconds. */
function time(text: string): string | undefined {
  const n = /^\d{9,14}$/.test(text) ? Number(text) : 0;
  return n ? new Date(n > 1e11 ? n : n * 1000).toISOString() : undefined;
}
/** The same number in the same way, whatever stands between its digits. */
const plain = (address: string): string => (/[@\p{L}]/u.test(address) ? address.trim().toLowerCase() : address.replace(/[^\d+]/g, ''));
/** The same phone number, with or without the code of the country. */
const sameNumber = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((n) => (/[@\p{L}]/u.test(n) ? '' : n.replace(/\D/g, '')));
  return Math.min(x.length, y.length) > 6 && (x === y || (Math.min(x.length, y.length) > 9 && (x.endsWith(y) || y.endsWith(x))));
};
/** Google Messages gives a group chat an address that is no person. The people stand beside it. */
const isRoom = (address: string): boolean => /@rcs\.google\.com$/i.test(address);
const nameOf = (e: XmlElement): string => {
  const n = value(e, 'contact_name');
  return n === '(Unknown)' ? '' : n;
};
const person = (address: string, name = ''): Person => ({ ...(name ? { name } : {}), ...(address ? { address } : {}) });

/** The files have no numbers. One is made from what never changes; the same thing twice in a file gets a counter. */
type Numbers = (...parts: readonly unknown[]) => string;
function numbers(): Numbers {
  const seen = new Map<string, number>();
  return (...parts) => {
    const id = sha256(JSON.stringify(parts)).slice(0, 32);
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    return n === 1 ? id : `${id} ${n}`;
  };
}

/** 1 received, 2 sent, 3 draft, 4 outbox, 5 failed, 6 queued. A draft was never sent. */
const DRAFT = '3';
const stateOf = (box: string): string => (box === '5' ? 'not sent' : box === '4' || box === '6' ? 'waiting to be sent' : '');

function sms(ctx: ReadCtx, e: XmlElement, me: Person, number: Numbers): Captured | undefined {
  const box = value(e, 'type');
  if (box === DRAFT) return undefined;
  const address = value(e, 'address');
  const text = e.attributes.body ?? '';
  const other = person(address, nameOf(e));
  const incoming = box === '1';
  const state = stateOf(box);
  return {
    account: ctx.account,
    sourceId: number('sms', value(e, 'date'), plain(address), incoming, text),
    version: state || 'message',
    kind: 'message',
    sender: incoming ? other : me,
    recipients: [incoming ? me : other],
    sentAt: time(value(e, 'date')),
    direction: incoming ? 'in' : 'out',
    conversation: { id: plain(address) || 'unknown', name: nameOf(e) || address || 'Unknown' },
    title: value(e, 'subject') || (value(e, 's_chat') === '1' ? 'RCS message' : 'Text message'),
    text,
    original: xmlOriginal(e),
    extra: { ...(state ? { state } : {}) },
  };
}

const ENDINGS: Readonly<Record<string, string>> = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'video/mp4': 'mp4', 'video/3gpp': '3gp', 'audio/amr': 'amr', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/3gpp': '3gp', 'audio/ogg': 'ogg', 'text/x-vcard': 'vcf', 'text/vcard': 'vcf', 'application/pdf': 'pdf' };

function mms(ctx: ReadCtx, e: XmlElement, me: Person, number: Numbers): ReadItem | undefined {
  const box = value(e, 'msg_box');
  // 134: a notice that a message has arrived at the other side.
  if (box === DRAFT || value(e, 'm_type') === '134') return undefined;
  const all = (name: string): XmlElement[] => e.children.find((c) => c.name === `${name}s`)?.children.filter((c) => c.name === name) ?? [];
  const words: string[] = [];
  const attachments: Attachment[] = [];
  const files: string[] = [];
  const missing: string[] = [];
  const parts = all('part');
  for (const [i, p] of parts.entries()) {
    const type = value(p, 'ct').toLowerCase();
    if (type === 'application/smil' || value(p, 'seq') === '-1') continue;
    const data = p.attributes.data ?? '';
    if (type === 'text/plain' && (!data || data === 'null')) {
      if (value(p, 'text')) words.push(p.attributes.text);
      continue;
    }
    const given = [value(p, 'cl'), value(p, 'name'), value(p, 'fn')].find((n) => n && !/^<.*>$/.test(n))?.split(/[/\\]/).pop();
    const name = given ? (/\.\w{1,5}$/.test(given) || !ENDINGS[type] ? given : `${given}.${ENDINGS[type]}`) : `file ${i + 1}${ENDINGS[type] ? `.${ENDINGS[type]}` : ''}`;
    files.push(name);
    if (!data || data === 'null' || data.endsWith(CUT)) missing.push(data.endsWith(CUT) ? `${name} (too large)` : name);
    else attachments.push({ name, ...(type ? { type } : {}), data: async () => Buffer.from(data, 'base64') });
  }
  const incoming = box === '1';
  const people = all('addr').map((a) => ({ address: value(a, 'address'), type: value(a, 'type') })).filter((a) => a.address && a.address !== OWN);
  const listed = value(e, 'address').split('~').map((a) => a.trim()).filter((a) => a && a !== OWN);
  // Without a list of its own the message names everybody, also the person themselves.
  const mine = (a: string): boolean => ctx.own.some((o) => sameNumber(o, a));
  const named = people.map((p) => p.address);
  const chat = [...new Map((listed.length ? listed : named.some((a) => !mine(a)) ? named.filter((a) => !mine(a)) : named).map((a) => [plain(a), a])).values()].sort();
  const name = nameOf(e);
  // With several people the names stand in another order than the numbers, so only a single one is put to its number.
  const known = (address: string): Person => person(address, chat.length === 1 && plain(chat[0]) === plain(address) ? name : '');
  const from = people.find((p) => p.type === '137')?.address ?? (chat.length === 1 && !(isRoom(chat[0]) && people.length) ? chat[0] : '');
  const sender = incoming ? (from ? known(from) : { name: 'Unknown' }) : me;
  const others = new Map([...people.filter((p) => p.type !== '137').map((p) => p.address), ...chat.filter((a) => !(isRoom(a) && people.length))].map((a) => [plain(a), a]));
  if (incoming) for (const [k, to] of [...others]) if (k === plain(from) || mine(to)) others.delete(k);
  const recipients = [...(incoming ? [me] : []), ...[...others.values()].map(known)];
  const text = words.join('\n');
  const sentAt = time(value(e, 'date'));
  const id = value(e, 'm_id') || value(e, 'tr_id');
  const state = stateOf(box);
  const title = value(e, 'sub');
  const item = {
    account: ctx.account,
    sourceId: id ? number('mms', incoming, id, value(e, 'date')) : number('mms', incoming, value(e, 'date'), chat.map(plain), text, files),
    version: state || 'message',
    kind: 'message' as const,
    sender,
    recipients,
    ...(sentAt ? { sentAt } : {}),
    direction: incoming ? ('in' as const) : ('out' as const),
    conversation: { id: chat.map(plain).join(' ') || 'unknown', name: name || chat.join(', ') || 'Unknown' },
    title: title || (chat.length > 1 ? 'Group message' : 'Picture message'),
    text,
    original: xmlOriginal(withoutData(e)),
    attachments,
    extra: {
      ...(state ? { state } : {}),
      ...(value(e, 'm_type') === '130' ? { note: 'The phone had not fetched this message yet' } : {}),
    },
  };
  // A backup without pictures must not become a newer version of a message that is there with them.
  return missing.length ? lacking(item, missing.join(', ')) : item;
}

/** The files stand beside the message as they are, and in the backup, so their letters aren't kept a third time. */
function withoutData(e: XmlElement): XmlElement {
  const { data } = e.attributes;
  const attributes = data && data !== 'null' ? { ...e.attributes, data: '(stored beside this message as a file)' } : e.attributes;
  return { ...e, attributes, children: e.children.map(withoutData) };
}

/** What the phone says of a call besides received and made. */
const CALLS: Readonly<Record<string, string>> = { '3': 'missed', '4': 'voicemail', '5': 'declined', '6': 'blocked', '7': 'answered on another device' };
const HIDDEN: Readonly<Record<string, string>> = { '2': 'Number withheld', '3': 'Unknown number', '4': 'Payphone' };
/** Very old backups write this in the place of the number. */
const OLD: Readonly<Record<string, string>> = { '-1': '3', '-2': '2', '-3': '4' };

function call(ctx: ReadCtx, e: XmlElement, me: Person, number: Numbers): Captured {
  const type = value(e, 'type');
  const raw = value(e, 'number');
  const hidden = HIDDEN[OLD[raw] ?? value(e, 'presentation')];
  const address = OLD[raw] ? '' : raw;
  const other: Person = address ? person(address, nameOf(e)) : { name: hidden ?? 'Unknown number' };
  const out = type === '2';
  const seconds = Math.max(0, Math.round(Number(value(e, 'duration')) || 0));
  const state = CALLS[type];
  return {
    account: ctx.account,
    sourceId: number('call', value(e, 'date'), plain(raw), type, seconds),
    version: 'call',
    kind: 'call',
    sender: out ? me : other,
    recipients: [out ? other : me],
    sentAt: time(value(e, 'date')),
    direction: out ? 'out' : 'in',
    conversation: { id: plain(address) || 'unknown', name: other.name ?? address },
    title: callTitle(out ? 'out' : 'in', seconds, state),
    original: xmlOriginal(e, 'call.xml'),
    extra: { seconds, ...(state ? { state } : {}), ...(value(e, 'post_dial_digits') ? { 'digits after the number': value(e, 'post_dial_digits') } : {}) },
  };
}

export default defineReader({
  id: 'sms-backup',
  name: 'SMS Backup & Restore (.xml)',
  endings: ['.xml', '.zip'],
  look(file, start) {
    if (!/\.xml$/i.test(file.name)) return { sure: 0 };
    const s = Buffer.from(start).toString('utf8');
    const root = rootName(s);
    if (root === 'smses') return { sure: 97, what: 'Texts of SMS Backup & Restore' };
    if (root === 'calls' && (/<call\s[^>]{0,2000}\bpresentation\s*=/.test(s) || /<calls\s+count\s*=\s*["']0/.test(s))) return { sure: 97, what: 'The list of calls of SMS Backup & Restore' };
    return { sure: 0 };
  },
  async *read(ctx, files) {
    for (const f of files) yield* backup(ctx, f);
  },
});

async function* backup(ctx: ReadCtx, f: InFile): AsyncGenerator<ReadItem> {
  const signs = { lost: 0 };
  const number = numbers();
  // The backup doesn't say which number the phone has.
  const mine = ctx.own.find((o) => !/[\p{L}@]/u.test(o) && o.replace(/\D/g, '').length > 6);
  const me: Person = mine ? { address: mine } : { name: ctx.own[0] ?? ctx.account };
  const start = Buffer.from(await f.random.read(0, Math.min(f.size, 65_536))).toString('utf8');
  if (!['smses', 'calls'].includes(rootName(start) ?? '')) throw new Problem('format', `"${short(f.name)}" is not a backup of SMS Backup & Restore.`);
  for await (const e of xmlElements(readable(await f.stream(), signs), ['sms', 'mms', 'call'])) {
    const item = (e.name === 'mms' ? mms : e.name === 'sms' ? sms : call)(ctx, e, me, number);
    if (item) yield item;
  }
  nothingLost(short(f.name), signs);
}
