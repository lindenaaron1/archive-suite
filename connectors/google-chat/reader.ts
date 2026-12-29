/**
 * An export of Google Vault with mail or chats as mbox files. Each file carries the address of its account in its name:
 * "export-pat@example.com-PrDhfQ.mbox". The table that comes with it knows the space of a chat and the labels of a mail.
 */
import { Problem, type Captured } from '../../core/contract.js';
import { csvRecords } from '../../core/csv.js';
import { mailItem, mboxMails } from '../../core/readers/mail.js';
import { defineReader, type InFile } from '../../core/readers/_reader.js';
import { skipDamaged } from '../_shared/export-files.js';

const isTable = (f: InFile): boolean => /-metadata\.csv$/i.test(f.name);
const last = (name: string): string => name.split('/').pop()!;

/** The account in the name of a file. The name of the export may stand in front of it, so what is left of "@" is cut at the last "-". */
export function accountOf(name: string): string | undefined {
  const m = /([\w.+'-]+)@((?:[a-z0-9-]+\.)+[a-z]{2,})(?=-[\w-]+\.mbox$|\.mbox$)/i.exec(last(name));
  return m ? `${m[1].split('-').pop()}@${m[2]}`.toLowerCase() : undefined;
}

export default defineReader({
  id: 'google-chat',
  name: 'Google Vault export (mbox with its table)',
  endings: ['.zip', '.mbox', '.csv'],
  together: true,
  look(file, start) {
    const s = Buffer.from(start).toString('utf8');
    if (/\.mbox$/i.test(file.name)) return accountOf(file.name) && s.startsWith('From ') ? { sure: 97, what: 'A Google Vault export' } : { sure: 0 };
    if (isTable(file)) return /Rfc822MessageId|RoomID|#?DateFirstMessageSent/.test(s) ? { sure: 97, what: 'The table of a Google Vault export' } : { sure: 0 };
    return { sure: 0 };
  },
  async *read(ctx, files) {
    const rows = new Map<string, Record<string, string>>();
    for (const f of files.filter(isTable)) {
      for (const { record } of csvRecords(Buffer.from(await f.bytes()).toString('utf8'))) for (const id of [record.Rfc822MessageId, record.FileName]) if (id) rows.set(id.replace(/^<|>$/g, ''), record);
    }
    const mails = files.filter((f) => /\.mbox$/i.test(f.name));
    if (!mails.length && !files.some(isTable)) throw new Problem('format', 'This is not an export of Google Vault with mbox files.');
    const items = async function* (f: InFile): AsyncGenerator<Captured> {
      const account = accountOf(f.name) ?? ctx.account;
      const seen = new Set<string>();
      for await (const raw of mboxMails(await f.stream())) {
        const item = await mailItem(raw, { account, own: accountOf(f.name) ? [account] : ctx.own });
        if (seen.has(item.sourceId)) continue;
        seen.add(item.sourceId);
        const row = rows.get(String(item.extra?.messageId ?? '').replace(/^<|>$/g, ''));
        yield row ? withRow(item, row) : item;
      }
    };
    for (const f of mails) yield* skipDamaged(ctx, f, () => items(f));
  },
});

function withRow(item: Captured, row: Record<string, string>): Captured {
  return {
    ...item,
    ...(row.RoomID ? { conversation: { id: row.RoomID, ...(row.RoomName ? { name: row.RoomName } : {}) }, title: item.title || row.RoomName } : {}),
    ...(row.RoomID && row.Participants && !item.recipients?.length ? { recipients: row.Participants.split(/[;,]/).map((p) => p.trim().toLowerCase()).filter((p) => p && p !== item.sender?.address).map((address) => ({ address })) } : {}),
    extra: { ...item.extra, ...(row.Labels ? { labels: row.Labels.slice(0, 500) } : {}), ...(row.ConversationType ? { chatType: row.ConversationType } : {}) },
  };
}
