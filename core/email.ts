/** An e-mail as an item: the raw message stays the original; people, words and attachments are read out of it. */
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import { Problem, type Attachment, type Captured, type Person } from './contract.js';
import { sha256 } from './ids.js';
import { htmlToText, tidyText } from './text.js';

export interface EmailOptions {
  /** Whose mailbox. */
  readonly account: string;
  /** The service's number for the mail. Left out: made from its Message-ID and its sender. */
  readonly sourceId?: string;
  /** Left out: "mail" with a `sourceId` of the service; else made from what the mail says, so that another mail with the same number is a second version. */
  readonly version?: string;
  /** The person's own addresses or domains ("example.com"), to tell sent from received. Default: `account`. */
  readonly own?: readonly string[];
  /** Used when the mail itself has no date. */
  readonly sentAt?: string;
  readonly conversation?: Captured['conversation'];
  readonly extra?: Captured['extra'];
  /** People the envelope names and the mail doesn't: blind copies. */
  readonly alsoTo?: readonly string[];
}

const people = (a: AddressObject | AddressObject[] | undefined): Person[] =>
  (Array.isArray(a) ? a : a ? [a] : []).flatMap((o) => o.value.flatMap((v) => (v.group ? v.group : [v]))).map((v) => ({ ...(v.name ? { name: v.name } : {}), ...(v.address ? { address: v.address.toLowerCase() } : {}) }));

const matches = (address: string | undefined, own: readonly string[]): boolean =>
  !!address && own.some((o) => address === o.toLowerCase() || address.endsWith(`@${o.toLowerCase().replace(/^@/, '')}`));

/** `apart`: a mail inside the mail is a file, also where the sender wants it shown among the words. */
export async function parseMail(raw: Uint8Array, o: { readonly apart?: boolean } = {}): Promise<ParsedMail> {
  const options = { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, ignoreEmbedded: o.apart === true };
  try {
    return await simpleParser(Buffer.from(raw.buffer, raw.byteOffset, raw.length), options);
  } catch {
    throw new Problem('format', 'The e-mail can\'t be read.');
  }
}

/**
 * What the mail says, as one number. The sender chooses the Message-ID, so two different mails of the same sender can
 * carry the same one: the second is then a second version and not "known already". Lines that servers add on the way are not part of it.
 */
function saidBy(mail: ParsedMail, date: string | undefined): string {
  const addresses = (a: AddressObject | AddressObject[] | undefined) => people(a).map((p) => p.address ?? p.name ?? '');
  return sha256(JSON.stringify([addresses(mail.from), addresses(mail.to), addresses(mail.cc), date ?? '', mail.subject ?? '', mail.text ?? '', mail.html || '', mail.attachments.map((a) => sha256(a.content))])).slice(0, 32);
}

export async function emailItem(raw: Uint8Array, o: EmailOptions): Promise<Captured> {
  const mail = await parseMail(raw);
  const own = o.own?.length ? o.own : [o.account];
  const sender = people(mail.from)[0];
  const recipients = [...people(mail.to), ...people(mail.cc), ...people(mail.bcc)];
  for (const a of o.alsoTo ?? []) if (a && !recipients.some((r) => r.address === a.toLowerCase())) recipients.push({ address: a.toLowerCase() });
  const fromUs = matches(sender?.address, own);
  const messageId = mail.messageId?.trim();
  const attachments: Attachment[] = mail.attachments.map((a, i) => ({
    name: a.filename ?? (a.contentType === 'message/rfc822' ? `attached e-mail ${i + 1}.eml` : `attachment ${i + 1}${extension(a.contentType)}`),
    type: a.contentType,
    data: a.content,
  }));
  const text = mail.text?.trim() ? tidyText(mail.text).text : mail.html ? htmlToText(mail.html) : '';
  const date = mail.date && !Number.isNaN(mail.date.getTime()) ? mail.date.toISOString() : undefined;
  return {
    // Everybody who got a mail knows its Message-ID. With the sender beside it, nobody else's mail becomes a version of it.
    sourceId: o.sourceId ?? (messageId ? `${messageId} ${sender?.address ?? 'nobody'}` : sha256(raw)),
    // A service's own number names one mail for good. A Message-ID is the sender's word only.
    version: o.version ?? (o.sourceId ? 'mail' : `mail ${saidBy(mail, date)}`),
    kind: 'message',
    account: o.account,
    sender,
    recipients,
    sentAt: date ?? o.sentAt,
    conversation: o.conversation ?? conversationOf(mail),
    direction: fromUs ? (recipients.length > 0 && recipients.every((r) => matches(r.address, own)) ? 'internal' : 'out') : 'in',
    title: mail.subject ?? '',
    text,
    original: { name: 'message.eml', type: 'message/rfc822', data: raw },
    attachments,
    extra: { ...(messageId ? { messageId } : {}), ...o.extra },
  };
}

function conversationOf(mail: ParsedMail): Captured['conversation'] {
  const refs = Array.isArray(mail.references) ? mail.references : mail.references ? [mail.references] : [];
  const id = refs[0] ?? mail.inReplyTo ?? mail.messageId;
  return id ? { id } : undefined;
}

function extension(type: string): string {
  const known: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'application/pdf': '.pdf', 'text/calendar': '.ics', 'text/plain': '.txt', 'text/html': '.html' };
  return known[type] ?? '';
}
