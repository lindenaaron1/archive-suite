/** What the search knows about an item: who, when, what, and the words of its files. */
import type { Deps } from '../store/types.js';
import type { Item, ItemFile } from '../item.js';
import { tidyText } from '../text.js';
import { kindOf, LARGEST_FILE, TEXT_LIMIT, textOf, UNREAD_TEXT } from './extract.js';
import { picturesOf, readPictureTexts } from './pictures.js';
import { phoneForms } from './query.js';
import type { Doc } from './segment.js';

/** What a person wrote under "With whom" when they uploaded it. */
const withWhom = (item: Item): string => (item.way === 'upload' && typeof item.extra?.who === 'string' ? item.extra.who : '');

const peopleText = (item: Item): string =>
  [...new Set([item.account, withWhom(item), ...[item.sender, ...(item.recipients ?? [])].flatMap((p) => [p?.name ?? '', p?.address ?? ''])].filter(Boolean).flatMap((s) => (/^[+\d\s().-]+$/.test(s) ? [s, ...phoneForms(s)] : [s])))].join(' · ').slice(0, 200_000);

const base = (item: Item): Omit<Doc, 'body' | 'unread' | 'readByComputer'> => ({
  ...(typeof item.extra?.senderDoubt === 'string' && item.extra.senderDoubt.trim() ? { doubt: true } : {}),
  id: item.id,
  connector: item.connector,
  service: item.service,
  connection: item.connection.id,
  account: item.account,
  kind: item.kind,
  direction: item.direction,
  at: item.sentAt,
  atKnown: item.sentAtKnown,
  onDay: item.onDay,
  capturedAt: item.capturedAt,
  title: (item.title ?? '').slice(0, 2000),
  people: peopleText(item),
  conversation: item.conversation?.id,
  source: item.sourceId,
  version: item.versionNumber,
  byHand: item.byHand,
  files: item.files.filter((f) => f.role === 'attachment').length,
});

/** Without its files, for an item whose files bring the program down. */
export const plainDoc = (item: Item): Doc => ({ ...base(item), body: tidyText(item.text ?? '', TEXT_LIMIT).text, unread: item.files.map((f) => ({ name: f.name, reason: UNREAD_TEXT.damaged })), readByComputer: false });

/** Files whose words belong into the search. The original only if the item itself has no words, or only the note of the person who uploaded the file. */
export function filesToRead(item: Item): ItemFile[] {
  return item.files.filter((f) => f.role === 'attachment' || ((!item.text || (item.byHand && item.kind === 'file')) && item.kind !== 'recording' && item.kind !== 'call'));
}

export async function docOf(deps: Pick<Deps, 'archive' | 'index'>, item: Item, folder: string): Promise<Doc> {
  const parts = [item.conversation?.name ?? '', item.text ?? ''];
  const unread: Array<{ name: string; reason: string }> = (item.missing ?? []).map((m) => ({ name: m.name, reason: 'the service no longer had it' }));
  if (item.textCut || (item.text ?? '').length > TEXT_LIMIT * 2) unread.push({ name: 'The text itself', reason: UNREAD_TEXT.cut });
  let size = parts[1].length;
  const pictures = picturesOf(item);
  const seen = pictures.length ? await readPictureTexts(deps, item.id) : undefined;
  for (const f of filesToRead(item)) {
    parts.push(f.name);
    if (item.connector === 'website' && f.role === 'attachment') continue; // the page's words are in the item itself
    // An original in JSON is what a service sent; its words are in the item. An attached one is a file like any other.
    const type = /^application\/json/.test(f.type) && f.role === 'attachment' ? 'text/plain' : f.type;
    const kind = kindOf(f.name, type);
    if (kind === undefined && /^(application\/json|audio\/|video\/|application\/warc)/.test(type)) continue;
    if (kind === 'picture') {
      const t = seen?.find((p) => p.path === f.path);
      if (t) parts.push(t.text);
      else if (pictures.includes(f)) unread.push({ name: f.name, reason: seen ? UNREAD_TEXT.picture : 'a picture that hasn\'t been read yet' });
      continue;
    }
    if (size > TEXT_LIMIT) {
      unread.push({ name: f.name, reason: UNREAD_TEXT.cut });
      continue;
    }
    if (f.size > LARGEST_FILE) {
      unread.push({ name: f.name, reason: UNREAD_TEXT['too-large'] });
      continue;
    }
    const data = kind === undefined ? undefined : await deps.archive.read(folder + f.path);
    const t = data ? await textOf(f.name, type, data) : { text: '', unread: 'not-supported' as const };
    if (t.text) parts.push(t.text);
    size += t.text.length;
    if (t.unread) unread.push({ name: f.name, reason: UNREAD_TEXT[t.unread] });
  }
  return { ...base(item), body: tidyText(parts.filter(Boolean).join('\n\n'), TEXT_LIMIT * 2).text, unread, readByComputer: (seen?.length ?? 0) > 0 };
}
