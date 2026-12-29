/**
 * Messages of LSEG Messenger, as its User Message Feed hands them to a firm's own program: one JSON object for each
 * message. The program only has to write them into a file, one after the other.
 */
import { type Captured, type Json } from '../../core/contract.js';
import { nothingLost, textOf } from '../../core/encoding.js';
import { versionOf } from '../../core/ids.js';
import { directionOf } from '../../core/readers/_mapping.js';
import { defineReader, type ReadCtx } from '../../core/readers/_reader.js';
import { htmlToText } from '../../core/text.js';
import { readTime } from '../../core/time.js';
import { jsonObjects } from '../../core/readers/_json-objects.js';
import { baseName, notThere } from '../_shared/recorded.js';

interface FeedMessage {
  readonly eventType?: string;
  readonly eventData?: {
    readonly chatRoomId?: string;
    readonly userUuid?: string;
    readonly messageId?: string;
    readonly createAt?: string;
    readonly messageType?: string;
    readonly message?: string;
    readonly attachments?: ReadonlyArray<{ readonly attachmentReference?: string; readonly attachmentType?: string; readonly attachmentName?: string }>;
    readonly isBot?: boolean;
    readonly blastMessage?: boolean;
    readonly blastId?: string;
    readonly command?: Json;
    readonly replyTargetMessageId?: string;
  };
  readonly additionalData?: { readonly chatRoomName?: string; readonly userId?: string };
}

export default defineReader({
  id: 'lseg-messenger',
  name: 'LSEG Messenger: User Message Feed',
  endings: ['.json', '.jsonl', '.ndjson', '.log', '.txt'],
  look(file, start) {
    const s = textOf(start);
    return /"eventData"/.test(s) && /"chatRoomId"/.test(s) && /"messageId"/.test(s) ? { sure: 92, what: 'Messages of LSEG Messenger' } : { sure: 0 };
  },
  async *read(ctx, files) {
    for (const f of files) {
      const signs = { lost: 0 };
      for await (const o of jsonObjects(await f.stream(), baseName(f.name), signs)) {
        const item = messageOf(ctx, o as FeedMessage);
        if (item) yield item;
      }
      nothingLost(baseName(f.name), signs);
    }
  },
});

function messageOf(ctx: ReadCtx, o: FeedMessage): Captured | undefined {
  const m = o.eventData;
  if (!m?.messageId) return undefined;
  const address = o.additionalData?.userId || m.userUuid;
  const sender = address ? { address } : undefined;
  const files = (m.attachments ?? []).map((a) => a.attachmentName || a.attachmentReference || 'file');
  const text = /html/i.test(m.messageType ?? '') ? htmlToText(m.message ?? '') : (m.message ?? '');
  return {
    sourceId: m.messageId,
    // The feed brings a message once for each person it watches. Only what was said decides whether it is the same.
    version: versionOf({ text: m.message ?? '', files }),
    kind: 'message',
    account: ctx.account,
    sender,
    recipients: [],
    sentAt: readTime(m.createAt ?? '', 'UTC'),
    ...(m.chatRoomId ? { conversation: { id: m.chatRoomId, ...(o.additionalData?.chatRoomName ? { name: o.additionalData.chatRoomName } : {}) } } : {}),
    direction: directionOf('', sender ? [sender] : [], [], ctx.own),
    text,
    original: { name: 'message.json', type: 'application/json', data: JSON.stringify(o) },
    attachments: files.map((name) => notThere(name, 'LSEG\'s feed names the file but doesn\'t bring it.')),
    extra: {
      ...(m.isBot ? { bot: true } : {}),
      ...(m.blastMessage ? { sentToMany: true } : {}),
      ...(m.replyTargetMessageId ? { replyTo: m.replyTargetMessageId } : {}),
    },
  };
}
