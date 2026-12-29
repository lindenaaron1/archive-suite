/**
 * Chats in XML files whose form isn't published, such as the daily files of ICE Chat. The reader finds the messages by
 * the names of their fields. If it guesses wrong, the person says which field is what.
 */
import { Problem, type Captured } from '../../core/contract.js';
import { nothingLost, textOf } from '../../core/encoding.js';
import { numberer, type Target } from '../../core/readers/_mapping.js';
import { defineReader, type InFile, type Mapping } from '../../core/readers/_reader.js';
import { mappingFor, MESSAGE_TARGETS, messagesOf, orderFrom } from '../../core/readers/_records.js';
import { baseName } from '../_shared/recorded.js';
import { rowOf, surveyXml, xmlRecords, type Survey } from '../_shared/xml-records.js';
import { xmlOriginal } from '../_shared/xml-text.js';

const MORE: Readonly<Record<string, readonly string[]>> = {
  sentAt: ['datetimeutc', 'timeutc', 'utctime', 'senttime', 'sendtime', 'sentdate', 'messagedatetime', 'eventtime'],
  from: ['senderemail', 'senderid', 'senderaddress', 'fromuser', 'fromemail', 'loginname'],
  to: ['recipientemail', 'receiver', 'receivers', 'touser', 'toemail'],
  text: ['messagecontent', 'chatmessage', 'msg', 'msgtext', 'plaintext'],
  conversation: ['chatid', 'roomid', 'roomname', 'chatroom', 'conversationname', 'sessionid'],
};
/** No number of a message: nobody says whether such a number stands for one message or for a whole chat. */
const TARGETS: readonly Target[] = MESSAGE_TARGETS.filter((t) => t.id !== 'id').map((t) => ({ ...t, names: [...t.names, ...(MORE[t.id] ?? [])] }));
const NUMBER = ' number';

const survey = async (f: InFile): Promise<Survey> => {
  const s = await surveyXml(f, TARGETS);
  if (!s) throw new Problem('format', `No messages were found in "${baseName(f.name)}".`);
  return s;
};

export default defineReader({
  id: 'ice-chat',
  name: 'Chats in XML (ICE Chat and others)',
  endings: ['.xml'],
  targets: TARGETS.map(({ id, label, needed }) => ({ id, label, needed })),
  async look(file, start) {
    if (!/\.xml$/i.test(file.name) && !/^\s*<\?xml/.test(textOf(start.subarray(0, 100)))) return { sure: 0 };
    const s = await surveyXml({ size: start.length, random: { size: start.length, read: async (a, b) => start.subarray(a, b) } }, TARGETS);
    return s && s.guess.sentAt && s.guess.text && s.guess.from ? { sure: 58, what: 'A chat in XML' } : { sure: 15, what: 'XML' };
  },
  async columns(file) {
    const s = await survey(file);
    return { columns: s.columns, guess: { columns: s.guess }, sample: s.rows.slice(0, 5).map((r) => s.columns.map((c) => (r[c] ?? '').slice(0, 200))) };
  },
  async *read(ctx, files) {
    for (const f of files) {
      const s = await survey(f);
      const chosen = mappingFor(ctx, s.columns, TARGETS, f.name, { guess: s.guess });
      const signs = { lost: 0 };
      const mapping: Mapping = { ...chosen, columns: { ...chosen.columns, id: NUMBER } };
      const order = orderFrom(mapping, s.rows.map((r) => r[mapping.columns.sentAt] ?? ''));
      const number = numberer();
      let n = 0;
      try {
        for await (const { e, row } of xmlRecords(await f.stream(), s.name, signs)) {
          n += 1;
          // Made from the message itself and its chat: who else came into the chat may differ from file to file.
          const id = number({ own: rowOf(e), chat: row[mapping.columns.conversation] ?? '' });
          yield* messagesOf(ctx, [{ record: { ...row, [NUMBER]: id }, original: xmlOriginal(e) }], mapping, order) as Iterable<Captured>;
        }
      } catch (err) {
        if (err instanceof Problem && err.kind === 'format') throw new Problem('format', `"${baseName(f.name)}" is damaged or not complete. Its first ${n} messages are read.`);
        throw err;
      }
      nothingLost(baseName(f.name), signs);
    }
  },
});
