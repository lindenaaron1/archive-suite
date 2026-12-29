/** WhatsApp Business through an own app: every message that comes in, and what is written in the WhatsApp Business app, by webhook. */
import { careful, isGeneral } from '../../core/careful/care.js';
import { defineConnector, Problem, type Attachment, type Captured, type Ctx, type Cursor, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { hookFile, hookMore, withHookFiles } from '../_shared/hook-files.js';
import { endingOf, graph, metaCheck, metaEntries, metaOwn, switchOn, unixTime, type GiveFile } from '../_shared/meta.js';
import { choiceWords, fromEcho, type Echo } from './standby.js';

interface Media {
  readonly id?: string;
  readonly url?: string;
  /** Where the sender keeps the file, if it wasn't handed to Meta. */
  readonly link?: string;
  readonly caption?: string;
  readonly filename?: string;
  readonly mime_type?: string;
}
interface Contact {
  readonly wa_id?: string;
  readonly user_id?: string;
  readonly profile?: { readonly name?: string; readonly username?: string };
}
/** The part named like the type holds what was said. */
export interface Said {
  readonly type: string;
  readonly context?: { readonly id?: string; readonly forwarded?: boolean; readonly frequently_forwarded?: boolean };
  readonly [type: string]: unknown;
}
interface Message extends Said {
  readonly id: string;
  readonly from?: string;
  readonly from_user_id?: string;
  readonly to?: string;
  readonly to_user_id?: string;
  readonly group_id?: string;
  readonly timestamp: string;
  readonly errors?: ReadonlyArray<{ readonly title?: string }>;
  readonly edit?: { readonly original_message_id: string; readonly message: Said };
  readonly revoke?: { readonly original_message_id: string };
}
interface Value {
  readonly metadata?: { readonly display_phone_number?: string; readonly phone_number_id?: string };
  readonly contacts?: readonly Contact[];
  readonly messages?: readonly Message[];
  readonly message_echoes?: readonly Message[];
  /** What another program on the same number gets and sends. Meta tells it if the firm allows that. */
  readonly standby?: { readonly contacts?: readonly Contact[]; readonly messages?: readonly Message[]; readonly message_echoes?: readonly Echo[] };
}
type News = { readonly changes?: ReadonlyArray<{ readonly field: string; readonly value: Value }> };

const DENIED = 'Meta doesn\'t allow this. The system user needs the rights whatsapp_business_messaging and whatsapp_business_management, and access to the WhatsApp account (step 4).';
const STEPS = 'Do steps 5 and 6 again, then press Test.';
/** Meta keeps a file for so many days. */
const KEPT_DAYS = 7;
const MEDIA = ['image', 'video', 'audio', 'document', 'sticker', 'voice'];
const TITLES: Record<string, string> = { image: 'Picture', video: 'Video', audio: 'Voice message or sound', document: 'Document', sticker: 'Sticker', location: 'Place', contacts: 'Contact', reaction: 'Reaction', order: 'Order', system: 'Note from WhatsApp', unsupported: 'A message WhatsApp doesn\'t pass on', button: 'Button', interactive: 'Choice', template: 'Message from a template' };

const number = (n?: string): string | undefined => (n ? (/^\d{8,}$/.test(n) ? `+${n}` : n) : undefined);

function person(contacts: readonly Contact[], tel?: string, id?: string): Person | undefined {
  const c = contacts.find((x) => (id && x.user_id === id) || (tel && x.wa_id === tel.replace(/^\+/, '')));
  const name = c?.profile?.name ?? (c?.profile?.username && `@${c.profile.username}`);
  const address = number(tel ?? c?.wa_id) ?? id;
  return name || address ? { ...(name ? { name } : {}), ...(address ? { address } : {}) } : undefined;
}

/** The words of a message, whatever its type. */
function wordsOf(m: Said): string | undefined {
  const part = m[m.type] as Record<string, any> | undefined;
  switch (m.type) {
    case 'text':
    case 'template':
      return part?.body;
    case 'button':
      return part?.text;
    case 'reaction':
      return part?.emoji;
    case 'system':
      return part?.body;
    case 'interactive':
      return part?.button_reply?.title ?? part?.list_reply?.title ?? part?.nfm_reply?.body ?? choiceWords(part);
    case 'location':
      return [part?.name, part?.address, part && `${part.latitude}, ${part.longitude}`].filter(Boolean).join('\n');
    case 'contacts':
      return (m.contacts as Array<{ name?: { formatted_name?: string }; phones?: Array<{ phone?: string }> }> | undefined)?.map((c) => [c.name?.formatted_name, ...(c.phones ?? []).map((p) => p.phone)].filter(Boolean).join(', ')).join('\n');
    case 'order':
      return part?.text;
    default:
      return (part as Media | undefined)?.caption;
  }
}

/** The file of a message. `file`: the one at the head of a template or of a message with buttons. */
function mediaOf(m: Said): (Media & { readonly type: string }) | undefined {
  if (m.file) return m.file as Media & { readonly type: string };
  return MEDIA.includes(m.type) && m[m.type] ? { ...(m[m.type] as Media), type: m.type } : undefined;
}

function fileOf(http: Http, give: GiveFile, m: Said, phone?: string): Attachment[] {
  const f = mediaOf(m);
  if (!f?.id) return [];
  return [
    give(f.filename ?? `${f.type}${endingOf(f.mime_type)}`, f.mime_type?.split(';')[0], async () => {
      // The address in the webhook holds for 5 minutes only, and a webhook can be read days later. So it is asked for again.
      const { url } = await http.json<{ url?: string }>(`/${encodeURIComponent(f.id!)}`, phone ? { query: { phone_number_id: phone } } : {});
      if (!url || !metaOwn(url)) throw new Problem('format', 'Meta gave no address of its own for this file.');
      return http.stream(url);
    }),
  ];
}

/** What of a request belongs to one message. Meta gives a message only once, so this is all there is to complete it later. */
interface Told {
  readonly value: Pick<Value, 'metadata' | 'contacts'>;
  readonly message: Message;
  readonly out: boolean;
  /** As Meta gave it, where `message` was put into another form. */
  readonly echo?: Echo;
}

function toItem(http: Http, account: string, { value: v, message: m, out, echo }: Told, give: GiveFile): Captured {
  const contacts = v.contacts ?? [];
  const mine: Person = { address: number(v.metadata?.display_phone_number) ?? 'WhatsApp' };
  const other = (out ? person(contacts, m.to, m.to_user_id) : person(contacts, m.from, m.from_user_id)) ?? (out && m.group_id ? { name: 'Group' } : {});
  // The user's own number at this business stays the same when they take a username or change their phone.
  const with_ = m.group_id ?? (out ? (m.to_user_id ?? m.to) : (m.from_user_id ?? m.from));
  const base = {
    account: v.metadata?.phone_number_id ?? account,
    sender: out ? mine : other,
    recipients: [out ? other : mine],
    sentAt: unixTime(m.timestamp),
    versionAt: unixTime(m.timestamp),
    direction: out ? ('out' as const) : ('in' as const),
    ...(with_ ? { conversation: { id: with_, ...(m.group_id ? { name: 'Group' } : (other.name ?? other.address) ? { name: other.name ?? other.address } : {}) } } : {}),
    original: { name: 'message.json', type: 'application/json', data: JSON.stringify({ metadata: v.metadata, contacts, message: echo ?? m }) },
  };
  if (m.type === 'revoke' && m.revoke) return { ...base, sourceId: m.revoke.original_message_id, kind: 'deletion', version: 'deleted', title: 'WhatsApp message deleted by its writer' };
  const said: Said = m.type === 'edit' && m.edit ? m.edit.message : m;
  const text = wordsOf(said);
  const link = mediaOf(said)?.link;
  const title = said.type === 'text' ? 'WhatsApp message' : (TITLES[said.type] ?? 'WhatsApp message');
  return {
    ...base,
    sourceId: m.edit?.original_message_id ?? m.id,
    kind: m.edit ? 'edit' : 'message',
    version: m.edit ? m.id : 'first',
    title,
    ...(text ? { text } : {}),
    attachments: fileOf(http, give, said, v.metadata?.phone_number_id),
    extra: {
      type: said.type,
      ...(said.context?.id ? { 'answer to': said.context.id } : {}),
      ...(said.type === 'reaction' ? { 'reaction to': String((said.reaction as { message_id?: string } | undefined)?.message_id ?? '') } : {}),
      ...(said.context?.forwarded || said.context?.frequently_forwarded ? { forwarded: true } : {}),
      ...(m.errors?.[0]?.title ? { note: m.errors[0].title } : {}),
      ...(echo ? { 'sent by': 'another program, or Meta\'s assistant' } : {}),
      ...(link ? { 'file only named': link.slice(0, 1000) } : {}),
    },
  };
}

interface Phone {
  readonly id?: string;
  readonly display_phone_number?: string;
  readonly verified_name?: string;
}
const phonesOf = async (ctx: Ctx, http: Http): Promise<readonly Phone[]> => (await http.json<{ data?: Phone[] }>(`/${encodeURIComponent(ctx.field('account'))}/phone_numbers`, { query: { fields: 'display_phone_number,verified_name' } })).data ?? [];

/** The kinds of messages for which a firm chooses who gets them. */
const KINDS = ['customer_service', 'utility', 'marketing', 'ctwa'];
/** Says which numbers share their messages between several programs without a copy for this one. Undefined: none. */
async function notShown(http: Http, phones: readonly Phone[]): Promise<Problem | undefined> {
  const without: string[] = [];
  for (const p of phones) {
    if (!p.id) continue;
    try {
      const r = await http.json<{ roles?: readonly string[]; is_standby?: boolean }>(`/${encodeURIComponent(p.id)}/routing_roles`);
      if (r.is_standby === false && !KINDS.every((k) => r.roles?.includes(k))) without.push(p.display_phone_number ?? p.id);
    } catch (err) {
      // Meta answers with this error where the number has no routing: then everybody gets everything.
      if (!(err instanceof Problem) || !/^100(\/|$)/.test(err.more.code ?? '')) throw err;
    }
  }
  return without.length ? new Problem('setup', `Several programs answer on ${without.join(', ')}, and Meta doesn't show this archive all of their messages. Do step 7.`) : undefined;
}

const api = (ctx: Ctx): Http => graph(ctx, { token: ctx.field('token'), denied: DENIED });

export default defineConnector({
  id: 'whatsapp-business',
  name: 'WhatsApp Business',
  group: 'text',
  quietDays: 14,
  fields: [
    { id: 'account', label: 'WhatsApp Business account ID', kind: 'text', help: 'A long number. In the app\'s dashboard under Use cases, Customize, API Setup. Meta also calls it Messaging account ID.', example: '102290129340398', check: (v) => (/^\d{6,}$/.test(v.trim()) ? undefined : 'This is a number without spaces.') },
    { id: 'appSecret', label: 'App secret', kind: 'secret', help: 'In the app\'s dashboard under App settings, Basic. It proves that a message really comes from Meta.' },
    { id: 'token', label: 'Token of the system user', kind: 'secret', help: 'From step 4. Choose "Never" for its end.' },
  ],
  setup: [
    { text: 'This way is for a number that lives in the WhatsApp Business Platform (Cloud API). A number that is used in the WhatsApp Business app on a phone comes in here only if a partner of Meta has connected the app and the platform. If it isn\'t, use "Export chat" in the app and put the file on the Upload page.' },
    { text: 'Open Meta for Developers and make an app with the use case "Connect with customers through WhatsApp". Choose the business portfolio that owns the number. If you already have such an app, open it.', link: { label: 'My apps', url: 'https://developers.facebook.com/apps/' } },
    { text: 'Copy the account ID and the app secret into the boxes. The account ID stands in the app\'s dashboard under Use cases, Customize, API Setup, and is also called Messaging account ID there. The app secret stands under App settings, Basic.' },
    { text: 'Open the Business settings, Users, System users. Press Add, give it a name and the role Employee. Press Assign assets. Choose the app and switch on "Manage app" under Full control. Then do the same for the WhatsApp account with "Manage WhatsApp Business accounts", and for the messaging account: Meta needs both. Press Generate token, choose the app and the rights whatsapp_business_messaging and whatsapp_business_management. Copy the token into the box and press Save.', link: { label: 'Business settings', url: 'https://business.facebook.com/settings/system-users' } },
    { text: 'In the app\'s dashboard open Use cases, Customize, Configuration. In an older app this page is under WhatsApp, Configuration. Copy this address into Callback URL.', copy: 'webhook-address' },
    { text: 'Copy this key into Verify token and press "Verify and save". Then subscribe to the fields messages, smb_message_echoes and standby.', copy: 'webhook-key' },
    { text: 'Does another program, or Meta\'s own assistant, also answer people on this number? Then Meta may send a message only to the one that answers. Open Conversation Routing in Meta Business Suite, accept the terms there, and give the app of this archive standby visibility. The archive then gets a copy of everything. If nobody else answers on this number, go on with the next step.', link: { label: 'Meta: standby partners', url: 'https://developers.facebook.com/documentation/business-messaging/whatsapp/conversation-routing/standby-partners' } },
    { text: 'Switch the app to Live at the top of its dashboard. Press Test here: with it the archive tells Meta to send the messages of your account to this app. Then write a message to your number.' },
  ],

  async test(ctx) {
    const http = api(ctx);
    const phones = await phonesOf(ctx, http);
    const found = phones.map((p) => [p.display_phone_number, p.verified_name].filter(Boolean).join(' '));
    try {
      await switchOn(http, ctx.field('account'), STEPS);
    } catch (err) {
      if (isGeneral(err)) throw err;
      return { ok: false, message: (err as Problem).message, found };
    }
    try {
      const hidden = await notShown(http, phones);
      if (hidden) return { ok: false, message: hidden.message, found };
    } catch (err) {
      if (isGeneral(err)) throw err;
      return { ok: true, message: `Works, but Meta didn't say whether another program answers on your numbers too. If one does, do step 7. ${(err as Problem).message}`, found };
    }
    return { ok: true, message: `Works. ${found.length} ${found.length === 1 ? 'number' : 'numbers'} found. New messages arrive by themselves; write one to your number to see it.`, found };
  },

  /** Messages come by webhook alone. This sees to it that Meta sends them, and fetches files that couldn't be had at once. */
  async *pull(ctx, cursor) {
    const http = api(ctx);
    try {
      await switchOn(http, ctx.field('account'), STEPS);
    } catch (err) {
      if (isGeneral(err)) throw err;
      ctx.problemWith('New messages', err);
    }
    let hidden: unknown;
    try {
      hidden = await notShown(http, await phonesOf(ctx, http));
    } catch (err) {
      if (isGeneral(err)) throw err;
      hidden = err;
    }
    if (hidden) ctx.problemWith('Messages that another program answers', hidden);
    const nothing = async function* (): AsyncGenerator<Cursor> {
      yield { cursor: null, done: true };
    };
    yield* careful(ctx, cursor, {
      days: KEPT_DAYS,
      probe: () => http.json(`/${encodeURIComponent(ctx.field('account'))}`, { query: { fields: 'id' } }),
      walk: (care) => withHookFiles(ctx, care, KEPT_DAYS, nothing()),
      again: async (id, care) => {
        const more = await hookMore(ctx, id);
        if (!more) throw new Problem('gone', 'This message is not on the list any more.');
        return { ...toItem(http, ctx.field('account'), JSON.parse(more) as Told, (name, type, open) => care.file(id, name, type, open)), completes: true };
      },
    });
  },

  check: (ctx, request) => metaCheck(ctx, request, ctx.field('appSecret')),

  async receive(ctx, request) {
    const http = api(ctx);
    const items: Captured[] = [];
    for (const e of metaEntries<News>(request, 'whatsapp_business_account')) {
      for (const { value } of e.changes ?? []) {
        const { metadata, contacts } = value;
        const add = (message: Message, out: boolean, echo?: Echo) => {
          const told: Told = { value: { metadata, contacts: contacts ?? value.standby?.contacts }, message, out, ...(echo ? { echo } : {}) };
          items.push(toItem(http, e.id, told, (name, type, open) => hookFile(ctx, message.id, JSON.stringify(told), { name, type }, open)));
        };
        for (const m of value.messages ?? []) add(m, false);
        for (const m of value.message_echoes ?? []) add(m, true);
        for (const m of value.standby?.messages ?? []) add(m, false);
        for (const e of value.standby?.message_echoes ?? []) add(fromEcho(e), true, e);
      }
    }
    return items;
  },
});
