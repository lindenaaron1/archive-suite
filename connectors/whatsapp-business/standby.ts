/**
 * Messages that another program, or Meta's own assistant, sends from the same number. Meta tells a program that only
 * listens what was handed over for sending, which has another form than a message that comes in.
 */
import type { Said } from './index.js';

type Parts = Readonly<Record<string, any>>;

/** What was handed over for sending. `to` is a telephone number or a group, `recipient` the number of a user. */
export interface Sent {
  readonly type?: string;
  readonly to?: string;
  readonly recipient?: string;
  readonly recipient_type?: string;
  readonly context?: { readonly message_id?: string };
  readonly [part: string]: unknown;
}
export interface Echo {
  readonly id: string;
  readonly timestamp: string;
  readonly message: Sent;
  /** The whole template, with gaps such as {{1}}. */
  readonly template?: { readonly name?: string; readonly components?: readonly Parts[] };
}

const lines = (all: readonly unknown[]): string => all.filter((x) => typeof x === 'string' && x).join('\n');
const FILES = ['image', 'video', 'document'];

/** A telephone number may be written with signs: "+1 (555) 555-0111". */
const plain = (to?: string): string | undefined => (to && /^\+?[\d\s().-]+$/.test(to) ? to.replace(/\D/g, '') : to);

const valueOf = (p: Parts): string => String(p.text ?? p.currency?.fallback_value ?? p.date_time?.fallback_value ?? '');

/** The words of a template, with what was put into its gaps. */
function filled(sent: Parts, whole: Echo['template']): string {
  const given = (sent.components ?? []) as readonly Parts[];
  const parts = whole?.components ?? [];
  // Without the whole template, its name and what was put in are all there is.
  if (!parts.length) return lines([sent.name, ...given.flatMap((c) => (c.parameters ?? []).map(valueOf))]);
  const fill = (words: unknown, values: readonly Parts[]): string =>
    String(words ?? '').replace(/\{\{\s*(\w+)\s*\}\}/g, (gap, name: string) => {
      const p = values.find((v) => v.parameter_name === name) ?? values[Number(name) - 1];
      return (p && valueOf(p)) || gap;
    });
  return lines(parts.flatMap((c) => {
    const type = String(c.type ?? '').toLowerCase();
    if (type === 'buttons') return (c.buttons ?? []).map((b: Parts) => b.text);
    return fill(c.text, given.find((g) => String(g.type).toLowerCase() === type)?.parameters ?? []);
  }));
}

/** The words of a message with buttons, a list or a form. */
export const choiceWords = (part?: Parts): string | undefined =>
  part ? lines([part.header?.text, part.body?.text, part.footer?.text, part.action?.button, ...(part.action?.buttons ?? []).map((b: Parts) => b.reply?.title), part.action?.parameters?.flow_cta, part.action?.parameters?.display_text]) : undefined;

/** The same message in the form in which Meta tells of those that were written in the app. */
export function fromEcho({ id, timestamp, message: m, template }: Echo): Said & { readonly id: string; readonly timestamp: string } {
  const type = m.type ?? 'text';
  const part = m[type] as Parts | undefined;
  const header = type === 'template' ? ((part?.components ?? []) as readonly Parts[]).find((c) => String(c.type).toLowerCase() === 'header')?.parameters?.[0] : type === 'interactive' ? part?.header : undefined;
  const file = header && FILES.includes(header.type) ? { type: header.type as string, ...(header[header.type] as Parts) } : undefined;
  return {
    id,
    timestamp,
    type,
    ...(m.recipient_type === 'group' ? { group_id: m.to } : { to: plain(m.to), to_user_id: m.recipient }),
    ...(m.context?.message_id ? { context: { id: m.context.message_id } } : {}),
    [type]: type === 'template' ? { body: filled(part ?? {}, template) } : part,
    ...(file ? { file } : {}),
  };
}
