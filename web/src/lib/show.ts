// How values stand on the page. A value that is missing or broken is said to be so; nothing is made up in its place.
import { formatClock, formatDateInput, toIsoDate, wallClock } from '../ui/format';
import type { ConnectionStatus, Item, Kind, Mark } from '../../../core/client/types.js';

const good = (iso: string | null | undefined): iso is string => typeof iso === 'string' && !Number.isNaN(Date.parse(iso));

/** "Dec 28, 2026, 2:05 PM" in the owner's time zone. */
export function when(iso: string | null | undefined, zone: string, none = 'Not known'): string {
  if (!good(iso)) return none;
  try { const w = wallClock(iso, zone); return w ? `${formatDateInput(toIsoDate(w.date))}, ${formatClock(w.time)}` : none; } catch { return none; }
}
/** "Dec 28, 2026": the day of a moment in the owner's time zone. */
export function dayOf(iso: string | null | undefined, zone: string, none = 'Not known'): string {
  if (!good(iso)) return none;
  try { const w = wallClock(iso, zone); return w ? formatDateInput(toIsoDate(w.date)) : none; } catch { return none; }
}
export function day(iso: string | null | undefined, none = 'Not known'): string {
  return typeof iso === 'string' ? formatDateInput(iso.slice(0, 10)) || none : none;
}
/** "5 minutes ago"; after a week the day. */
export function ago(iso: string | null | undefined, zone: string, none = 'Never', now = Date.now()): string {
  if (!good(iso)) return none;
  const s = Math.round((now - Date.parse(iso)) / 1000);
  if (s < -60) return when(iso, zone, none);
  if (s < 60) return 'Just now';
  const n = (x: number, one: string): string => `${x} ${one}${x === 1 ? '' : 's'} ago`;
  if (s < 3600) return n(Math.floor(s / 60), 'minute');
  if (s < 86_400) return n(Math.floor(s / 3600), 'hour');
  if (s < 7 * 86_400) return n(Math.floor(s / 86_400), 'day');
  return when(iso, zone, none);
}
/** "in 4 minutes" */
export function soon(iso: string | null | undefined, zone: string, now = Date.now()): string | null {
  if (!good(iso)) return null;
  const s = Math.round((Date.parse(iso) - now) / 1000);
  if (s <= 60) return 'Within a minute';
  if (s < 3600) { const m = Math.min(59, Math.round(s / 60)); return `In ${m} ${m === 1 ? 'minute' : 'minutes'}`; }
  return when(iso, zone);
}

export const count = (n: number | null | undefined): string => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('en-US') : 'Not known');
export const plural = (n: number, one: string, many = `${one}s`): string => `${count(n)} ${n === 1 ? one : many}`;
/** "5 items", or "5 or more items" when not everything was looked through. */
export const itemsOf = (a: { readonly total: number; readonly atLeast?: true }): string => (a.atLeast ? `${count(a.total)} or more items` : plural(a.total, 'item'));
/** On the button for the next page. */
export const moreOf = (shown: number, a: { readonly total: number; readonly atLeast?: true }): string => `Show more (${count(shown)} of ${count(a.total)}${a.atLeast ? ' or more' : ''})`;

export const MARK_NAMES: Readonly<Record<Mark, string>> = { automatic: 'Automatic', 'one-click': 'One click now and then', 'by-hand': 'By hand' };
export const MARK_TONES: Readonly<Record<Mark, 'success' | 'warning' | 'default'>> = { automatic: 'success', 'one-click': 'warning', 'by-hand': 'default' };

type Tone = 'success' | 'warning' | 'error' | 'default';
export const STATUS: Readonly<Record<ConnectionStatus, { readonly word: string; readonly tone: Tone }>> = {
  works: { word: 'Works', tone: 'success' }, copying: { word: 'Copying', tone: 'success' }, new: { word: 'New', tone: 'default' }, waiting: { word: 'Waiting', tone: 'default' }, failing: { word: 'Has a problem', tone: 'error' },
  part: { word: 'One part has a problem', tone: 'warning' }, quiet: { word: 'Nothing new', tone: 'warning' }, 'sign-in': { word: 'Sign in', tone: 'warning' }, paused: { word: 'Paused', tone: 'default' },
};
export const statusOf = (s: ConnectionStatus): { readonly word: string; readonly tone: Tone } => STATUS[s] ?? { word: 'Not known', tone: 'default' };
/** These need the person. They stand first. */
export const needsYou = (s: ConnectionStatus): boolean => s === 'failing' || s === 'sign-in' || s === 'part' || s === 'quiet';

export const KIND_NAMES: Readonly<Record<Kind, string>> = { message: 'Message', edit: 'Edited message', deletion: 'Deletion', call: 'Call', recording: 'Recording', post: 'Post', file: 'File' };
/** When something was sent, or only the day where nobody knows the time. */
export const sentWhen = (i: { readonly sentAt: string; readonly onDay?: string }, zone: string): string => (i.onDay ? day(i.onDay) : when(i.sentAt, zone));

export const kindName = (k: string): string => KIND_NAMES[k as Kind] ?? 'Item';

const WAYS: Readonly<Record<Item['way'], string>> = {
  connection: 'Copied by its connection', webhook: 'Sent by the service', mail: 'Copied by e-mail', folder: 'From the folder in S3', sftp: 'Fetched from an SFTP server', upload: 'Uploaded by hand', phone: 'From the phone', computer: 'From the computer helper', 'browser-button': 'Saved with the browser button',
};
export const wayName = (w: Item['way'] | undefined): string => (w && WAYS[w]) || 'Not known';

export const person = (p: { readonly name?: string; readonly address?: string } | undefined): string => (p?.name && p.address && p.name !== p.address ? `${p.name} (${p.address})` : p?.name || p?.address || 'Not known');

const MARK_OPEN = '\u0001';
const MARK_CLOSE = '\u0002';
/** A text with marks around the found words, in pieces. */
export function pieces(text: string | null | undefined): Array<{ readonly text: string; readonly found: boolean }> {
  const out: Array<{ text: string; found: boolean }> = [];
  let found = false;
  for (const part of (text ?? '').split(/([\u0001\u0002])/)) {
    if (part === MARK_OPEN) found = true;
    else if (part === MARK_CLOSE) found = false;
    else if (part) out.push({ text: part, found });
  }
  return out;
}
export const bare = (text: string | null | undefined): string => (text ?? '').replace(/[\u0001\u0002]/g, '');

/**
 * The people of a found item. The search also keeps other ways to write a number, so that each of them is found; a
 * person needs it once. The account itself is left out as long as somebody else is there.
 */
export function peopleOf(people: string | null | undefined, account = ''): string[] {
  const all = [...new Set((people ?? '').split(' · ').map((s) => s.trim()).filter(Boolean))];
  const digits = (s: string): string => (/^[+\d\s().-]+$/.test(s) ? s.replace(/\D/g, '') : '');
  const once = all.filter((s, i) => !/^\d+$/.test(s) || !all.some((o, n) => n !== i && digits(o).endsWith(s) && (digits(o).length > s.length || !/^\d+$/.test(o))));
  const others = once.filter((s) => s !== account);
  return others.length ? others : once;
}

/** The first words of an item without its title, which stands above them. Marks around found words stay. */
export function withoutTitle(snippet: string | null | undefined, title: string | null | undefined): string {
  const text = snippet ?? '';
  const lead = bare(title).trim();
  if (!lead || !bare(text).startsWith(lead)) return text;
  let left = lead.length;
  let at = 0;
  for (; left > 0; at += 1) if (text[at] !== MARK_OPEN && text[at] !== MARK_CLOSE) left -= 1;
  if (text[at] === MARK_CLOSE) at += 1;
  // "Garden" is not the title of "Gardening tips".
  if (at < text.length && !/[\s\u0001]/.test(text[at]!)) return text;
  return text.slice(at).trimStart();
}

const LABELS: Readonly<Record<string, string>> = { what: 'What it is', who: 'With', withoutCallDetails: 'Without details of the call', fileChanged: 'File changed on', fromUpload: 'Read out of', url: 'Address', address: 'Address', length: 'Length', duration: 'Length', seconds: 'Seconds', senderChecks: 'Checks of the sender', blindCopyNamedBy: 'Hidden recipient named by', cameWithoutReport: 'Without a journal report', provenFrom: 'Proven to come from', blindCopyUnproven: 'Named as a hidden recipient, unproven', file: 'Name of the file' };
/** The name of a service's own extra value: "callLength" becomes "Call length". */
export function labelOf(name: string): string {
  if (LABELS[name]) return LABELS[name];
  const s = name.replace(/[_-]+/g, ' ').replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}
