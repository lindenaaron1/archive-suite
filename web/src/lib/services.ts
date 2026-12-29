// The long list of services: finding one by the words people use, and picking the most automatic way of each.
import type { ConnectionView, Group, Mark, ServiceCard } from '../../../core/client/types.js';
import { MARK_NAMES, plural } from './show';

const RANK: Readonly<Record<Mark, number>> = { automatic: 0, 'one-click': 1, 'by-hand': 2 };
const possible = (s: ServiceCard): boolean => s.add !== 'not-possible';
/** The most automatic way first; one that isn't possible last. */
export const byWay = (a: ServiceCard, b: ServiceCard): number => Number(!possible(a)) - Number(!possible(b)) || RANK[a.mark] - RANK[b.mark] || a.order - b.order;

const plain = (s: string): string => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
const tokens = (s: string): string[] => plain(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** How well a service fits the typed words; 0: not at all. Every word has to fit somewhere. */
export function fits(s: ServiceCard, typed: readonly string[], group = ''): number {
  if (!typed.length) return 1;
  const name = tokens(s.service);
  const own = tokens((s.search ?? []).join(' '));
  const run = plain(`${s.service} ${(s.search ?? []).join(' ')}`).replace(/[^\p{L}\p{N}]+/gu, '');
  const rest = plain(`${s.way} ${group} ${s.copies} ${s.needs}`);
  let sum = 0;
  for (const w of typed) {
    const here = name.includes(w) ? 100 : name.some((n) => n.startsWith(w)) ? 80 : own.includes(w) ? 70 : own.some((n) => n.startsWith(w)) ? 55 : w.length > 2 && run.includes(w) ? 40 : w.length > 2 && rest.includes(w) ? 10 : 0;
    if (!here) return 0;
    sum += here;
  }
  return sum / typed.length;
}

export interface Service { readonly name: string; readonly group: Group; readonly ways: readonly ServiceCard[] }

/** Several ways of one service stand together under its name. */
export function together(cards: readonly ServiceCard[]): Service[] {
  const by = new Map<string, ServiceCard[]>();
  for (const c of cards) by.set(c.service, [...(by.get(c.service) ?? []), c]);
  return [...by].map(([name, ways]) => { const sorted = [...ways].sort(byWay); return { name, group: sorted[0]!.group, ways: sorted }; });
}

export interface Search { readonly text: string; readonly group: Group | null; readonly mark: Mark | 'not-possible' | null }
export function findServices(cards: readonly ServiceCard[], { text, group, mark }: Search, groups: Readonly<Partial<Record<Group, string>>> = {}): Service[] {
  const typed = tokens(text);
  const score = new Map<string, number>();
  const found = cards.filter((c) => {
    if (group && c.group !== group) return false;
    if (mark === 'not-possible' ? possible(c) : mark ? !possible(c) || c.mark !== mark : false) return false;
    const n = fits(c, typed, groups[c.group]);
    if (n) score.set(c.service, Math.max(score.get(c.service) ?? 0, n));
    return n > 0;
  });
  return together(found).sort((a, b) => score.get(b.name)! - score.get(a.name)! || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
}

/** The ways that need a person's own pictures, for everything without a connection. */
export const PICTURE_WAYS = { page: 'website', button: 'saved-pages' } as const;

// --- The setup guide --------------------------------------------------------------------------------------------------------

export interface Question { readonly id: string; readonly title: string; readonly groups: readonly Group[]; /** Shown at once; everything else is found by searching. */ readonly common: readonly string[] }
/** `common` holds ids of ways; a service that isn't in the list of this archive is left out. */
export const QUESTIONS: readonly Question[] = [
  { id: 'mail', title: 'Which e-mail do you use?', groups: ['email'], common: ['gmail', 'microsoft365-mail', 'journal-mail'] },
  { id: 'phone', title: 'Which phone is in your pocket?', groups: [], common: ['iphone-messages', 'android-messages'] },
  { id: 'company', title: 'Which phone system or texting service do you use for work?', groups: ['voice', 'text'], common: ['ringcentral-texts', 'zoom-phone', 'whatsapp-business', 'other-recordings'] },
  { id: 'chat', title: 'Which chats and meetings do you use?', groups: ['chat', 'voice'], common: ['microsoft-teams', 'slack', 'google-chat', 'webex-messages', 'zoom-recordings'] },
  { id: 'social', title: 'Which social media do you use?', groups: ['social'], common: ['facebook-page', 'instagram', 'x', 'youtube', 'saved-pages'] },
  { id: 'web', title: 'Do you have a website, or files and notes to keep?', groups: ['web', 'notes'], common: ['website', 'google-drive', 'sharepoint-onedrive', 'chatgpt-enterprise'] },
];

/** The services of a question, by name: the common ones first. */
export function choicesOf(q: Question, cards: readonly ServiceCard[]): { readonly common: string[]; readonly more: string[] } {
  const common = [...new Set(q.common.flatMap((id) => cards.find((c) => c.id === id)?.service ?? []))];
  const more = [...new Set(cards.filter((c) => q.groups.includes(c.group)).map((c) => c.service))].filter((n) => !common.includes(n)).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
  return { common, more };
}

/**
 * What to set up for the chosen services: the most automatic way of each. A service whose ways copy different things (texts,
 * calls, team messages) gets one for each kind.
 */
export function planFor(names: readonly string[], cards: readonly ServiceCard[]): ServiceCard[] {
  const out: ServiceCard[] = [];
  for (const name of names) {
    const best = new Map<Group, ServiceCard>();
    for (const c of cards.filter((x) => x.service === name).sort(byWay)) if (!best.has(c.group)) best.set(c.group, c);
    const all = [...best.values()].sort(byWay);
    const can = all.filter(possible);
    out.push(...(can.length ? can : all.slice(0, 1)));
  }
  return out;
}

/**
 * How far a way is set up. `done`: something came from it, or the archive looked there and all was well. `sign-in`: the
 * sign-in at the service is missing. `problem`: it never worked, or it is paused. `device`: the phone, computer or browser
 * hasn't sent anything yet. `first`: everything is entered, and the first message or the first look is still to come.
 */
export type SetUp = 'done' | 'first' | 'device' | 'problem' | 'sign-in' | 'none';
type Added = Pick<ConnectionView, 'id' | 'service' | 'serviceName' | 'group' | 'status' | 'count' | 'firstCopyAt' | 'lastGoodAt' | 'hasSignIn' | 'signedIn' | 'device' | 'pulls'>;
const ORDER: readonly SetUp[] = ['done', 'first', 'device', 'problem', 'sign-in', 'none'];
export function howFar(x: Added): SetUp {
  if (x.hasSignIn && !x.signedIn) return 'sign-in';
  if (x.count > 0 || x.firstCopyAt || x.lastGoodAt) return 'done';
  if (x.status === 'failing' || x.status === 'paused') return 'problem';
  return x.device ? 'device' : 'first';
}
/** The same for a way of the guide: with this way, or with another one of the same service for the same kind of messages. Of several the one that got furthest counts. */
export function setUpOf<C extends Added>(c: Pick<ServiceCard, 'id' | 'service' | 'group'>, connections: readonly C[]): { readonly state: SetUp; readonly by: C | null } {
  return connections.filter((x) => x.service === c.id || (x.serviceName === c.service && x.group === c.group))
    .map((by) => ({ state: howFar(by), by }))
    .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state))[0] ?? { state: 'none', by: null };
}
/** The person has nothing left to do for it but wait. */
export const isEntered = (s: SetUp): boolean => s === 'done' || s === 'first';

/** What is left to do once everything is set up. The local mode sends no e-mail. */
export function laterSentence(plan: readonly ServiceCard[], mails = true): string {
  const can = plan.filter(possible);
  const clicks = can.some((c) => c.mark === 'one-click');
  const hands = can.some((c) => c.mark === 'by-hand');
  const mail = mails ? 'If a connection breaks, you get an e-mail.' : 'If a connection breaks, Connections says it.';
  if (!can.length) return '';
  if (!clicks && !hands) return `After that you have nothing to do. ${mail}`;
  return `After that the automatic ones need nothing from you. ${[clicks ? `"${MARK_NAMES['one-click']}" means that you sign in or press a button from time to time` : '', hands ? `"${MARK_NAMES['by-hand']}" means that you bring the messages yourself each time` : ''].filter(Boolean).join(', and ')}. ${mail}`;
}

/** "7 of 8 are automatic." */
export function automaticSentence(plan: readonly ServiceCard[]): string {
  const n = plan.filter((c) => possible(c) && c.mark === 'automatic').length;
  return `${n} of ${plan.length} ${n === 1 || plan.length === 1 ? 'is' : 'are'} automatic.`;
}

/** For whom a service doesn't work although its name sounds like it, and what these people can do. */
const NOT_FOR: Readonly<Record<string, string>> = {
  'Gmail (Google Workspace)': 'This works only for addresses in Google Workspace, not for a private @gmail.com address. For a private one, ask for a copy of your mail at takeout.google.com: choose only Mail, and you get an .mbox file. Put it into Upload, and do that again from time to time.',
  'Microsoft 365 mail (Outlook, Exchange Online)': 'This works only for mailboxes in Microsoft 365 for business or school, not for a private address such as @outlook.com or @hotmail.com. For a private one, open an e-mail that you want to keep at outlook.com, choose More actions and then Download, and put the .eml file into Upload. Upload also takes a copy of the whole mailbox as a .pst file, but keeps it as one file: the search can\'t read it.',
  'Google Drive': 'This works only for accounts in Google Workspace, not for the Drive of a private Google account. For a private one, download the files at drive.google.com and put them into Upload. Or ask for a copy of everything at takeout.google.com: choose only Drive, and unpack the ZIP before you put the files into Upload, so that the search finds their words.',
  'SharePoint and OneDrive': 'This works only for Microsoft 365 for business or school, not for a private OneDrive. For a private one, tick the files at onedrive.com and choose Download. Several files come as one ZIP: unpack it before you put the files into Upload, so that the search finds their words.',
  'Google Chat': 'This works only for accounts in Google Workspace, not for a private Google account. For a private one, ask for a copy of your chats at takeout.google.com: choose only Google Chat, and put the ZIP into Upload. If the page asks which column is what, answer it to read the chats into single messages. The file itself is kept in any case.',
  'Microsoft Teams chats and channels': 'This works only for Teams in a company or school, not for the free Teams for personal use. For that one, search support.microsoft.com for "Export or delete your data in Microsoft Teams": there you ask Microsoft for a file with your chats. Put it into Upload. If the page offers to read it into single messages, say yes. The file itself is kept in any case.',
};
export const notFor = (service: string): string | null => NOT_FOR[service] ?? null;

/** The maker's yes is only needed for a connection. A file that a person exports themselves needs none. */
export const needsApproval = (c: Pick<ServiceCard, 'review' | 'mark'>): boolean => c.review === true && c.mark !== 'by-hand';
/** What was found, said in one line. */
export function foundWords(found: ReadonlyArray<{ readonly ways: ReadonlyArray<Pick<ServiceCard, 'add'>> }>): string {
  const ways = found.flatMap((s) => s.ways).filter((w) => w.add !== 'not-possible').length;
  const open = found.filter((s) => s.ways.some((w) => w.add !== 'not-possible')).length;
  const closed = found.length - open;
  if (!ways) return `${plural(found.length, 'service')} that can't be copied.`;
  const not = closed ? `, and ${closed} that can't be copied` : '';
  return `${plural(open, 'service')} with ${plural(ways, 'way')} to copy ${open === 1 ? 'it' : 'them'}${not}.${ways > open ? ' For each service the most automatic way stands first.' : ''}`;
}
