/** Journal reports that are kept unopened: whose they may be, what the person is asked about them, and the answer. */
import { domainOf, isTenant, signsForMany } from './domains.js';

/** The fields in which the person answers: whose address is proven, which domain only signed, and whether reports are opened that nothing proves. */
export const REPORTS_FROM = 'reportsFrom';
export const REPORTS_SIGNED = 'reportsSigned';
export const REPORTS_OPEN = 'reportsOpen';
/** Their labels are named in the question. */
export const REPORTS_LABEL = 'Journal reports come from';
export const SIGNED_LABEL = 'Journal reports are signed by';
export const OPEN_LABEL = 'Open reports that nothing proves';

/** The entries of the field: whole addresses, or domains. */
export const entriesOf = (v: string | undefined): string[] => (v ?? '').split(/[\n,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);

/** The domains of the person's own addresses, without those where many people have one. */
export const ownDomains = (own: ReadonlyArray<string | undefined>): string[] => [...new Set(own.flatMap((a) => domainOf(a) ?? []).filter((d) => !signsForMany(d)))];

/** Has the person confirmed this sender? A domain speaks for its own addresses only, and never where anybody can get one. */
export function isConfirmed(address: string, entries: readonly string[]): boolean {
  const domain = domainOf(address);
  return entries.includes(address) || (domain !== undefined && !signsForMany(domain) && entries.includes(domain));
}

/**
 * Can this domain be confirmed as the one that signs the reports? Only one customer of Microsoft 365, or a domain of the
 * person's own addresses. No list of services that sign for many is ever complete, so nothing else counts.
 */
export const maySign = (domain: string, own: readonly string[]): boolean => !signsForMany(domain) && (isTenant(domain) || own.includes(domain));

/** What the person has confirmed: senders, domains whose signature is enough, and whether reports are opened that nothing proves. */
export interface Confirmed {
  readonly from: readonly string[];
  readonly signed: readonly string[];
  readonly open: boolean;
}
export function confirmedIn(field: (id: string) => string | undefined): Confirmed {
  const own = ownDomains([field('account'), ...entriesOf(field('own'))]);
  return { from: entriesOf(field(REPORTS_FROM)), signed: entriesOf(field(REPORTS_SIGNED)).filter((d) => maySign(d, own)), open: field(REPORTS_OPEN) === 'yes' };
}

/**
 * Who may have sent a report. `signed`: the domain that signed it, where that is all that is known of the service that
 * wrote it. `sent`: nothing proves it, but a mail server sent it that the person's choice to open such reports accepts.
 * `signedElse`: such a server sent it, but a domain signed it that isn't the person's own, or that the person said no
 * to. So that choice doesn't open it.
 */
export interface ReportSource {
  readonly from: readonly string[];
  readonly signed?: string;
  readonly sent?: boolean;
  readonly signedElse?: boolean;
}
/** Who of them is confirmed: an address, or else the domain. A domain below or above the confirmed one is somebody else. */
export const confirmedOf = (s: ReportSource, confirmed: Confirmed): string | undefined => s.from.find((a) => isConfirmed(a, confirmed.from)) ?? (s.signed !== undefined && confirmed.signed.includes(s.signed) ? s.signed : undefined);

/** What a connection remembers about it. */
export interface ReportsState {
  /**
   * Reports came, and the person hasn't said yet whose they are. `from`: who is proven to have sent them. `signed`: the
   * domains that signed others. `more`: more of either. `unproven`: some came that nothing proves. `sent`: some of those
   * came from a mail server that the choice to open such reports accepts. `signedElse`: some came from such a server
   * with the signature of a domain that the choice doesn't accept.
   */
  readonly reportsAsked?: { readonly at: string; readonly from: readonly string[]; readonly signed?: readonly string[]; readonly more?: boolean; readonly unproven?: boolean; readonly sent?: boolean; readonly signedElse?: boolean };
  /** Whom the person didn't confirm when asked, and when they last heard of reports that nothing proves. */
  readonly reportsRefused?: { readonly from: readonly string[]; readonly signed?: readonly string[]; readonly unprovenAt?: string };
  /** Goes up with each change of the two, so that reports that come at the same moment don't overwrite each other. */
  readonly reportsTurn?: number;
}
type Asked = NonNullable<ReportsState['reportsAsked']>;
type Refused = NonNullable<ReportsState['reportsRefused']>;

/** So many senders are named in a question. Whoever sends reports from ever new ones doesn't make it longer. */
const MOST_ASKED = 5;
const MOST_REFUSED = 200;
/** Reports that nothing proves are told of again after this time. */
const AGAIN = 30 * 24 * 3_600_000;

/** The question after one more report that wasn't opened; undefined if it brings nothing new. */
export function askAlso(s: ReportsState, { from: proven, signed, sent, signedElse }: ReportSource, now: Date): Asked | undefined {
  const asked: Asked = s.reportsAsked ?? { at: now.toISOString(), from: [] };
  if (signed !== undefined) {
    // One question about the service, and not one about each person whose mails it reports.
    if (asked.signed?.includes(signed) || s.reportsRefused?.signed?.includes(signed)) return undefined;
    if ((asked.signed?.length ?? 0) < MOST_ASKED) return { ...asked, signed: [...(asked.signed ?? []), signed] };
    return asked.more ? undefined : { ...asked, more: true };
  }
  if (!proven.length) {
    const more = { ...(sent ? { sent: true } : {}), ...(signedElse ? { signedElse: true } : {}) };
    if (asked.unproven) return (sent && !asked.sent) || (signedElse && !asked.signedElse) ? { ...asked, ...more } : undefined;
    const told = s.reportsRefused?.unprovenAt;
    return told && now.getTime() - Date.parse(told) < AGAIN ? undefined : { ...asked, unproven: true, ...more };
  }
  if (proven.some((a) => asked.from.includes(a) || s.reportsRefused?.from.includes(a))) return undefined;
  if (asked.from.length < MOST_ASKED) return { ...asked, from: [...asked.from, proven[0]] };
  return asked.more ? undefined : { ...asked, more: true };
}

/**
 * What stays of the question when the settings are saved. `turn`: which question the person had before them. `other`:
 * something else was changed in the same save, such as the name or an own address.
 *
 * A save is an answer when it changes one of the three fields of the reports, or when it changes nothing at all. Whoever
 * only enters an own domain first, as the question itself may advise, has said neither yes nor no. Whom the person then
 * didn't confirm is somebody else, and isn't asked about again. After a new entry that fits none of those asked about,
 * the question stays: it may be a typing mistake. Where more came than the question names, such an entry may be one of
 * them: the question ends, but nobody counts as refused. A yes ends an earlier no. So whoever takes the yes back later
 * hears of such reports again. Neither of the two is given where nothing changes.
 */
export function answered(s: ReportsState, before: Confirmed, after: Confirmed, turn: number | undefined, now: Date, other = false): { readonly asked?: Asked; readonly refused?: Refused } {
  const asked = s.reportsAsked;
  const open = (x?: { readonly from: readonly string[]; readonly signed?: readonly string[] }) => ({ from: (x?.from ?? []).filter((a) => !isConfirmed(a, after.from)), signed: (x?.signed ?? []).filter((d) => !after.signed.includes(d)) });
  const count = (x?: { readonly from: readonly string[]; readonly signed?: readonly string[] }) => (x?.from.length ?? 0) + (x?.signed?.length ?? 0);
  const refused = s.reportsRefused && { ...s.reportsRefused, ...open(s.reportsRefused) };
  if (!asked) return count(refused) < count(s.reportsRefused) ? { refused } : {};
  const left = open(asked);
  const stays = { asked: count(left) || asked.more || asked.unproven ? { ...asked, ...left } : undefined, refused };
  const added = after.from.some((e) => !before.from.includes(e)) || after.signed.some((e) => !before.signed.includes(e));
  const touched = added || after.open !== before.open || before.from.some((e) => !after.from.includes(e)) || before.signed.some((e) => !after.signed.includes(e));
  if (turn !== s.reportsTurn || (other && !touched)) return stays;
  if (added && count(left) === count(asked)) {
    if (!asked.more) return stays;
    return { asked: asked.unproven ? { at: asked.at, from: [], unproven: true, ...(asked.sent ? { sent: true } : {}), ...(asked.signedElse ? { signedElse: true } : {}) } : undefined, refused };
  }
  // Switched on now: reports that the choice doesn't open are told of at once, and not a month later.
  const unprovenAt = asked.unproven && !(after.open && !before.open) ? now.toISOString() : refused?.unprovenAt;
  return { refused: { from: [...(refused?.from ?? []), ...left.from].slice(-MOST_REFUSED), signed: [...(refused?.signed ?? []), ...left.signed].slice(-MOST_REFUSED), ...(unprovenAt ? { unprovenAt } : {}) } };
}

/** So many of them the page names, the newest ones. */
const MOST_NAMED = 10;
/**
 * What the connection's page says about senders that the person didn't confirm, and how to take that back. Nobody asks
 * about them again, so without this a no that was given by mistake would stay for good.
 */
export function refusedNote(r: ReportsState['reportsRefused']): string | undefined {
  const from = r?.from ?? [];
  const signed = r?.signed ?? [];
  if (!from.length && !signed.length) return undefined;
  const some = (list: readonly string[]): string => `${list.slice(-MOST_NAMED).join(', ')}${list.length > MOST_NAMED ? ` and ${list.length - MOST_NAMED} more` : ''}`;
  const who = [from.length ? `that came from ${some(from)}` : '', signed.length ? `that are signed by ${some(signed)}` : ''].filter(Boolean).join(', nor reports ');
  const back = [from.length ? `enter its address under "${REPORTS_LABEL}"` : '', signed.length ? `enter its domain under "${SIGNED_LABEL}"` : ''].filter(Boolean).join(', or ');
  return `You didn't confirm journal reports ${who}. They stay unopened, and this page doesn't ask about them again. Is one of them your own mail service after all? Then ${back} and save. Its reports that are here already are opened then too.`;
}

const UNTIL = 'They are kept unopened, so the e-mail in each of them is only an attachment.';
/** What the connection's page and the e-mail to the owner say. */
export function reportsQuestion({ from, signed = [], more, unproven, sent, signedElse }: Asked): string {
  const domains = 'Microsoft 365 shows your own domains in its admin center under Settings, Domains.';
  const proven = from.length
    ? `Journal reports came from ${from.join(', ')}${more ? ' and from others' : ''}. ${UNTIL} Does your own Microsoft 365 or Exchange send them? Then enter the address under "${REPORTS_LABEL}" and save. The reports that are here already are opened then too. ${domains} Don't enter an address that you don't know, for anybody can send a false report.`
    : '';
  const by = signed.length
    ? `${from.length ? 'Other journal reports' : 'Journal reports'} came that are signed by ${signed.join(', ')}${more && !from.length ? ' and by others' : ''}. ${from.length ? '' : `${UNTIL} `}Is ${signed.length > 1 ? 'one of them' : 'that'} your own Microsoft 365 or Exchange, and does it send its journal here? Then enter the domain under "${SIGNED_LABEL}" and save. The reports that are here already are opened then too. The signature proves the domain, but not which sender in it made a report. So somebody inside that organization could make a false one, and so could a stranger whose e-mail it passes on. ${from.length ? '' : `${domains} `}Don't enter a domain that you don't know.`
    : '';
  // Whoever sends from ever new senders fills the list. The right one may then be among those that aren't named.
  const others = more ? 'More senders came than are named here, so yours may not be among them. If it isn\'t, press Save once: this page then asks about the next ones.' : '';
  const theirs = 'carry the signature of a domain that isn\'t among your own, or that you said no to';
  const choice = sent
    ? `Microsoft 365 may send its reports without a signature, and these came from a mail server of Microsoft 365 or of one of your own domains. If you expect reports, and nobody but your own mail service knows the address of this connection, you can switch on "${OPEN_LABEL}" and save. The reports that are here already are opened then too, and each says that nothing proves its sender. Whoever learns the address could then write false e-mails into your archive.${signedElse ? ` Others of them ${theirs}, and stay closed with it.` : ''}`
    : signedElse
      ? `These came from a mail server of Microsoft 365 or of one of your own domains, but they ${theirs}. So "${OPEN_LABEL}" doesn't open them either.`
      : `Nothing shows that a mail server of Microsoft 365 or of one of your own domains sent them, so "${OPEN_LABEL}" doesn't open them either.`;
  const other = unproven
    ? `${proven || by ? 'Other journal reports came, and nothing proves who sent them.' : `Journal reports came, and nothing proves who sent them. ${UNTIL}`} If your mail service signs its reports (DKIM), all your domains have to stand under "Own addresses, numbers and names", also the one that ends with onmicrosoft.com. ${choice} The mail guide says more.`
    : '';
  return `${[proven, by, others, other].filter(Boolean).join(' ')} If they aren't yours, just press Save.`;
}
