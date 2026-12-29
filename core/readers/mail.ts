/** E-mail as files: .eml and .mbox, and the journal copies mail servers send. */
import { domainToASCII } from 'node:url';
import { Problem, type Captured } from '../contract.js';
import { domainOf, isAbove, isShared } from '../domains.js';
import { emailItem, parseMail } from '../email.js';
import { sha256 } from '../ids.js';
import { OPEN_LABEL } from '../reports.js';
import { defineReader, type InFile, type ReadCtx } from './_reader.js';

const LARGEST = 150 * 1024 * 1024;

/** So much of a mail is looked at for the lines above its text. */
const HEAD = 512 * 1024;
/** False where those lines go on beyond that: a line further down is one that `mailHeaders` never sees. */
export const headIsWhole = (raw: Uint8Array): boolean => raw.length <= HEAD || Buffer.from(raw.subarray(0, HEAD)).toString('latin1').search(/\r?\n\r?\n/) >= 0;

/**
 * The header lines of a mail, names in small letters; a repeated one gives several values. A name is read as the parser
 * in core/email.ts reads it, which makes what is shown: blanks around it don't count, also where the colon stands in a
 * line that goes on, and a first line that begins with "From " or "POST " is no header line. Else a line could be shown
 * that nothing here has looked at.
 */
export function mailHeaders(raw: Uint8Array): Map<string, string[]> {
  const text = Buffer.from(raw.subarray(0, HEAD)).toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const out = new Map<string, string[]>();
  for (const [i, line] of (end < 0 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/).entries()) {
    const colon = line.indexOf(':');
    const name = line.slice(0, Math.max(0, colon)).trim().toLowerCase();
    if (name.length > 1000 || !/^[!-9;-~]+$/.test(name) || (i === 0 && /^(?:From|POST) /i.test(text))) continue;
    const there = out.get(name);
    if (there) there.push(line.slice(colon + 1).trim());
    else out.set(name, [line.slice(colon + 1).trim()]);
  }
  return out;
}

/** Lines that stand in a mail once. */
const ONCE = ['From', 'Sender', 'To', 'Cc', 'Subject', 'Date', 'Message-ID', 'MIME-Version', 'Content-Type', 'Content-Transfer-Encoding'];
/**
 * Which of them stand in it more than once. A signature speaks for the lowest one, and what a program shows is the
 * topmost: so a line that was put on top of a signed mail changes it, and the signature stays right.
 */
export function linesTwice(raw: Uint8Array): string[] {
  const lines = mailHeaders(raw);
  return ONCE.filter((n) => (lines.get(n.toLowerCase())?.length ?? 0) > 1);
}

// Every repeat has an end, so a long line without an address costs no more than its length. The last part of a domain is
// letters, or the form for mail of a name outside ASCII (xn--p1ai).
const ADDRESS = /[\p{L}\p{N}._%+'=-]{1,64}@[\p{L}\p{N}.-]{1,253}\.(?:[xX][nN]--[\p{L}\p{N}-]{1,59}|\p{L}{2,24})/gu;
/** The addresses in one line. A line can be as long as its sender likes; what is looked at has an end. */
export const addresses = (s: string): string[] => (s.slice(0, 100_000).match(ADDRESS) ?? []).map((a) => a.toLowerCase());

/**
 * An address with its domain in the form for mail (xn--). The parser shows a domain outside ASCII in its own letters, and
 * a line of a mail or of a report may hold either form. Both are the same address.
 */
const forMail = (address: string | undefined): string => {
  const a = (address ?? '').toLowerCase();
  const at = a.lastIndexOf('@') + 1;
  return a.slice(0, at) + (domainToASCII(a.slice(at)) || a.slice(at));
};

/** A name in quotes in front of the one address in angle brackets. Every program reads it as a name. */
const NAME_IN_QUOTES = /^"[^"\\]{0,300}"(?=[ \t]*<[^<>"]{1,400}>$)/;
/**
 * The one domain the "From" line of a mail names; undefined if it names none or several, or if another program could
 * find another sender in it. The rules for mail allow remarks in brackets inside an address, and quotes around its first
 * part. A reader that follows them finds an address where this one sees none. So every "@" of the line has to belong to
 * an address that was found here.
 */
export function fromDomain(raw: Uint8Array): string | undefined {
  const lines = mailHeaders(raw).get('from') ?? [];
  const domains = new Set(lines.flatMap(addresses).map(domainOf));
  const rest = lines.map((l) => l.replace(NAME_IN_QUOTES, ''));
  const all = rest.reduce((n, l) => n + l.split('@').length - 1, 0);
  return domains.size === 1 && all === rest.flatMap(addresses).length ? [...domains][0] : undefined;
}

/**
 * The domain of the sender that an item shows, where it isn't `from`, the one that `fromDomain` found. The parser in
 * core/email.ts reads the sender that is shown, and the checks of a mail are compared with `fromDomain`. Where the two
 * differ, nothing was checked for the sender shown. `address`: of that sender. The parser shows a domain outside ASCII
 * in its own letters.
 */
export function shownApart(address: string | undefined, from: string | undefined): string | undefined {
  if (!address) return undefined;
  const shown = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  return shown === from || (from !== undefined && domainToASCII(shown) === from) ? undefined : shown;
}

/** Does the mail say of itself that it is a journal report of Microsoft 365 or Exchange? Anybody can write that. */
export const saysReport = (headers: ReadonlyMap<string, unknown>): boolean => headers.has('x-ms-journal-report') || headers.has('x-ms-exchange-journal-report');

/**
 * The mail attached to a journal report, and the text of the report. `formed`: the text has the form that Exchange gives
 * it: "Sender: ..." comes first, and the Message-ID below is that of the attached mail, if it has one. A notice of a mail server that a
 * mail could not be delivered carries a mail of somebody else too, and is signed by the person's own domain. Whoever
 * sends it once more with the line of a report in it doesn't get past this.
 */
export async function openReport(raw: Uint8Array): Promise<{ readonly mail: Uint8Array; readonly text: string; readonly formed: boolean } | undefined> {
  const outer = await parseMail(raw, { apart: true });
  const mail = outer.attachments.find((a) => a.contentType === 'message/rfc822')?.content;
  if (!mail) return undefined;
  const text = (outer.text ?? '').trimStart();
  const end = text.search(/\n[ \t]*\r?\n/);
  const lines = end < 0 ? text : text.slice(0, end);
  const bare = (id: string) => id.replace(/[<>\s]/g, '').toLowerCase();
  // The number ends with its line, or with the first blank where more stands behind it.
  const ids = [...lines.matchAll(/(?:^|\s)Message-ID[ \t]*:[ \t]*(\S+)([^\r\n]*)/gi)].flatMap((m) => [bare(m[1]), bare(m[1] + m[2])]);
  const own = bare(mailHeaders(mail).get('message-id')?.[0] ?? '');
  return { mail, text, formed: /^Sender[ \t]*:/i.test(lines) && (!own || ids.includes(own)) };
}

const UNPROVEN = 'This e-mail says that it is a journal report, which is a copy that a mail service makes of another e-mail. Nothing proves that it comes from your mail service. So it is shown as it came, and the e-mail in it is an attachment. Anybody can write such an e-mail.';
/** What an item says of itself when it has the form of a report and was kept unopened. */
export const UNOPENED = 'not opened';
/** What an opened one says where nothing proves who made the report, and the person chose to open such reports. */
export const BY_CHOICE = `Opened because you switched on "${OPEN_LABEL}".`;
const CHOSEN = `Nothing proves who sent this e-mail. It came in a journal report, and nothing proves that your mail service made that report. You chose to open such reports ("${OPEN_LABEL}" on the page of the connection). Anybody who knows the address of the connection can send one.`;
/** What an opened one says where only the domain is known that signed it. */
const ONLY_SIGNED = (domain: string): string => `Signed by ${domain}. That proves the domain, but not which sender in it made this report.`;
/** What an opened one says where the sender shown isn't the one domain that its "From" names. Nobody checks the mail in a report again. */
const TWO_SENDERS = (shown: string): string => `The "From" of this e-mail can be read in two ways, and the sender shown here is at ${shown.slice(0, 100)}. The journal report doesn't say which sender your mail service checked.`;
/** It gets a number of its own, so that it is never a version of a real mail, and it never counts as sent by the person. */
const asItCame = ({ direction, ...item }: Captured, formed: boolean): Captured => ({
  ...item,
  ...(direction === 'in' ? { direction } : {}),
  sourceId: `${item.sourceId} unproven report ${sha256(item.version ?? '').slice(0, 16)}`,
  extra: { ...item.extra, senderDoubt: UNPROVEN, ...(formed ? { journalReport: UNOPENED } : {}) },
});

/**
 * Who the line of Google Workspace names as the recipient of this copy. Servers put their lines above the others, so
 * only the first one counts. Anybody who sends straight to the connection's address can write it too. A mail that
 * somebody else sent reaches only people of the person's own domains, so in such a mail nobody else is believed to have
 * got it. Where no domain of the person is known, only the copies of Google Workspace are believed.
 */
function namedByGoogle(h: ReadonlyMap<string, readonly string[]>, ctx: Pick<ReadCtx, 'account' | 'own' | 'googleCopies'>, first: Captured): { readonly sure: string[]; readonly unsure: string[] } {
  if (ctx.googleCopies === false) return { sure: [], unsure: [] };
  const seen = new Set((first.recipients ?? []).map((r) => forMail(r.address)));
  const named = [...new Set((h.get('x-gm-original-to') ?? []).slice(0, 1).flatMap(addresses))].filter((a) => !seen.has(forMail(a)));
  const houses = [ctx.account, ...ctx.own].flatMap((o) => domainOf(o) ?? []).filter((d) => !isShared(d));
  const all = houses.length ? first.direction !== 'in' : ctx.googleCopies === true;
  const believed = (a: string): boolean => all || houses.some((d) => isAbove(d, domainOf(a) ?? ''));
  return { sure: named.filter(believed), unsure: named.filter((a) => !believed(a)) };
}

/**
 * One mail as an item. Two kinds of journal copies are known: a report with the real mail attached (Microsoft 365 and
 * Exchange), and a copy whose envelope names the recipient (Google Workspace). People who got a blind copy are taken from
 * them; such a copy counts as an item of its own, because each of them shows only its own hidden recipient. That is so
 * too for a name that nothing proves, which is written down apart from the recipients. A report is opened only where
 * `openReports` names who sent it, or by the person's own choice (`openUnproven`): then the mail in it gets a number of
 * its own, so that it never becomes a version of another item, and says that nothing proves its sender. Else the report
 * stays the mail it is, with a warning.
 */
export async function mailItem(raw: Uint8Array, ctx: Pick<ReadCtx, 'account' | 'own' | 'openReports' | 'openUnproven' | 'googleCopies'>): Promise<Captured> {
  const h = mailHeaders(raw);
  if (!h.has('from') && !h.has('date') && !h.has('received') && !h.has('subject')) throw new Problem('format', 'This is not an e-mail.');
  const base = { account: ctx.account, own: ctx.own };
  let item: Captured;
  let hidden: string[] = [];
  let unsure: string[] = [];
  const report = saysReport(h) ? await openReport(raw) : undefined;
  const opened = report?.formed === true && (ctx.openReports !== undefined || ctx.openUnproven === true);
  if (opened) {
    const by = ctx.openReports;
    const named = report.text.split(/\r?\n/).flatMap((l) => (/^(?:Recipient|To|Cc|Bcc|On-Behalf-Of)\s{0,20}:/i.test(l.trimStart().slice(0, 50)) ? addresses(l.slice(l.indexOf(':') + 1)) : []));
    const first = await emailItem(report.mail, base);
    const seen = new Set([...(first.recipients ?? []), ...(first.sender ? [first.sender] : [])].map((r) => forMail(r.address)));
    hidden = [...new Map(named.map((a) => [forMail(a), a])).values()].filter((a) => !seen.has(forMail(a)));
    const shown = shownApart(first.sender?.address, fromDomain(report.mail));
    const doubt = [by === undefined ? CHOSEN : '', shown ? TWO_SENDERS(shown) : ''].filter(Boolean).join(' ');
    const extra: Record<string, string> = { ...(by === undefined ? { journalReport: BY_CHOICE } : { reportedBy: by, ...(by.includes('@') ? {} : { journalReport: ONLY_SIGNED(by) }) }), ...(doubt ? { senderDoubt: doubt } : {}) };
    item = { ...(await emailItem(report.mail, { ...base, alsoTo: hidden, extra })), original: { name: 'journal report.eml', type: 'message/rfc822', data: raw } };
    // Such a mail never stands on top of another one as its newer version.
    if (doubt) item = { ...item, sourceId: `${item.sourceId} ${by === undefined ? 'opened by choice' : 'in doubt'} ${sha256(item.version ?? '').slice(0, 16)}` };
  } else {
    const first = await emailItem(raw, base);
    ({ sure: hidden, unsure } = namedByGoogle(h, ctx, first));
    item = hidden.length ? await emailItem(raw, { ...base, alsoTo: hidden }) : first;
  }
  const names = (list: string[]): string => list.sort().join(', ').slice(0, 1000);
  if (hidden.length || unsure.length) item = { ...item, sourceId: `${item.sourceId} blind copy ${sha256([...hidden, ...unsure].sort().join(' ')).slice(0, 16)}`, extra: { ...item.extra, ...(hidden.length ? { blindCopyTo: names(hidden) } : {}), ...(unsure.length ? { blindCopyUnproven: names(unsure) } : {}) } };
  return report && !opened ? asItCame(item, report.formed) : item;
}

/** The mails of an mbox file, one at a time. */
export async function* mboxMails(source: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  /** The open line, in the pieces it came in. */
  let rest: Buffer[] = [];
  let held = 0;
  /** The open mail. The room is used again for the next one, and grows with what comes. */
  let mail = Buffer.allocUnsafe(64 * 1024);
  let size = 0;
  let blank = true; // a mail starts after an empty line
  let started = false;
  const finish = function* () {
    if (started && size) {
      yield Buffer.from(mail.subarray(0, size - (size > 1 && mail[size - 1] === 10 && mail[size - 2] === 10 ? 1 : 0)));
    }
    size = 0;
  };
  const line = function* (l: Buffer): Generator<Buffer> {
    if (blank && l[0] === 70 && l.subarray(0, 5).toString('latin1') === 'From ') {
      yield* finish();
      started = true;
      blank = false;
      return;
    }
    if (!started) {
      if (l.length > 1) throw new Problem('format', 'This is not an mbox file, or its beginning is missing.');
      return;
    }
    blank = l.length === 1 || (l.length === 2 && l[0] === 13);
    // ">From " was "From " before the mail was put into the file.
    const quoted = l[0] === 62 && /^>+From /.test(l.subarray(0, 40).toString('latin1'));
    const x = quoted ? l.subarray(1) : l;
    if (size + x.length > mail.length) {
      const more = Buffer.allocUnsafe(Math.max(size + x.length, mail.length * 2));
      mail.copy(more, 0, 0, size);
      mail = more;
    }
    mail.set(x, size);
    size += x.length;
    if (size > LARGEST) throw new Problem('format', 'The mbox file holds an e-mail of more than 150 MB.');
  };
  for await (const piece of source) {
    const b = Buffer.from(piece.buffer, piece.byteOffset, piece.length);
    let from = 0;
    for (let i = b.indexOf(10); i >= 0; i = b.indexOf(10, from)) {
      yield* line(rest.length ? Buffer.concat([...rest, b.subarray(from, i + 1)]) : b.subarray(from, i + 1));
      rest = [];
      held = 0;
      from = i + 1;
    }
    rest.push(Buffer.from(b.subarray(from)));
    held += b.length - from;
    if (held > LARGEST) throw new Problem('format', 'This is not an mbox file.');
  }
  if (held) yield* line(Buffer.concat(rest));
  yield* finish();
}

const isMbox = (f: InFile) => /\.mbox?$/i.test(f.name) || /(^|\/)mbox$/i.test(f.name);

export default defineReader({
  id: 'mail',
  name: 'E-mail (.eml, .mbox)',
  endings: ['.eml', '.mbox'],
  whole: (f) => !isMbox(f),
  look(file, start) {
    const s = Buffer.from(start).toString('latin1');
    if (isMbox(file)) return s.startsWith('From ') ? { sure: 95, what: 'A mailbox file' } : { sure: 0 };
    const h = mailHeaders(start);
    const known = ['from', 'to', 'date', 'subject', 'message-id', 'received', 'mime-version'].filter((n) => h.has(n)).length;
    if (/\.eml$/i.test(file.name)) return known >= 1 ? { sure: 95, what: 'An e-mail' } : { sure: 0 };
    return known >= 4 ? { sure: 70, what: 'An e-mail' } : { sure: 0 };
  },
  async *read(ctx, files) {
    for (const f of files) {
      if (!isMbox(f)) yield await mailItem(await f.bytes(LARGEST), ctx);
      else for await (const raw of mboxMails(await f.stream())) yield await mailItem(raw, ctx);
    }
  },
});
