/** Journal e-mail: every connection has an address of its own, and what arrives there goes to its reader. */
import { isKnown, keep, versionFor } from './archive.js';
import { getConnection, listConnections, type Connection, type Entry, type Services } from './connections.js';
import { logError, makeCtx } from './context.js';
import { Problem, type Captured } from './contract.js';
import { domainOf, isAbove, isMicrosofts, signsForMany } from './domains.js';
import { doorsOf, intakeOptions, reportsFrom, type FeedCtx } from './feeds.js';
import { sha256 } from './ids.js';
import { fileOf, FilesProblem, readFiles, type IntakeOptions } from './intake.js';
import type { Item, ItemRow } from './item.js';
import { addresses, BY_CHOICE, fromDomain, headIsWhole, linesTwice, mailHeaders, mailItem, saysReport, shownApart, UNOPENED } from './readers/mail.js';
import { askAlso, confirmedOf, ownDomains, reportsQuestion, type Confirmed, type ReportSource, type ReportsState } from './reports.js';
import { countArrivals, originOf, recordFailure } from './run.js';
import type { Row } from './store/types.js';
import type { Deps } from './store/types.js';

export const mailAddress = (deps: Pick<Deps, 'mailDomain'>, c: Pick<Connection, 'mailbox'>): string | undefined => (deps.mailDomain ? `${c.mailbox}@${deps.mailDomain}` : undefined);

const DAY = 24 * 3_600_000;
/** Mail for an address that no connection has waits here for 30 days. */
export const UNKNOWN_MAIL = 'mail-unknown/';
interface UnknownRow extends Row {
  readonly toldAt?: string;
  /** Since the owner was last told. */
  readonly count: number;
  readonly addresses: readonly string[];
}
const cleanAddress = (a: string): string => a.replace(/[^\x21-\x7e]/g, '').slice(0, 200);

/** What SES says about a mail it has put into the intake, and what the queue of left mail hands on. */
export interface MailEvent {
  readonly Records?: ReadonlyArray<{ readonly ses?: { readonly mail: { readonly messageId: string; readonly source?: string; readonly headers?: ReadonlyArray<{ readonly name?: string; readonly value?: string }> }; readonly receipt: { readonly recipients: readonly string[] } & Readonly<Partial<Record<`${(typeof CHECKS)[number]}Verdict`, { readonly status?: string }>>> }; readonly body?: string }>;
}

/** What the receiving mail service found out about a mail on its way in. 'unknown': it could not tell. */
export type Check = 'pass' | 'fail' | 'unknown';
export interface MailChecks {
  /** The server that sent it may send for the sender's domain. */
  readonly spf?: Check;
  /** It carries a signature of the domain in "From", and the signature is right. One of another domain alone is 'unknown' here. */
  readonly dkim?: Check;
  /** One of the two fits the domain in "From", as that domain asks. */
  readonly dmarc?: Check;
  readonly spam?: Check;
  readonly virus?: Check;
  /** The domain the sending server named as the sender on the way (the envelope). SPF speaks for this one, not for the "From" line. */
  readonly envelope?: string;
  /** The domains whose signatures the receiving service found right, whatever "From" names. */
  readonly signed?: readonly string[];
  /** Where the envelope names no sender, as that of a journal report may: the sending server's own name, if SPF passed for it. */
  readonly server?: string;
  /** The domain that the receiving service read in "From" and made its checks for, where it says so. */
  readonly from?: string;
}
const CHECKS = ['spf', 'dkim', 'dmarc', 'spam', 'virus'] as const;
const NAMES: Readonly<Record<(typeof CHECKS)[number], string>> = { spf: 'SPF', dkim: 'DKIM', dmarc: 'DMARC', spam: 'spam', virus: 'virus' };

/** The same domain, or one that lies inside the other: example.com and mail.example.com. */
const sameHouse = (a: string, b: string): boolean => isAbove(a, b) || isAbove(b, a);

/** The lines that Amazon's mail service writes on top of a mail, above everything that a sender wrote. */
const ON_TOP = ['return-path', 'received', 'x-ses-spam-verdict', 'x-ses-virus-verdict', 'received-spf'];
const DOMAIN = '[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){1,10}';
const RESULT = '(pass|fail|none|neutral|policy|softfail|temperror|permerror)';
/** Amazon's line about SPF. The sender's address and the name of its server stand in it, each without a blank or a ";". */
const SPF = new RegExp(`^${RESULT} \\([^()]{0,300}\\) client-ip=[0-9a-f.:]{2,45}; envelope-from=[^\\s;]{0,400}; helo=[^\\s;]{0,300};$`);
const SPF_FOR = new RegExp(`^pass \\(spfcheck: domain of (${DOMAIN}) designates [0-9a-f.:]{2,45} as permitted sender\\) `);
const DKIM = new RegExp(`^dkim=${RESULT}((?: header\\.[abdis]=[^\\s;]{1,300}){0,5})$`);
const DMARC = new RegExp(`^dmarc=${RESULT}(?: header\\.from=([^\\s;]{1,300}))?$`);

/** The value of one line of a head in small letters, a folded one as one line; undefined if it holds what no such line can. */
function oneLine(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > 4000) return undefined;
  const s = v.replace(/\r?\n(?=[ \t])/g, '').replace(/[ \t]+/g, ' ').trim().toLowerCase();
  return /[\0-\x1f\x7f]/.test(s) ? undefined : s;
}

/**
 * What Amazon's mail service wrote into the head of a mail about its signatures: the domains whose signature is right
 * (`signed`), the domain that SPF passed for (`spfFor`), and the domain it read in "From" (`from`). Its verdict on DKIM
 * says "pass" only for a signature of the domain in "From", so a report that names somebody outside there needs this.
 *
 * `headers`: the lines of the head as its event lists them, from the top. Amazon writes
 * "Received-SPF: pass (spfCheck: domain of example.com designates 203.0.113.0 as permitted sender) client-ip=...;
 * envelope-from=...; helo=...;" and "Authentication-Results: amazonses.com; spf=" with the same words, then
 * "dkim=pass header.i=@example.com;" for each signature and "dmarc=none header.from=example.com;".
 *
 * A sender can write such lines too, and Amazon copies words of the sender into its own. So only these count:
 * - The first line of each name, and only where nothing but Amazon's own lines stands above it, none of them twice.
 * - It begins with "amazonses.com; spf=" and then repeats Amazon's own "Received-SPF" to its end. In that part stand the
 *   sender's address and the name its server gave, in which anything can be written: with a blank or a ";" in one of
 *   them nothing is read. What follows is Amazon's alone.
 * - What follows is read whole or not at all: results of signatures, and behind them at most one of DMARC, each in the form
 *   above. A domain stands alone behind "header.i=@" or "header.d=". With a mailbox in front of the "@" it would be the
 *   signer's word.
 */
export function amazonSays(headers: unknown): { readonly signed?: readonly string[]; readonly spfFor?: string; readonly from?: string } {
  if (!Array.isArray(headers)) return {};
  const seen = new Set<string>();
  let spf: string | undefined;
  let results: string | undefined;
  for (const h of headers.slice(0, ON_TOP.length + 1) as ReadonlyArray<{ readonly name?: unknown; readonly value?: unknown } | null>) {
    const name = typeof h?.name === 'string' ? h.name.toLowerCase() : '';
    const value = oneLine(h?.value);
    if (value === undefined) break;
    if (name === 'authentication-results') {
      results = value;
      break;
    }
    if (!ON_TOP.includes(name) || seen.has(name)) break;
    seen.add(name);
    if (name === 'received-spf') spf = value;
  }
  const start = `amazonses.com; spf=${spf}`;
  if (spf === undefined || !SPF.test(spf) || results === undefined || !results.startsWith(start)) return {};
  const spfFor = SPF_FOR.exec(spf)?.[1];
  const said = spfFor ? { spfFor } : {};
  const rest = results.slice(start.length).split(';').map((e) => e.trim());
  if (rest.at(-1) === '') rest.pop();
  const from = DMARC.exec(rest.at(-1) ?? '');
  if (from) rest.pop();
  const signed = new Set<string>();
  for (const e of rest) {
    const m = DKIM.exec(e);
    if (!m) return said;
    const parts = new Map<string, string>();
    for (const part of m[2].split(' ').filter(Boolean)) {
      const name = part.charAt(7);
      if (parts.has(name)) return said;
      parts.set(name, part.slice(9));
    }
    const d = parts.get('d');
    const i = parts.get('i')?.replace(/^@/, '');
    if ((d !== undefined && domainOf(d) !== d) || (i !== undefined && (!parts.get('i')!.startsWith('@') || domainOf(i) !== i || (d !== undefined && !isAbove(d, i))))) return said;
    if (m[1] === 'pass' && (d ?? i) !== undefined) signed.add((d ?? i)!);
  }
  return { ...said, ...(signed.size ? { signed: [...signed] } : {}), ...(from?.[2] && domainOf(from[2]) === from[2] ? { from: from[2] } : {}) };
}

/** The first lines of a mail as they stand in it, a folded one as one. */
function topLines(raw: Uint8Array): Array<{ name: string; value: string }> {
  const text = Buffer.from(raw.subarray(0, 64 * 1024)).toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  return (end < 0 ? text : text.slice(0, end)).split(/\r?\n(?![ \t])/, ON_TOP.length + 1).map((l) => ({ name: l.slice(0, Math.max(0, l.indexOf(':'))), value: l.slice(l.indexOf(':') + 1) }));
}
/**
 * The event lists the lines of a head only up to a size. Amazon's own lines stand on top of the mail itself too: what the
 * event doesn't say about signatures, the sending server and "From" is read there. `id`: the number that Amazon gave the
 * mail when it arrived. Its line "Received" names it, and no sender knows it before. Without it the lines could be
 * anybody's, and nothing is read.
 */
function withMail(c: MailChecks, raw: Uint8Array, id: string): MailChecks {
  const top = topLines(raw);
  const own = ` with smtp id ${id.toLowerCase()} `;
  if (!top.some((l) => l.name.toLowerCase() === 'received' && `${oneLine(l.value)?.replace(/;/g, ' ; ')} `.includes(own))) return c;
  const said = amazonSays(top);
  const signed = c.signed ?? said.signed;
  const from = c.from ?? said.from;
  const server = c.server ?? (c.spf === 'pass' && !c.envelope ? said.spfFor : undefined);
  return { ...c, ...(signed ? { signed } : {}), ...(from ? { from } : {}), ...(server ? { server } : {}) };
}

function checksOf(receipt: unknown, mail?: { readonly source?: unknown; readonly headers?: unknown }): MailChecks | undefined {
  const out: Partial<Record<(typeof CHECKS)[number], Check>> = {};
  for (const k of CHECKS) {
    const status = (receipt as Record<string, { status?: unknown } | undefined> | undefined)?.[`${k}Verdict`]?.status;
    // DISABLED: the check was not asked for, so there is nothing to say.
    if (typeof status === 'string' && status !== 'DISABLED') out[k] = status === 'PASS' ? 'pass' : status === 'FAIL' ? 'fail' : 'unknown';
  }
  if (!Object.keys(out).length) return undefined;
  const envelope = domainOf(mail?.source);
  const said = amazonSays(mail?.headers);
  return { ...out, ...(envelope ? { envelope } : {}), ...(said.signed ? { signed: said.signed } : {}), ...(out.spf === 'pass' && !envelope && said.spfFor ? { server: said.spfFor } : {}), ...(said.from ? { from: said.from } : {}) };
}

/** The domain that SPF passed for: that of the envelope, or the sending server's own name where the envelope names nobody. */
const spfDomain = (c: MailChecks | undefined): string | undefined => (c?.spf === 'pass' ? (c.envelope ?? c.server) : undefined);

export { fromDomain };

/**
 * Why a mail may not be what it says, in a sentence; undefined if nothing speaks against it. Anybody who knows the
 * address of a connection can send to it, so a mail that nothing vouches for is stored like the others, but marked.
 *
 * `from`: the domain in the "From" line. A mail is vouched for when DMARC passed, or when it carries a valid signature
 * (DKIM), or when the sending server may send for a domain (SPF) that is the one in "From". SPF alone proves nothing:
 * it speaks for the domain of the envelope, and a forger sends from a domain of his own.
 *
 * `twice`: lines that stand in the mail more than once (`linesTwice`). No signature speaks against one that was added.
 * `long`: the lines above its text go on beyond what this program looks at, so one of them could hide there.
 */
export function doubtOf(c: MailChecks | undefined, from?: string, twice: readonly string[] = [], long = false): string | undefined {
  if (!c && !twice.length && !long) return undefined;
  const why: string[] = [];
  if (long) why.push('it has more lines above its text than this program looks at');
  if (twice.length) why.push(`it has more than one line ${twice.map((n) => `"${n}"`).join(' and ')}, so somebody may have changed it on the way`);
  const judged = c?.spf !== undefined || c?.dkim !== undefined || c?.dmarc !== undefined;
  // Which of two senders the checks spoke for, nobody knows.
  if (c && judged && !from) why.push('it doesn\'t name exactly one domain as its sender in "From"');
  // Nor where the receiving service read another sender in that line than this program does.
  else if (c?.from !== undefined && judged && from && !sameHouse(c.from, from)) why.push(`the checks were made for ${c.from}, and it names ${from} as its sender in "From"`);
  // Where it doesn't say which sender it read: its verdict on a signature is "pass" only for the domain in "From", so the domains that signed name that sender.
  else if (c?.from === undefined && c?.dkim === 'pass' && from && c.signed !== undefined && !c.signed.some((d) => sameHouse(d, from))) why.push(`the valid signature (DKIM) is of ${c.signed.slice(0, 3).join(' and ')}, and it names ${from} as its sender in "From"`);
  if (c?.dmarc === 'fail') why.push('the domain it names as its sender says that it did not send it (DMARC failed)');
  else if (c && judged && c.dmarc !== 'pass' && c.dkim !== 'pass') {
    if (c.spf !== 'pass') why.push('nothing proves who sent it (neither SPF nor DKIM passed)');
    else if (!from || !c.envelope || !sameHouse(c.envelope, from)) why.push(`nothing proves that it comes from the sender it names: it has no valid signature (DKIM), and the server that sent it may send for ${c.envelope ?? 'another domain'}, not for ${from ?? 'the domain in "From"'}`);
  }
  if (c?.virus === 'fail') why.push('a virus was found in it');
  if (c?.spam === 'fail') why.push('it looks like unwanted advertising');
  return why.length ? `This e-mail may not come from your mail service: ${why.join(', and ')}. Anybody who knows the address of the connection can send to it.` : undefined;
}

/** "Name <address>" or an address alone. There is one "@" in all of it, so nobody can read another address in it. */
const ONE_SENDER = /^(?:(?:"[^"\\@<>]{0,200}"|[^"\\@<>]{0,200})[ \t]*<([^\s<>@"(),:;\\]{1,200}@[^\s<>@"(),:;\\]{1,253})>|([^\s<>@"(),:;\\]{1,200}@[^\s<>@"(),:;\\]{1,253}))$/;

/** The values of one part of a signature: "d" is the domain that signed, "h" the lines that it covers. */
const partOf = (signature: string, name: 'd' | 'h' | 'l'): string[] => [...signature.matchAll(new RegExp(`(?:^|;)\\s*${name}\\s*=([^;]*)`, 'gi'))].map((m) => m[1].replace(/\s/g, '').toLowerCase());

interface Named {
  readonly address: string;
  readonly domain: string;
}
/** The head of a mail, as far as it matters for who sent it. */
interface Head {
  /** The one address in this line. */
  named(line: 'sender' | 'from'): Named | undefined;
  /** Every signature covers these lines. */
  covers(...lines: string[]): boolean;
  /** Every signature is of such a domain. Which of several was the valid one, nobody knows. */
  signedBy(right: (d: string) => boolean): boolean;
  /** The service that wrote a journal report, by Exchange's own address: in "Sender", or in "From" if there is no such line. */
  readonly writer?: Named & { readonly line: 'sender' | 'from' };
}
/** The address that every Exchange has for what it writes itself, before the "@" of the organization's domain. */
const EXCHANGE = /^microsoftexchange[0-9a-f]{32}@/;

/** Undefined where this program and the receiving service could read the head in two ways, or a signature speaks for a part of the mail only. */
function headOf(raw: Uint8Array): Head | undefined {
  const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.length);
  const text = bytes.toString('latin1', 0, 512 * 1024);
  // Where a store has rewritten all line ends of a file, none of them is the sender's doing.
  const start = bytes.includes('\r\n') ? text : text.replace(/\n/g, '\r\n');
  const end = start.indexOf('\r\n\r\n');
  if (end < 0) return undefined;
  const head = start.slice(0, end);
  // A line end that isn't one for everybody, an empty line that is only blanks, or a line that is no header line.
  if (/\r(?!\n)|(?<!\r)\n|\0|\n[ \t]+\r/.test(`${head}\r\n`)) return undefined;
  if (!head.replace(/\r\n[ \t]+/g, ' ').split('\r\n').every((l) => /^[!-9;-~]{1,200}:/.test(l))) return undefined;
  if (linesTwice(raw).length) return undefined;
  const h = mailHeaders(raw);
  const signatures = (h.get('dkim-signature') ?? []).map((s) => ({ d: partOf(s, 'd'), h: partOf(s, 'h'), l: partOf(s, 'l') }));
  // With "l=" a signature speaks for the beginning of a mail only, and anybody can add to the rest.
  if (signatures.some((s) => s.l.length)) return undefined;
  const named = (line: 'sender' | 'from'): Named | undefined => {
    const v = h.get(line) ?? [];
    const m = v.length === 1 && v[0].length <= 1000 ? ONE_SENDER.exec(v[0]) : null;
    const address = (m?.[1] ?? m?.[2])?.toLowerCase();
    const domain = domainOf(address);
    return address && domain ? { address, domain } : undefined;
  };
  const line = h.has('sender') ? 'sender' : 'from';
  const writer = named(line);
  return {
    named,
    covers: (...lines) => signatures.length > 0 && signatures.every((s) => s.h.length === 1 && lines.every((l) => s.h[0].split(':').includes(l))),
    signedBy: (right) => signatures.length > 0 && signatures.every((s) => s.d.length === 1 && domainOf(s.d[0]) !== undefined && right(s.d[0])),
    ...(writer && EXCHANGE.test(writer.address) ? { writer: { ...writer, line } } : {}),
  };
}

/**
 * Is a signature of the mail right? The receiving service says "pass" only for one of the domain in "From". For any other
 * domain it names those whose signature is right, and then every signature of the mail has to be of one of them.
 */
const rightlySigned = (c: MailChecks, head: Head): boolean => c.dkim === 'pass' || (c.dkim !== 'fail' && head.signedBy((d) => c.signed?.includes(d) === true));

/**
 * The addresses that a mail is proven to come from, in small letters. Stricter than `doubtOf`, because a journal report
 * from the right sender is believed in all it says. So everything in which this program and the receiving service could
 * read the head of the mail in two ways proves nothing, and neither does a signature of another domain.
 *
 * Whoever got a signed mail can send it on with more lines on top, and the signature stays right. So one that doesn't
 * come from a server of the domain itself needs a signature that covers "Content-Type", or it could show other parts
 * than those that were signed.
 *
 * "Sender" comes first: a report may name the author of the mail in "From", and the service that wrote it in "Sender".
 * DMARC speaks for "From" only, so there it takes a signature of exactly the domain in "Sender", which covers that line.
 */
export function provenSenders(raw: Uint8Array, c: MailChecks | undefined): string[] {
  const head = c && headOf(raw);
  if (!head) return [];
  const signedBy = (right: (d: string) => boolean): boolean => rightlySigned(c, head) && head.signedBy(right);
  const out: string[] = [];
  const sender = head.named('sender');
  if (sender && head.covers('sender', 'content-type') && signedBy((d) => d === sender.domain)) out.push(sender.address);
  const from = head.named('from');
  const direct = from !== undefined && c.spf === 'pass' && c.envelope !== undefined && isAbove(c.envelope, from.domain);
  if (from && c.dmarc !== 'fail' && (direct || (head.covers('content-type') && (c.dmarc === 'pass' || signedBy((d) => isAbove(d, from.domain)))))) out.push(from.address);
  return [...new Set(out)];
}

/** The domain that signed a report, and the one in Exchange's own address in it, which nothing proves. */
interface Signer {
  readonly signed: string;
  readonly writer: string;
}
/**
 * Microsoft 365 may sign a report without the line "Sender", and names the author of the mail in "From". Then only the
 * domain is known that signed all of it. Undefined where the writer himself is proven, which says more.
 */
export function signerOf(raw: Uint8Array, c: MailChecks | undefined): Signer | undefined {
  const head = c ? headOf(raw) : undefined;
  const writer = head?.writer;
  if (!c || !head || !rightlySigned(c, head) || !writer || (writer.line === 'from' && c.dmarc === 'fail') || !head.covers('from', 'content-type')) return undefined;
  let signed = '';
  if (!head.signedBy((d) => d === (signed ||= d)) || domainOf(signed) !== signed || signed.length > 253 || signsForMany(signed)) return undefined;
  return provenSenders(raw, c).includes(writer.address) ? undefined : { signed, writer: writer.domain };
}
/** The domains that count as one house with the one that signed: Exchange's address in the report has to be in one of them. */
const houseOf = (signed: string, o: Pick<IntakeOptions, 'account' | 'own'>, confirmed: Confirmed): string[] => [...new Set([signed, ...confirmed.signed, ...ownDomains([o.account, ...o.own])])];

/**
 * Did a mail server of Microsoft 365 send it, or one that may send for a domain of the person's own addresses? `domain`:
 * the one that SPF passed for. More than that the receiving service can't say about a report without a signature, and
 * every customer of Microsoft 365 sends through the same servers. So it opens a report only by the person's own choice.
 */
const sentRight = (domain: string | undefined, o: Pick<IntakeOptions, 'account' | 'own'>): boolean => domain !== undefined && (isMicrosofts(domain) || ownDomains([o.account, ...o.own]).includes(domain));

/**
 * That choice is for reports that nothing proves. One that somebody is proven to have sent, or that a domain signed, is
 * that sender's: it stays closed until the person confirms the sender, whatever was chosen. Only a sender at a domain of
 * the person's own addresses is nobody else, unless the person said no to it. `proven` and `signed`: who is proven to
 * have sent the report, and the domain that signed it.
 */
function nobodyElse(proven: readonly string[], signed: string | undefined, o: Pick<IntakeOptions, 'account' | 'own'>, refused: ReportsState['reportsRefused']): boolean {
  const own = ownDomains([o.account, ...o.own]);
  const mine = (domain: string | undefined): boolean => domain !== undefined && own.includes(domain);
  return proven.every((a) => mine(domainOf(a)) && !refused?.from.includes(a)) && (signed === undefined || (mine(signed) && !refused?.signed?.includes(signed)));
}

/**
 * Asks the person about a report that wasn't opened, on the page of the connection. The owner gets one e-mail about it,
 * for reports that come meanwhile stay unopened. Many can come at the same moment: only the one whose change of the row
 * went through sends it.
 */
async function askAboutReports(deps: Deps, id: string, source: ReportSource): Promise<void> {
  for (;;) {
    const c = await getConnection(deps, id);
    const reportsAsked = c && askAlso(c, source, deps.now());
    if (!reportsAsked) return;
    const turn = c.reportsTurn;
    if (!(await deps.table.change('CONNECTIONS', id, { set: { reportsAsked, reportsTurn: (turn ?? 0) + 1 }, when: { reportsTurn: turn }, mustExist: true }))) continue;
    if (c.reportsAsked) return;
    try {
      await deps.notifier.tell({ subject: `Archive Suite: a question about ${c.name}`, text: `${reportsQuestion(reportsAsked)}\n\n${await deps.address()}/connections/${id}` });
    } catch (err) {
      deps.log({ event: 'notice-error', ...logError(err) }); // the question stands on the page all the same
    }
    return;
  }
}

/** Under this a report is noted that only SPF speaks for. All servers of Microsoft 365 stand under one name: they have ever new ones. */
const bySpf = (domain: string): string => (isMicrosofts(domain) ? MICROSOFTS : `UNPROVEN#${domain}`);
const MICROSOFTS = 'UNPROVEN#microsoft';
/**
 * Notes a report that was kept unopened, so that it is found when the person confirms who sent it. One row for each
 * address that is proven, one for the domain that signed it, and one for the domain that SPF passed for: such a report
 * can be opened by the person's own choice.
 */
const noteReport = (deps: Deps, connection: string, proven: readonly string[], signer: Signer | undefined, spfFor: string | undefined, item: string): Promise<unknown> =>
  Promise.all([...proven.map((a) => `REPORT#${domainOf(a)}#${a}`), ...(signer ? [`SIGNED#${signer.signed}#${signer.writer}`] : []), ...(spfFor ? [bySpf(spfFor)] : [])].map((begins) => deps.table.put({ pk: `CONN#${connection}`, sk: `${begins}#${item}` })));

/**
 * The noted reports of confirmed senders, opened. They are read out of the archive, and only what stands there counts:
 * the table alone could name any item. The opened mail is an item of its own, and the report stays beside it.
 */
export async function* storedReports(deps: Deps, c: Pick<Connection, 'id' | 'service' | 'reportsRefused'>, o: IntakeOptions, confirmed: Confirmed): AsyncGenerator<{ readonly item?: Captured; done(): Promise<void> }> {
  const pk = `CONN#${c.id}`;
  /** The version of each mail that this pass has opened. The run stores them side by side, so the archive may not know them yet. */
  const opened = new Map<string, string>();
  const all = [...confirmed.from.map((e) => `REPORT#${domainOf(e)}#${e.includes('@') ? `${e}#` : ''}`), ...confirmed.signed.flatMap((d) => houseOf(d, o, confirmed).map((w) => `SIGNED#${d}#${w}#`)), ...(confirmed.open ? [...new Set([MICROSOFTS, ...ownDomains([o.account, ...o.own]).map(bySpf)])].map((b) => `${b}#`) : [])];
  for (const begins of all) {
    let after: string | undefined;
    do {
      const page = await deps.table.query(pk, { begins, after, limit: 100 });
      for (const r of page.rows) {
        const item = await storedReport(deps, c, o, confirmed, r.sk.slice(r.sk.lastIndexOf('#') + 1), opened);
        yield { ...(item ? { item } : {}), done: () => deps.table.remove(pk, r.sk) };
      }
      after = page.next;
    } while (after);
  }
}

async function storedReport(deps: Deps, c: Pick<Connection, 'id' | 'service' | 'reportsRefused'>, o: IntakeOptions, confirmed: Confirmed, id: string, opened: Map<string, string>): Promise<Captured | undefined> {
  const folder = (await deps.table.get<ItemRow>(`ITEM#${id}`, 'META'))?.folder;
  const json = folder?.startsWith(`items/${c.service}/`) ? await deps.archive.read(`${folder}item.json`) : undefined;
  if (!json) return undefined;
  const kept = JSON.parse(Buffer.from(json).toString('utf8')) as Item;
  const file = kept.files.find((f) => f.role === 'original');
  if (!file || kept.id !== id) return undefined;
  const raw = await deps.archive.read(folder + file.path);
  if (!raw || sha256(raw) !== file.sha256) return undefined;
  const { provenFrom, signedBy, serverMaySendFor } = kept.extra ?? {};
  const writer = typeof signedBy === 'string' ? headOf(raw)?.writer?.domain : undefined;
  const by = confirmedOf({ from: String(provenFrom ?? '').split(' ').filter(Boolean), ...(writer && houseOf(String(signedBy), o, confirmed).includes(writer) ? { signed: String(signedBy) } : {}) }, confirmed);
  const byChoice = !by && confirmed.open && typeof serverMaySendFor === 'string' && sentRight(serverMaySendFor, o) && nobodyElse(String(provenFrom ?? '').split(' ').filter(Boolean), typeof signedBy === 'string' ? signedBy : undefined, o, c.reportsRefused);
  if (!by && !byChoice) return undefined;
  try {
    const item = await mailItem(raw, { account: o.account, own: o.own, openReports: by, openUnproven: byChoice, googleCopies: false });
    if (!isOpened(item)) return undefined;
    const said = String(kept.extra?.senderChecks ?? '');
    const version = versionFor(item);
    const source = `${item.account}\u0000${item.sourceId}`;
    const before = opened.get(source);
    const other = item.extra?.senderDoubt === undefined && (before !== undefined ? before !== version : await saysElse(deps, c.service, item));
    if (!other) opened.set(source, version);
    const doubts = [doubtOf({ virus: said.includes('virus fail') ? 'fail' : 'unknown', spam: said.includes('spam fail') ? 'fail' : 'unknown' }), other ? OTHER_INSIDE : undefined, item.extra?.senderDoubt].filter(Boolean).join(' ');
    // The report stays an item of its own, with the same words. Whoever deletes the mail for good has to find it.
    return { ...item, ...(other ? { sourceId: `${item.sourceId} in doubt ${sha256(version).slice(0, 16)}` } : {}), extra: { ...item.extra, reportKeptIn: folder!, ...(said ? { senderChecks: said } : {}), ...(doubts ? { senderDoubt: doubts } : {}) } };
  } catch (err) {
    if (err instanceof Problem) return undefined; // it can't be read, today or later
    throw err;
  }
}

/** Is a mail with this number in the archive that says something else? */
const saysElse = async (deps: Deps, connector: string, item: Pick<Captured, 'account' | 'sourceId' | 'version' | 'kind' | 'original'>, sourceId = item.sourceId): Promise<boolean> =>
  (await isKnown(deps, connector, { account: item.account, sourceId })) && !(await isKnown(deps, connector, { account: item.account, sourceId, version: versionFor(item) }));
/**
 * What a mail out of a report says where another one is here under the same number (`extra.senderDoubt`). A report proves
 * that the mail service had the mail, not who wrote it: a stranger can write to the person in the person's own name.
 */
const OTHER_INSIDE = 'Another e-mail with the same number (Message-ID) and sender is in the archive, and this one says something else. A journal report proves that your mail service had this e-mail, not who wrote it. So one of the two may not come from the sender it shows.';

/** A report that was opened: the item is the mail in it. */
const isOpened = (item: Pick<Captured, 'extra'>): boolean => item.extra?.reportedBy !== undefined || item.extra?.journalReport === BY_CHOICE;

/** Lines of a mail that a program shows, and that a signature may leave out. */
const SHOWN = ['To', 'Cc', 'Bcc', 'Subject', 'Date', 'Content-Type'];
/** With "l=" a signature speaks for the beginning of the text only, and anybody can add to the rest. */
const TEXT_END = 'the end of its text';
/**
 * Which of them stand in the mail without a signature that speaks for them, and `TEXT_END` where one leaves out the end
 * of the text; none if it carries no signature. Whoever got such a mail can change these lines, or add one that wasn't
 * there, and send it on with its signature still right.
 */
export function linesNotSigned(raw: Uint8Array): string[] {
  const lines = mailHeaders(raw);
  const signatures = lines.get('dkim-signature') ?? [];
  const covered = signatures.map((x) => partOf(x, 'h').flatMap((h) => h.split(':')));
  return covered.length ? [...SHOWN.filter((n) => lines.has(n.toLowerCase()) && !covered.every((h) => h.includes(n.toLowerCase()))), ...(signatures.some((x) => partOf(x, 'l').length) ? [TEXT_END] : [])] : [];
}
const listed = (names: readonly string[]): string => {
  const lines = names.filter((n) => n !== TEXT_END);
  const said = lines.length > 1 ? `the lines ${lines.slice(0, -1).join(', ')} and ${lines.at(-1)}` : lines.length ? `the line ${lines[0]}` : '';
  return [said, ...(lines.length < names.length ? [TEXT_END] : [])].filter(Boolean).join(', and ');
};
/** What such an item says of itself (`extra.unsignedLines`). */
const NOT_SIGNED = (names: readonly string[]): string => `The signature (DKIM) of this e-mail doesn't cover ${listed(names)}. Somebody who got the e-mail could have changed ${names.length > 1 ? 'them' : 'it'} and sent it on to the archive.`;
const CHANGED = (names: readonly string[]): string => `Another e-mail with the same number (Message-ID) and sender is in the archive, and this one says something else. Its signature (DKIM) doesn't cover ${listed(names)}, so one of the two may have been changed on the way.`;

/** What an item says where the sender shown isn't the one that the checks were compared with. */
const OTHER_SENDER = (shown: string, from: string | undefined): string => `The "From" of this e-mail can be read in two ways. The sender shown here is at ${shown.slice(0, 100)}, and the checks were compared with ${from ?? 'no single sender'}. So nothing proves the sender shown.`;

/** What an item says of a hidden recipient that the line of Google Workspace names (`extra.blindCopyNamedBy`). */
const GOOGLE_LINE = 'The line "X-Gm-Original-To", which Google Workspace writes on top of a copy. No signature covers it. Somebody who got the e-mail could have added it and sent it on to the archive.';
/** Microsoft 365 sends every copy inside a journal report. At its connection a mail that is none says so (`extra.cameWithoutReport`). */
const onlyReports = (service: string): boolean => service === 'microsoft365-mail-journal';
const NO_REPORT = 'Microsoft 365 sends every copy inside a journal report. This e-mail came to the address of the connection without one, so it is no copy from the journal of your mail service. Anybody who knows the address can send to it.';

/** Google Workspace names a hidden recipient in a line of its own. At a connection for another service only a sender can have written it. */
const googleCopies = (service: string, doubt: string | undefined): boolean | undefined => (service === 'gmail-journal' ? (doubt ? undefined : true) : service === 'journal-mail' ? undefined : false);

/**
 * The mails an event names. A record of the queue holds what was written down about a start that failed: the event of
 * that start is its `requestPayload`. `unread` counts records that hold neither.
 */
export function mailsOf(e: MailEvent, depth = 0): { mails: Array<{ id: string; recipients: readonly string[]; checks?: MailChecks }>; unread: number } {
  const mails: Array<{ id: string; recipients: readonly string[]; checks?: MailChecks }> = [];
  let unread = 0;
  for (const r of Array.isArray(e?.Records) ? e.Records : []) {
    if (r?.ses?.mail?.messageId) {
      const checks = checksOf(r.ses.receipt, r.ses.mail);
      mails.push({ id: String(r.ses.mail.messageId), recipients: (Array.isArray(r.ses.receipt?.recipients) ? r.ses.receipt.recipients : []).map(String), ...(checks ? { checks } : {}) });
      continue;
    }
    let first: MailEvent | undefined;
    try {
      first = depth === 0 && typeof r?.body === 'string' ? (JSON.parse(r.body) as { requestPayload?: MailEvent }).requestPayload : undefined;
    } catch {
      first = undefined;
    }
    const inner = first ? mailsOf(first, 1) : undefined;
    if (inner?.mails.length) mails.push(...inner.mails);
    else unread += 1;
  }
  return { mails, unread };
}

/**
 * One journal mail that lies in the intake under mail/<id>. It is stored for each connection it was sent to, and only
 * then taken out of the intake. Mail for an address that no connection has is put aside, and the owner is told.
 */
export async function takeJournalMail(deps: Deps, services: Services, id: string, recipients: readonly string[], checks?: MailChecks): Promise<'stored' | 'unknown' | 'gone'> {
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(id)) return 'gone';
  const key = `mail/${id}`;
  const raw = await deps.intake.read(key);
  if (!raw) return 'gone'; // done already by an earlier try
  const { connections } = await receiveMail(deps, services, raw, recipients, checks && withMail(checks, raw, id));
  if (!connections) await putAside(deps, id, raw, recipients);
  await deps.intake.remove(key);
  return connections ? 'stored' : 'unknown';
}

/** A typing mistake in the rule of the mail service, or a connection that was removed: the mail is kept and the owner hears of it, once a day at the most. */
async function putAside(deps: Deps, id: string, raw: Uint8Array, recipients: readonly string[]): Promise<void> {
  await deps.intake.put(`${UNKNOWN_MAIL}${id}.eml`, raw, { type: 'message/rfc822' });
  const now = deps.now();
  const row = await deps.table.get<UnknownRow>('MAIL', 'UNKNOWN');
  const addresses = [...new Set([...(row?.addresses ?? []), ...recipients.map(cleanAddress).filter(Boolean)])].slice(0, 10);
  const count = (row?.count ?? 0) + 1;
  deps.log({ event: 'mail-unknown', bytes: raw.length });
  if (row?.toldAt && now.getTime() - Date.parse(row.toldAt) < DAY) {
    await deps.table.put({ pk: 'MAIL', sk: 'UNKNOWN', toldAt: row.toldAt, count, addresses } satisfies UnknownRow);
    return;
  }
  try {
    await deps.notifier.tell({
      subject: 'Archive Suite: e-mail for an address that no connection has',
      text: `${count === 1 ? 'An e-mail was' : `${count} e-mails were`} sent to ${addresses.join(', ')}. No connection of the archive has ${addresses.length === 1 ? 'this address' : 'these addresses'}, so ${count === 1 ? 'it is' : 'they are'} not in the archive.\n\nThis happens after a typing mistake in the rule of the mail service, or when a connection was removed. Compare the address in the rule with the one the connection shows.\n\nNothing is lost yet: such mail is kept for 30 days in the intake bucket under ${UNKNOWN_MAIL}. To get it into the archive, download it there and use Upload.\n\n${await deps.address()}/connections`,
    });
  } catch (err) {
    // Not told: the next such mail tells of this one too.
    deps.log({ event: 'notice-error', ...logError(err) });
    await deps.table.put({ pk: 'MAIL', sk: 'UNKNOWN', ...(row?.toldAt ? { toldAt: row.toldAt } : {}), count, addresses } satisfies UnknownRow);
    return;
  }
  await deps.table.put({ pk: 'MAIL', sk: 'UNKNOWN', toldAt: now.toISOString(), count: 0, addresses: [] } satisfies UnknownRow);
}

/**
 * Whom the lines "Bcc" name: each address, and the name where a part of the line has none. An empty line and a group with
 * nobody in it name nobody: such a copy shows no hidden recipient, and is the mail itself.
 */
const hiddenIn = (lines: readonly string[]): string[] =>
  lines
    .flatMap((l) => l.slice(0, 100_000).split(/[,;]/))
    .flatMap((part) => {
      const found = addresses(part);
      const name = part.replace(/["<>\s]+/g, ' ').trim().toLowerCase();
      return found.length ? found : name && !name.endsWith(':') ? [name] : [];
    })
    .sort();

/**
 * Keeps one mail for each connection it was sent to. `recipients` come from the envelope, never from the mail itself.
 * `checks`: what the receiving service found out. They are written to every item of the mail (`extra.senderChecks`,
 * such as "SPF pass, DKIM fail"), and a mail that nothing vouches for carries the reason in `extra.senderDoubt`. Such a
 * mail gets a number of its own: it never stands on top of another one as its newer version.
 *
 * They speak for the mail that arrived. In a journal report the real mail is an attachment, which nobody has checked. So
 * a report is opened only when it is proven to come from a sender that the person has confirmed on the connection's page,
 * or when a domain signed it that the person has confirmed there as that of the own mail service.
 * The person hears of every other one, whatever kept it closed, and it is opened later from the archive's own copy.
 *
 * A mail service may send its reports without a signature. The person can choose to have those opened too, if a mail
 * server of Microsoft 365, or one that may send for a domain of the person's own addresses, sent them (SPF). That proves
 * little, for every customer of Microsoft 365 sends through the same servers. What keeps strangers out is the address of
 * the connection, which nobody can guess. So each mail opened this way says that nothing proves its sender.
 */
export async function receiveMail(deps: Deps, services: Services, raw: Uint8Array, recipients: readonly string[], checks?: MailChecks): Promise<{ stored: number; connections: number }> {
  const from = fromDomain(raw);
  const doubt = doubtOf(checks, from, linesTwice(raw), !headIsWhole(raw));
  const senderChecks = checks && CHECKS.filter((k) => checks[k]).map((k) => `${NAMES[k]} ${checks[k]}`).join(', ');
  const head = mailHeaders(raw);
  const saysIt = saysReport(head);
  // A copy with a line "Bcc" shows a hidden recipient, and the version of a mail doesn't count that line. Seldom a signature
  // covers it, so anybody who got the mail could add one. Such a copy is an item of its own, as one of Google Workspace is.
  const hidden = hiddenIn(head.get('bcc') ?? []);
  const withBcc = hidden.length ? ` with bcc ${sha256(hidden.join(' ')).slice(0, 16)}` : '';
  const proven = saysIt ? provenSenders(raw, checks) : [];
  const signer = saysIt ? signerOf(raw, checks) : undefined;
  const spfFor = saysIt ? spfDomain(checks) : undefined;
  const loose = checks ? linesNotSigned(raw) : [];
  const boxes = new Set(recipients.map((r) => r.toLowerCase().split('@')[0].split('+')[0]));
  const targets: Array<{ c: Connection; entry: Entry }> = [];
  for (const c of await listConnections(deps)) {
    const entry = services.get(c.service);
    if (boxes.has(c.mailbox) && entry?.connector && doorsOf(entry.about).includes('email')) targets.push({ c, entry });
  }
  let stored = 0;
  for (const { c, entry } of targets) {
    // Nothing is asked of anybody for a mail. So it is kept even while the connection's keys are held back.
    const { ctx, changed } = await makeCtx(deps, { ...entry, connector: entry.connector! }, c, deps.now().getTime() + 4 * 60_000, { orWithoutKeys: true });
    let mine = 0;
    try {
      const settings = await intakeOptions(entry.about, ctx as FeedCtx, true);
      const confirmed = reportsFrom(entry.about, ctx);
      // Settings that somebody changed outside the page confirm nothing.
      const mayBe = signer && confirmed && houseOf(signer.signed, settings, confirmed).includes(signer.writer);
      const right = sentRight(spfFor, settings);
      const sent = right && nobodyElse(proven, signer?.signed, settings, c.reportsRefused);
      // Where only the signature stands in the way, the page gives that as the reason.
      const source: ReportSource = { from: proven, ...(mayBe ? { signed: signer.signed } : {}), ...(sent ? { sent } : right && signer && nobodyElse(proven, undefined, settings, c.reportsRefused) ? { signedElse: true } : {}) };
      const openReports = changed || !confirmed ? undefined : confirmedOf(source, confirmed);
      const openUnproven = !changed && confirmed?.open === true && openReports === undefined && sent;
      const o = { ...settings, openReports, openUnproven, googleCopies: googleCopies(c.service, doubt) };
      // A paused connection still keeps what is sent to it: the mail would be lost otherwise.
      const own = (entry.about.readers ?? []).filter((r) => r !== 'mail');
      const knows = own.length ? o.allReaders.filter((r) => own.includes(r.id)) : [];
      const file = fileOf('message.eml', raw, deps.now().toISOString());
      const start = raw.subarray(0, 65_536);
      const special = (await Promise.all(knows.map(async (r) => ((await r.look(file, start)).sure >= 50 ? r.id : '')))).filter(Boolean);
      for await (const item of readFiles([file], { ...o, readers: special.length ? special : ['mail'] }, { waiting: new Map(), unread: [] })) {
        // Whose the opened mail is, the report says. What the checks found out about "From" doesn't matter there.
        const opened = isOpened(item);
        const origin = originOf(entry, c, 'mail');
        // The reader gave it a number of its own already.
        const apart = opened || item.extra?.senderDoubt !== undefined;
        // The reader of mail shows the sender as its parser reads the head. Another reader makes its items of what it knows itself.
        const shown = opened || special.length ? undefined : shownApart(item.sender?.address, from);
        /** The mail as it came, read by the reader of mail. */
        const plain = !apart && !special.length;
        const number = plain ? item.sourceId + withBcc : item.sourceId;
        // What a signature leaves out, anybody who got the mail could change. And a report doesn't prove who wrote the mail
        // in it. So one that says something else than the mail that is here under the same number is no edit of it.
        const may = item.extra?.senderDoubt === undefined && (opened || (!doubt && !shown && loose.length > 0));
        const other = may && (await saysElse(deps, origin.connector, item, number));
        const doubts = [opened ? doubtOf({ virus: checks?.virus, spam: checks?.spam }) : doubt, shown ? OTHER_SENDER(shown, from) : undefined, other ? (opened ? OTHER_INSIDE : CHANGED(loose)) : undefined, item.extra?.senderDoubt].filter(Boolean).join(' ');
        const unopened = confirmed !== undefined && item.extra?.journalReport === UNOPENED;
        const extra = { ...item.extra, ...(senderChecks ? { senderChecks } : {}), ...(doubts ? { senderDoubt: doubts } : {}), ...(!opened && loose.length ? { unsignedLines: NOT_SIGNED(loose) } : {}), ...(plain && item.extra?.blindCopyTo !== undefined ? { blindCopyNamedBy: GOOGLE_LINE } : {}), ...(plain && onlyReports(c.service) ? { cameWithoutReport: NO_REPORT } : {}), ...(unopened && proven.length ? { provenFrom: proven.join(' ') } : {}), ...(unopened && signer ? { signedBy: signer.signed } : {}), ...(unopened && spfFor ? { serverMaySendFor: spfFor } : {}) };
        // Nor do they say who the person is: whoever wrote them could have his own mail counted as sent by them.
        const { direction, ...rest } = item;
        // A mail that may not be what it says never stands on top of another one as its newer version.
        const sourceId = (doubts && !apart) || other ? `${number} in doubt ${sha256(versionFor(item)).slice(0, 16)}` : number;
        const kept = await keep(deps, origin, { ...rest, sourceId, ...(changed && direction !== 'in' ? {} : { direction }), ...(Object.keys(extra).length ? { extra } : {}) });
        if (kept.result === 'stored') mine += 1;
        if (!unopened) continue;
        await noteReport(deps, c.id, proven, signer, spfFor, kept.id);
        if (!changed) await askAboutReports(deps, c.id, source);
      }
      if (changed) await recordFailure(deps, entry, c, changed, { stored: mine });
      else await countArrivals(deps, entry, c, mine);
    } catch (err) {
      if (!(err instanceof FilesProblem)) {
        deps.log({ event: 'mail-error', connection: c.id, ...logError(err) });
        throw err;
      }
      await recordFailure(deps, entry, c, err, { stored: mine });
    }
    stored += mine;
  }
  if (stored) await deps.starter.start({ do: 'index' });
  deps.log({ event: 'mail', connections: targets.length, stored, bytes: raw.length, ...(doubt ? { doubt: 1 } : {}) });
  return { stored, connections: targets.length };
}
