/**
 * The model connector. It talks to a made-up service (service.ts), which the tests and the local mode run on this
 * computer. Copy this folder, then read connectors/README.md.
 */
import { defineConnector, Problem, type Captured, type Checked, type Ctx, type Person, type Received } from '../../core/contract.js';
import { walkTime } from '../../core/paging.js';
import { bodyJson, checkHmac, checkTime } from '../../core/webhook.js';

interface Message {
  id: string;
  revision: number;
  from: Person;
  to: Person[];
  topic: string;
  text: string;
  sentAt: string;
  changedAt: string;
  deletedAt?: string;
  files: Array<{ id: string; name: string; type: string }>;
}

/** Calls with the address and the key already in them. */
const service = (ctx: Ctx) => ctx.http.with({ base: ctx.field('address'), auth: { bearer: ctx.field('key') } });

function toItem(ctx: Ctx, workspace: string, m: Message): Captured {
  const base = { sourceId: m.id, account: workspace, conversation: { id: m.topic, name: m.topic }, original: { name: 'message.json', type: 'application/json', data: JSON.stringify(m) } };
  if (m.deletedAt) return { ...base, kind: 'deletion', sentAt: m.deletedAt, title: m.topic };
  return {
    ...base,
    version: String(m.revision),
    kind: 'message',
    sender: m.from,
    recipients: m.to,
    sentAt: m.sentAt,
    direction: m.from.address?.endsWith('@example.com') ? 'out' : 'in',
    title: m.topic,
    text: m.text,
    attachments: m.files.map((f) => ({ name: f.name, type: f.type, data: () => service(ctx).bytes(`/files/${f.id}`) })),
  };
}

export default defineConnector({
  id: 'example',
  name: 'Made-up Messages',
  group: 'chat',
  fields: [
    { id: 'address', label: 'Address of the service', kind: 'text', start: 'https://messages.example.com', help: 'The window in which you typed npm run local shows the address of the made-up service.' },
    { id: 'key', label: 'Key', kind: 'secret', example: 'made-up-key-1234' },
  ],
  setup: [
    { text: 'Open the settings of Made-up Messages and choose Keys.', link: { label: 'Settings', url: 'https://messages.example.com/settings' } },
    { text: 'Press New key, choose Read only, and copy the key into the box below.' },
    { text: 'To get new messages at once, add this address under Webhooks.', copy: 'webhook-address' },
    { text: 'Use this key for the webhook.', copy: 'webhook-key' },
  ],

  async test(ctx) {
    const me = await service(ctx).json<{ workspace: string; messages: number }>('/me');
    return { ok: true, message: `Works. This key can read ${me.messages} messages.`, found: [me.workspace] };
  },

  async *pull(ctx, cursor) {
    const http = service(ctx);
    const { workspace } = await http.json<{ workspace: string }>('/me');
    yield* walkTime<Message>(ctx, cursor, {
      page: async ({ from, to, next }) => {
        const r = await http.json<{ messages: Message[]; next?: string }>('/messages', { query: { from, to, page: next } });
        return { items: r.messages, next: r.next };
      },
      each: (m) => toItem(ctx, workspace, m),
    });
  },

  // At the door, within seconds: only the proof that the request is genuine, and the answer to the service's own test
  // of the address. Nothing is read or fetched here.
  check(ctx, request): Checked {
    checkTime(request.headers['x-messages-time'], ctx.now());
    checkHmac({ key: ctx.webhookKey, signed: Buffer.concat([Buffer.from(`${request.headers['x-messages-time']}:`), request.body]), signature: request.headers['x-messages-signature'], prefix: 'v1=' });
    const challenge = bodyJson<{ challenge?: string }>(request)?.challenge;
    return challenge ? { reply: { status: 200, body: challenge }, skip: true } : {};
  },

  // Later, in a run of the connection, with the time of a run. It may come minutes or days after the request, and
  // twice: so no look at the time stamp here.
  async receive(ctx, request): Promise<Received> {
    const body = bodyJson<{ workspace: string; messages?: Message[] }>(request);
    if (!body?.workspace || !Array.isArray(body.messages)) throw new Problem('format', 'This is not a list of messages.');
    return { items: body.messages.map((m) => toItem(ctx, body.workspace, m)) };
  },
});
