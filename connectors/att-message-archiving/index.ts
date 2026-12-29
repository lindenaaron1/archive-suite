/** Texts of AT&T lines. AT&T Message Archiving sends each one to an address of the customer; the archive only takes them. */
import { defineConnector, Problem, WrongSignature, type Captured, type Ctx, type HookRequest } from '../../core/contract.js';
import { isoDate, sameSecret, sha256, versionOf } from '../../core/ids.js';
import { bodyJson } from '../../core/webhook.js';
import { endingOf } from '../_shared/calls.js';

interface File {
  readonly name?: string;
  /** In base64. */
  readonly content?: string;
  readonly contentType?: string;
}
interface Message {
  readonly subscriberId: string;
  readonly msisdn?: string;
  /** Unique for one subscriber only. Large and small letters count, and it may begin with a space. */
  readonly messageId: string;
  readonly messageContext?: string;
  readonly messageTime?: string;
  readonly from?: string;
  readonly to?: readonly string[] | string;
  readonly groupMessage?: boolean;
  readonly direction?: string;
  readonly subject?: string;
  readonly textContent?: string;
  readonly attachment?: readonly File[];
}

const USER = 'archive';
/** AT&T's test comes from this made-up line. The customer is asked to leave it out. */
const TEST_LINE = '+99999999999';
const GUIDE = { label: 'AT&T: interface setup guide', url: 'https://asecare.att.com/tutorials/att-message-archiving-interface-setup-guide/?product=AT' };

export default defineConnector({
  id: 'att-message-archiving',
  name: 'AT&T Message Archiving',
  group: 'text',
  fields: [],
  setup: [
    { text: 'Ask AT&T for the service "AT&T Message Archiving" for your lines, with the transfer to your own server. Ask first whether they still set up this transfer.', link: { label: 'AT&T Message Archiving', url: 'https://asecare.att.com/product/care-support-for-att-message-archiving/' } },
    { text: 'Press Save here. Then give AT&T this address as the URL of your server. The port is 443.', copy: 'webhook-address' },
    { text: `AT&T also asks for a user name and a password. The user name is ${USER}. This is the password.`, copy: 'webhook-key' },
    { text: 'On each iPhone switch iMessage off, as AT&T asks. What is sent as iMessage doesn\'t reach AT&T\'s archive, so it doesn\'t come here either.', link: { label: 'AT&T: settings on the iPhone', url: 'https://asecare.att.com/tutorials/changing-ios-settings-to-allow-messages-to-be-archived-in-the-att-message-archiving-portal/?product=AT' } },
    { text: 'Ask AT&T\'s onboarding team to send their test message. Then press Test: it says whether the test message has arrived.', link: GUIDE },
  ],

  async test(ctx) {
    const at = await ctx.keep.get('test message');
    if (at) return { ok: true, message: `Works. AT&T's test message arrived on ${day(at)}. New texts come by themselves.` };
    return { ok: true, message: 'The archive is ready. AT&T\'s test message hasn\'t arrived yet. AT&T sends by itself and can\'t be asked, so nothing more can be tested here.' };
  },

  check(ctx, request) {
    signedIn(ctx, request);
  },

  async receive(ctx, request) {
    if (request.body.length === 0) return [];
    const m = bodyJson<unknown>(request);
    if (!isMessage(m)) {
      ctx.problemWith('A message from AT&T', new Problem('format', 'It has a form the archive doesn\'t know, and is kept as it came.'));
      return [unknown(request)];
    }
    if (m.msisdn === TEST_LINE) {
      const [before, now] = [await ctx.keep.get('test message'), request.receivedAt ?? ctx.now().toISOString()];
      if (!before || Date.parse(now) - Date.parse(before) > 3_600_000) await ctx.keep.set('test message', now);
      return [];
    }
    return [item(m, request)];
  },
});

/** AT&T proves itself with the user name and the password that the customer gave it, in every request. */
function signedIn(ctx: Ctx, request: HookRequest): void {
  const sent = /^basic\s+(\S+)$/i.exec(request.headers.authorization?.trim() ?? '');
  if (!ctx.webhookKey || !sent || !sameSecret(Buffer.from(sent[1], 'base64'), `${USER}:${ctx.webhookKey}`)) throw new WrongSignature('The user name or the password is missing or wrong.');
}

const absent = (x: unknown): boolean => x === undefined || x === null;
const words = (x: unknown): boolean => absent(x) || typeof x === 'string';
/** Everything the archive reads of a message has to be what AT&T's guide says it is. */
function isMessage(x: unknown): x is Message {
  if (typeof x !== 'object' || x === null) return false;
  const m = x as Record<keyof Message, unknown>;
  const file = (f: unknown) => typeof f === 'object' && f !== null && (['name', 'content', 'contentType'] as const).every((k) => words((f as Record<string, unknown>)[k]));
  return (
    [m.messageId, m.subscriberId].every((id) => typeof id === 'string' && id !== '') &&
    [m.msisdn, m.messageContext, m.messageTime, m.from, m.direction, m.subject, m.textContent].every(words) &&
    (Array.isArray(m.to) ? m.to.every(words) : words(m.to)) &&
    (absent(m.attachment) || (Array.isArray(m.attachment) && m.attachment.every(file)))
  );
}

function item(m: Message, request: HookRequest): Captured {
  const files = m.attachment ?? [];
  const to = [m.to ?? []].flat().filter(Boolean);
  const out = m.direction?.toLowerCase() === 'out';
  const all = [...new Set([m.msisdn, m.from, ...to].filter((n): n is string => Boolean(n)))];
  const others = all.filter((n) => n !== m.msisdn);
  return {
    // The words and the files of an MMS come apart. Whether both carry the same number isn't said, so files get one of their own.
    sourceId: files.length ? `${m.messageId}/files/${sha256(files.map((f) => sha256(f.content ?? '')).join()).slice(0, 16)}` : m.messageId,
    version: versionOf({ ...m, attachment: undefined }),
    kind: 'message',
    account: m.subscriberId,
    sender: m.from ? { address: m.from } : undefined,
    recipients: to.map((address) => ({ address })),
    sentAt: isoDate(m.messageTime),
    direction: m.direction ? (out ? 'out' : 'in') : undefined,
    conversation: others.length ? { id: all.sort().join(' '), name: others.join(', ') } : undefined,
    title: m.subject?.trim() || undefined,
    text: m.textContent || undefined,
    original: { name: 'message.json', type: 'application/json', data: request.body },
    attachments: files.map((f, i) => ({
      name: f.name || `file-${i + 1}.${endingOf(f.contentType)}`,
      type: f.contentType,
      data: f.content
        ? Buffer.from(f.content, 'base64')
        : async () => {
            throw new Problem('gone', 'AT&T sent the name of this file, but not the file.');
          },
    })),
    extra: { ...(m.msisdn ? { line: m.msisdn } : {}), ...(m.messageContext ? { type: m.messageContext === 'pager-message' ? 'SMS' : m.messageContext === 'multimedia-message' ? 'MMS' : m.messageContext } : {}), ...(m.groupMessage ? { group: true } : {}) },
  };
}

/** AT&T sends a message only once, so one in another form is kept as it came. Without its headers, because the password is in one of them. */
function unknown(request: HookRequest): Captured {
  const id = sha256(request.body);
  return {
    sourceId: `unknown/${id}`,
    version: id,
    kind: 'message',
    account: 'unknown',
    title: 'A message from AT&T in a form the archive doesn\'t know. It is kept as it came.',
    sentAt: undefined,
    original: { name: 'message.txt', type: 'text/plain', data: request.body },
    extra: { ...(request.receivedAt ? { arrived: request.receivedAt } : {}) },
  };
}

const day = (iso: string): string => `${iso.slice(0, 10)} at ${iso.slice(11, 16)} UTC`;
