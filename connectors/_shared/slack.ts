/** Messages of Slack, the same way for its interface, its webhook and its export files. */
import type { Captured, Person } from '../../core/contract.js';
import { versionOf } from '../../core/ids.js';

export interface SlackFile {
  readonly id?: string;
  readonly name?: string | null;
  readonly title?: string;
  readonly mimetype?: string;
  readonly mode?: string;
  readonly is_external?: boolean;
  /** "check_file_info": a file of a shared channel. The rest of it has to be asked for. */
  readonly file_access?: string;
  readonly url_private?: string;
  readonly url_private_download?: string;
}
export interface SlackMessage {
  readonly type?: string;
  readonly subtype?: string;
  readonly ts: string;
  readonly thread_ts?: string;
  readonly user?: string;
  readonly username?: string;
  readonly bot_id?: string;
  readonly bot_profile?: { readonly name?: string };
  readonly user_profile?: { readonly real_name?: string };
  readonly text?: string;
  readonly files?: readonly SlackFile[];
  readonly attachments?: ReadonlyArray<{ readonly fallback?: string; readonly pretext?: string; readonly title?: string; readonly text?: string; readonly from_url?: string }>;
  readonly blocks?: readonly unknown[];
  readonly edited?: { readonly user?: string; readonly ts?: string };
  readonly reply_count?: number;
  readonly latest_reply?: string;
}
export interface SlackChannel {
  readonly id: string;
  readonly name?: string;
  readonly is_im?: boolean;
  readonly is_mpim?: boolean;
  readonly is_private?: boolean;
  readonly is_member?: boolean;
  /** The other person of a direct message. */
  readonly user?: string;
  readonly members?: readonly string[];
}
export interface SlackUser {
  readonly id: string;
  readonly name?: string;
  readonly profile?: { readonly real_name?: string; readonly display_name?: string; readonly email?: string };
}

export type Names = ReadonlyMap<string, Person>;
export const nameOf = (u: SlackUser): Person => ({ name: u.profile?.real_name || u.profile?.display_name || u.name || u.id, address: u.profile?.email?.toLowerCase() || u.id });
export const timeOf = (ts: string): string => new Date(Math.round(Number(ts) * 1000)).toISOString();

/** `<@U1>`, `<#C1|garden>`, `<https://x|here>` and `&amp;` as a person reads them. */
export function slackText(text: string, names: Names): string {
  return text
    .replace(/<([^<>]+)>/g, (_all, inside: string) => {
      const [what, label] = inside.split('|');
      if (what.startsWith('@')) return `@${names.get(what.slice(1))?.name ?? label ?? what.slice(1)}`;
      if (what.startsWith('#')) return `#${label ?? what.slice(1)}`;
      if (what.startsWith('!')) return `@${label ?? what.slice(1).replace(/^subteam\^/, '')}`;
      return label && label !== what.replace(/^mailto:/, '') ? `${label} (${what})` : what.replace(/^mailto:/, '');
    })
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

/** Apps often put their words only into blocks or attachments. */
function words(m: SlackMessage): string {
  const out = m.text ? [m.text] : [];
  if (!m.text && m.blocks) {
    const look = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(look);
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) k === 'text' && typeof x === 'string' ? out.push(x) : look(x);
    };
    look(m.blocks);
  }
  // A preview of a link comes later by itself and is no change of the message.
  for (const a of m.attachments ?? []) if (!a.from_url) out.push(...[a.pretext, a.title, a.text ?? a.fallback].filter((t): t is string => Boolean(t)));
  return out.join('\n');
}

export function chatName(c: SlackChannel, names: Names): string {
  if (c.is_im) return `Direct message with ${names.get(c.user ?? '')?.name ?? c.user ?? 'somebody'}`;
  if (c.is_mpim && c.members?.length) return c.members.map((m) => names.get(m)?.name ?? m).join(', ');
  return c.name ? (c.is_mpim ? c.name : `#${c.name}`) : c.id;
}

/** A message without its files; undefined for a place where a message was. */
export function slackItem(m: SlackMessage, o: { readonly account: string; readonly channel: SlackChannel; readonly names: Names }): Captured | undefined {
  if (m.subtype === 'tombstone' || !m.ts) return undefined;
  const { channel, names } = o;
  const text = slackText(words(m), names);
  const sender: Person | undefined = (m.user && names.get(m.user)) || (m.username || m.bot_profile?.name || m.user_profile?.real_name ? { name: m.username ?? m.bot_profile?.name ?? m.user_profile?.real_name, address: m.user ?? m.bot_id } : m.user || m.bot_id ? { address: m.user ?? m.bot_id } : undefined);
  const others = channel.is_im ? [channel.user] : channel.is_mpim ? channel.members : undefined;
  const name = chatName(channel, names);
  return {
    account: o.account,
    sourceId: `${channel.id}/${m.ts}`,
    version: versionOf({ text, files: (m.files ?? []).filter((f) => f.mode !== 'tombstone').map((f) => f.id ?? '') }),
    kind: 'message',
    sender,
    recipients: others ? others.filter((u): u is string => Boolean(u) && u !== m.user).map((u) => names.get(u) ?? { address: u }) : [{ name }],
    sentAt: timeOf(m.ts),
    versionAt: timeOf(m.edited?.ts ?? m.ts),
    conversation: { id: channel.id, name },
    title: name,
    text,
    // Links in an export carry a key for the files; it isn't kept.
    original: { name: 'message.json', type: 'application/json', data: JSON.stringify(m).replace(/([?&])t=xox[\w-]+/g, '$1t=left-out') },
    extra: { ...(m.thread_ts && m.thread_ts !== m.ts ? { answerTo: m.thread_ts } : {}), ...(m.subtype ? { type: m.subtype } : {}), ...(m.edited?.ts ? { changedAt: timeOf(m.edited.ts) } : {}) },
  };
}
