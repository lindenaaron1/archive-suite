/** Messages out of rows and records: shared by the CSV and the JSON reader. */
import { Problem, type Attachment, type Captured } from '../contract.js';
import { dateOrderOf, readTime, type DateOrder } from '../time.js';
import { at, directionOf, guessColumns, numberer, peopleOf, pick, type Target } from './_mapping.js';
import type { Mapping, ReadCtx } from './_reader.js';

export const MESSAGE_TARGETS: readonly Target[] = [
  { id: 'sentAt', label: 'Date and time', needed: true, names: ['sentat', 'datetime', 'timestamp', 'dateandtime', 'date', 'time', 'senton', 'created', 'createdat', 'createdtime', 'sent', 'messagedate', 'messagetime'] },
  { id: 'time', label: 'Time, if it stands in a column of its own', names: ['timeofday', 'time', 'hour'] },
  { id: 'from', label: 'Sender', names: ['from', 'sender', 'fromaddress', 'fromnumber', 'sentby', 'author', 'user', 'username'] },
  { id: 'fromName', label: 'Name of the sender', names: ['fromname', 'sendername', 'authorname'] },
  { id: 'to', label: 'Recipients', names: ['to', 'recipient', 'recipients', 'toaddress', 'tonumber', 'sentto'] },
  { id: 'toName', label: 'Name of the recipient', names: ['toname', 'recipientname'] },
  { id: 'text', label: 'Text', names: ['text', 'message', 'body', 'content', 'messagetext', 'messagebody', 'comment', 'description'] },
  { id: 'title', label: 'Subject', names: ['title', 'subject', 'topic'] },
  { id: 'conversation', label: 'Conversation or channel', names: ['conversation', 'conversationid', 'channel', 'thread', 'threadid', 'chat', 'room', 'group'] },
  { id: 'direction', label: 'Sent or received', names: ['direction', 'type', 'inout'] },
  { id: 'id', label: 'Number of the message', names: ['id', 'messageid', 'guid', 'uuid', 'number'] },
];

export interface RecordIn {
  readonly record: Readonly<Record<string, unknown>>;
  readonly original: { readonly name: string; readonly type: string; readonly data: string };
}

export function orderFrom(mapping: Mapping, samples: Iterable<string>): DateOrder {
  const set = mapping.options?.dateOrder;
  return set === 'dmy' || set === 'mdy' ? set : (dateOrderOf(samples) ?? 'mdy');
}

/** The code of a problem that is over as soon as the person has said which column is what. */
export const COLUMNS = 'columns';
export const isChosen = (m: Mapping | undefined): m is Mapping => m !== undefined && Object.keys(m.columns).length > 0;

/** Says which column has to be chosen, in a sentence for the person. */
export const unclearColumns = (file: string, labels: readonly string[]): Problem => new Problem('format', `In "${short(file)}" it is not clear which column holds: ${labels.join(', ')}. Choose the columns on the page.`, { code: COLUMNS });

/** The choice was made for another file, or it was a wrong one. The file waits like one without any choice. */
export const otherColumns = (file: string): Problem => new Problem('format', `"${short(file)}" doesn't have the columns that were chosen on the page. Choose the columns again. If files of two kinds come to one connection, make a second connection for the other kind.`, { code: COLUMNS });

/** Without these a message says little, and a call can't be told from another. */
const MAIN = ['sentAt', 'from', 'text', 'start', 'caller', 'called', 'file'];

/**
 * The mapping the person made, or the guess where the file has other columns than the ones that were chosen. Says what is
 * missing. `must`: which of the chosen columns have to be in the file besides the needed ones. In a table that is each
 * of them, for its first line names them all; a record in JSON or XML may leave out what is empty.
 */
export function mappingFor(ctx: Pick<ReadCtx, 'mapping'>, columns: readonly string[], targets: readonly Target[], file: string, o: { readonly guess?: Readonly<Record<string, string>>; readonly must?: 'all' | readonly string[] } = {}): Mapping {
  const { guess = guessColumns(columns, targets), must = [] } = o;
  const needed = targets.filter((t) => t.needed);
  const missing = needed.filter((t) => !guess[t.id]).map((t) => t.label);
  if (!isChosen(ctx.mapping)) {
    if (missing.length) throw unclearColumns(file, missing);
    return { columns: guess };
  }
  const m = ctx.mapping;
  const there = new Set(columns);
  const chosen = Object.keys(m.columns).filter((t) => m.columns[t]);
  const wanted = [...needed.map((t) => t.id), ...chosen.filter((t) => must === 'all' || must.includes(t))];
  if (wanted.every((t) => m.columns[t] && there.has(m.columns[t]))) return m;
  // The usual names are taken only if they give as much as the choice would.
  if (missing.length || chosen.some((t) => !guess[t] && (must === 'all' || MAIN.includes(t)))) throw otherColumns(file);
  return { ...m, columns: guess };
}

export const short = (name: string): string => (name.split('/').pop() ?? name).slice(0, 80);

/** `number`: for a file that is read in several goes, so that equal records in it are told apart. */
export function* messagesOf(ctx: ReadCtx, records: Iterable<RecordIn>, mapping: Mapping, order: DateOrder, number = numberer()): Generator<Captured> {
  const zone = mapping.timeZone ?? ctx.timeZone;
  for (const { record, original } of records) {
    const day = pick(record, mapping, 'sentAt');
    const time = mapping.columns.time !== mapping.columns.sentAt ? pick(record, mapping, 'time') : '';
    const from = peopleOf(pick(record, mapping, 'from'), pick(record, mapping, 'fromName'));
    const to = peopleOf(pick(record, mapping, 'to'), pick(record, mapping, 'toName'));
    const text = pick(record, mapping, 'text');
    const conversation = pick(record, mapping, 'conversation');
    const id = pick(record, mapping, 'id');
    const files = attachmentsOf(record.files);
    if (!day && !text && !from.length && !files.length) continue;
    yield {
      sourceId: id || number(record),
      ...(id ? {} : { version: 'row' }),
      kind: 'message',
      account: ctx.account,
      sender: from[0],
      recipients: to,
      sentAt: readTime(time ? `${day} ${time}` : day, zone, order),
      conversation: conversation ? { id: conversation, name: conversation } : undefined,
      direction: directionOf(pick(record, mapping, 'direction'), from, to, ctx.own),
      title: pick(record, mapping, 'title') || undefined,
      text,
      original,
      attachments: files,
    };
  }
}

/** Files that stand in a record as base64: files: [{ name, type, data }]. */
export function attachmentsOf(v: unknown): Attachment[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((f: { name?: unknown; type?: unknown; data?: unknown }) => (f && typeof f.data === 'string' ? [{ name: String(f.name ?? 'file'), type: typeof f.type === 'string' ? f.type : undefined, data: Buffer.from(f.data, 'base64') }] : []));
}
