/**
 * Recordings of any phone system: audio files with their call details beside them, as CSV, JSON or XML. Either one table
 * for many calls with the name of the audio file in a column, or one small file for each call with the same name as the
 * audio. The person says once which column is which.
 */
import { columnNames, csvRows, parseCsv, recordOf } from '../csv.js';
import { Problem, type Captured } from '../contract.js';
import { nothingLost, textOf, textPieces, TextReader } from '../encoding.js';
import { sha256, stableJson } from '../ids.js';
import { typeOfName } from '../text.js';
import { readLength, readTime, type DateOrder } from '../time.js';
import { rootName, xmlElements, type XmlElement } from '../xml.js';
import { at, directionOf, guessColumns, paths, peopleOf, pick, type Target } from './_mapping.js';
import { defineReader, fileFault, notStored, type InFile, type Mapping, type ReadCtx } from './_reader.js';
import { COLUMNS, mappingFor, orderFrom, short, unclearColumns } from './_records.js';
import { recordLots } from './json.js';

export const CALL_TARGETS: readonly Target[] = [
  { id: 'start', label: 'Start of the call', needed: true, names: ['start', 'starttime', 'startdate', 'callstart', 'calldate', 'calltime', 'calldatetime', 'callstarttime', 'startedat', 'datetime', 'timestamp', 'begin', 'begintime', 'date', 'time', 'recordingstart'] },
  { id: 'caller', label: 'Caller', names: ['caller', 'from', 'callingnumber', 'callingparty', 'ani', 'callerid', 'src', 'source', 'fromnumber', 'callernumber', 'callingpartynumber', 'localparty'] },
  { id: 'callerName', label: 'Name of the caller', names: ['callername', 'fromname', 'agentname', 'agent', 'user', 'username'] },
  { id: 'called', label: 'Called number', names: ['called', 'to', 'callednumber', 'calledparty', 'dnis', 'dst', 'destination', 'tonumber', 'dialednumber', 'calledpartynumber', 'finalcalledpartynumber', 'remoteparty'] },
  { id: 'calledName', label: 'Name of the called person', names: ['calledname', 'toname'] },
  { id: 'length', label: 'Length', names: ['length', 'duration', 'seconds', 'durationseconds', 'callduration', 'billsec', 'talktime'] },
  { id: 'file', label: 'Name of the audio file', names: ['file', 'filename', 'recordingfile', 'audiofile', 'recording', 'audio', 'path', 'wavfile', 'filepath'] },
  { id: 'direction', label: 'Incoming or outgoing', names: ['direction', 'calldirection', 'type', 'calltype'] },
  { id: 'id', label: 'Number of the call', names: ['id', 'callid', 'recordingid', 'uniqueid', 'sessionid', 'guid', 'contactid'] },
];

const AUDIO = /\.(wav|mp3|m4a|aac|ogg|opus|amr|flac|wma|gsm|mp4|webm|au|vox|g729|spx)$/i;
const DETAILS = /\.(csv|json|xml|txt)$/i;
const base = (name: string) => (name.split(/[/\\]/).pop() ?? name).toLowerCase();
const stem = (name: string) => base(name).replace(/\.[a-z0-9]{1,5}$/, '');

type Rec = Record<string, unknown>;

function flat(e: XmlElement): Rec {
  const out: Rec = { ...e.attributes };
  for (const c of e.children) {
    const v = c.children.length || Object.keys(c.attributes).length ? { ...flat(c), ...(c.children.length ? {} : { value: c.text.trim() }) } : c.text.trim();
    out[c.name] = out[c.name] === undefined ? v : typeof out[c.name] === 'string' && typeof v === 'string' ? `${out[c.name] as string}, ${v}` : out[c.name];
  }
  return out;
}

const isXml = (file: InFile, start: string) => /\.xml$/i.test(file.name) || /^\s*<\?xml/.test(start);
/** An XML file is read whole: which element is a call can be told only then. */
const XML_WHOLE = 30 * 1024 * 1024;

/** The records of a details file, whatever its format, up to five hundred at a time. */
export async function* detailLots(file: InFile, signs: { lost: number; table?: boolean } = { lost: 0 }): AsyncGenerator<Rec[]> {
  if (/\.json$/i.test(file.name)) return yield* recordLots(file, signs);
  if (isXml(file, textOf(await file.random.read(0, Math.min(file.size, 400))))) {
    const r = new TextReader();
    const text = r.push(await file.bytes(XML_WHOLE)) + r.end();
    signs.lost = r.lost;
    const root = rootName(text);
    if (!root) throw new Problem('format', `"${short(file.name)}" is not an XML file.`);
    for await (const e of xmlElements(text, [root])) {
      // <calls><call/><call/></calls>: the repeated element is the record; else the whole file is one.
      const seen = new Map<string, { n: number; filled: boolean }>();
      for (const c of e.children) {
        const s = seen.get(c.name) ?? { n: 0, filled: true };
        s.n += 1;
        s.filled &&= c.children.length > 0 || Object.keys(c.attributes).length > 0;
        seen.set(c.name, s);
      }
      const many = [...seen].find(([, s]) => s.n > 1 && s.filled)?.[0];
      const only = e.children.length === 1 && e.children[0].children.length ? e.children[0] : undefined;
      yield many ? e.children.filter((c) => c.name === many).map(flat) : [flat(only ?? e)];
    }
    return;
  }
  signs.table = true;
  let names: string[] | undefined;
  let lot: Rec[] = [];
  for await (const row of csvRows(textPieces(await file.stream(), signs))) {
    if (!names) names = columnNames(row);
    else if (lot.push(recordOf(names, row)) === 500) {
      yield lot;
      lot = [];
    }
  }
  if (lot.length) yield lot;
}

/** What the columns, keys or tags at the start of a file are called. Words in a message say nothing about its kind. */
function headingsOf(file: InFile, start: string): string[] {
  if (/\.json$/i.test(file.name)) return /^\s*[[{]/.test(start) ? [...start.matchAll(/"((?:[^"\\]|\\.){1,60})"\s*:/g)].map((m) => m[1]) : [];
  if (isXml(file, start)) return [...start.matchAll(/<([A-Za-z_][^\s<>/]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)/g)].flatMap((m) => [m[1], ...[...m[2].matchAll(/([\w:.-]+)\s*=\s*(?:"[^"]*"|'[^']*')/g)].map((a) => a[1])]);
  const [head, row] = parseCsv(start);
  // A text with a comma in it is no table. In a table the next line has as many values.
  return head && head.values.length > 2 && (!row || row.values.length === head.values.length || start.length > 60_000) ? columnNames(head) : [];
}

/** Which of the chosen columns a list has to have. One call alone may leave out one of its two parties, but never both. */
function mustHave(ctx: ReadCtx, columns: readonly string[], records: number, table: boolean): 'all' | readonly string[] {
  if (table) return 'all';
  if (records > 1) return ['file', ...PARTIES];
  return PARTIES.some((t) => columns.includes(ctx.mapping?.columns[t] ?? '')) ? [] : PARTIES;
}
const PARTIES = ['caller', 'called'];

const columnsOf = (records: readonly Rec[]) => [...new Set(records.slice(0, 50).flatMap((r) => paths(r)))];

export default defineReader({
  id: 'recordings',
  name: 'Recordings with call details',
  endings: ['.wav', '.mp3', '.m4a', '.ogg', '.csv', '.json', '.xml'],
  targets: CALL_TARGETS.map(({ id, label, needed }) => ({ id, label, needed })),
  whole: (f) => AUDIO.test(f.name),
  together: true,
  onlyWhenNamed: true,
  look(file, start) {
    if (AUDIO.test(file.name)) return { sure: 55, what: 'A recording' };
    if (!DETAILS.test(file.name)) return { sure: 0 };
    const names = headingsOf(file, textOf(start));
    const s = names.join(' | ').toLowerCase().replace(/[_-]+/g, ' ');
    const calls = /(recording ?file|call(er|ed|ing|ee)|duration|billsec|dnis|\bani\b)/.test(s) && /(start|date|time)/.test(s);
    return calls ? { sure: 65, what: 'Call details' } : { sure: names.length ? 20 : 0, what: 'A list' };
  },
  async columns(file) {
    if (AUDIO.test(file.name)) throw new Problem('format', 'Choose the file with the call details (CSV, JSON or XML), not the audio.');
    let records: Rec[] = [];
    for await (const lot of detailLots(file)) {
      records = lot;
      break;
    }
    const columns = columnsOf(records);
    return { columns, guess: { columns: guessColumns(columns, CALL_TARGETS) }, sample: records.slice(0, 5).map((r) => columns.map((c) => String(at(r, c) ?? '').slice(0, 200))) };
  },
  async *read(ctx, files) {
    const audio = files.filter((f) => AUDIO.test(f.name));
    const byName = new Map(audio.map((f) => [base(f.name), f]));
    const byStem = new Map(audio.map((f) => [stem(f.name), f]));
    const used = new Set<InFile>();
    const unclear = [...(ctx.unclear ?? [])];
    for (const d of files) {
      if (AUDIO.test(d.name) || !DETAILS.test(d.name)) continue;
      const mine = new Set<InFile>();
      const signs: { lost: number; table?: boolean } = { lost: 0 };
      let lacking = 0;
      let mapping: Mapping | undefined;
      let order: DateOrder = 'mdy';
      try {
        let one = false;
        for await (const records of detailLots(d, signs)) {
          if (!mapping) {
            const columns = columnsOf(records);
            mapping = mappingFor(ctx, columns, CALL_TARGETS, d.name, { must: mustHave(ctx, columns, records.length, signs.table === true) });
            order = orderFrom(mapping, records.map((r) => pick(r, mapping!, 'start')));
            one = records.length === 1;
            // Audio is there, and nothing says which call it belongs to: the person can say it.
            if (!one && !mapping.columns.file && audio.length && !ctx.final && mapping !== ctx.mapping) throw unclearColumns(d.name, ['Name of the audio file']);
          }
          const alone: Captured[] = [];
          for (const r of records) {
            const named = pick(r, mapping, 'file');
            if (!one && !named && saysNothing(ctx, r, mapping, order)) continue;
            const f = (named ? (byName.get(base(named)) ?? byStem.get(stem(named))) : undefined) ?? (one ? byStem.get(stem(d.name)) : undefined);
            const item = call(ctx, r, mapping, order, f, d, one);
            if (f) {
              used.add(f);
              mine.add(f);
              yield item;
            } else if (mapping.columns.file && !named && !one) yield item; // the table itself says that there is no recording
            else alone.push(item);
          }
          // Long lists name calls of many days. Most of them are stored with their recording already.
          if (ctx.final) for (const c of alone) yield { ...c, unlessStored: true };
          else lacking += await notStored(ctx, alone);
        }
        nothingLost(short(d.name), signs);
      } catch (err) {
        // A damaged details file is kept as it is; the files behind it are read all the same.
        fileFault(ctx, d, err);
        if (err instanceof Problem && err.more.code === COLUMNS) unclear.push(d);
      }
      if (lacking) ctx.wait(d, `The audio of ${lacking} calls hasn't come yet.`, [...mine]);
    }
    for (const f of audio) {
      if (used.has(f)) continue;
      // When it was recorded nobody says. The day the file was changed can be the day it was copied.
      if (!ctx.final) ctx.wait(f, unclear.length ? 'It isn\'t clear yet which call this is.' : 'The call details haven\'t come yet.', unclear);
      else yield { sourceId: `${base(f.name)} ${f.size}`, version: 'recording', kind: 'recording', account: ctx.account, title: short(f.name), original: audioOf(f), extra: { withoutCallDetails: true, ...(f.modified ? { fileChanged: f.modified } : {}) } };
    }
  },
});

/** A line without a party, a recording or a time is no call. The list itself is kept with it. */
const saysNothing = (ctx: ReadCtx, r: Rec, m: Mapping, order: DateOrder): boolean =>
  ['caller', 'callerName', 'called', 'calledName'].every((t) => !pick(r, m, t)) && readTime(pick(r, m, 'start'), m.timeZone ?? ctx.timeZone, order) === undefined;

const audioOf = (f: InFile): Captured['original'] => ({ name: short(f.name), type: f.type ?? typeOfName(f.name), data: async () => f.stream() });

function call(ctx: { account: string; own: readonly string[]; timeZone: string }, r: Rec, mapping: Mapping, order: DateOrder, f: InFile | undefined, details: InFile, one: boolean): Captured {
  const from = peopleOf(pick(r, mapping, 'caller'), pick(r, mapping, 'callerName'));
  const to = peopleOf(pick(r, mapping, 'called'), pick(r, mapping, 'calledName'));
  const length = readLength(pick(r, mapping, 'length'));
  // The same number with and without the audio, so that a call never stands there twice.
  const id = pick(r, mapping, 'id') || sha256(stableJson(one ? { of: stem(details.name), ...r } : r)).slice(0, 40);
  const text = JSON.stringify(r, null, 1);
  return {
    sourceId: id,
    version: f ? 'recording' : 'details',
    kind: f ? 'recording' : 'call',
    account: ctx.account,
    sender: from[0],
    recipients: to,
    sentAt: readTime(pick(r, mapping, 'start'), mapping.timeZone ?? ctx.timeZone, order),
    direction: directionOf(pick(r, mapping, 'direction'), from, to, ctx.own),
    title: f ? short(f.name) : `Call ${id}`,
    original: f ? audioOf(f) : { name: 'call details.json', type: 'application/json', data: text },
    attachments: f ? [{ name: 'call details.json', type: 'application/json', data: Buffer.from(text) }] : [],
    extra: { ...(length !== undefined ? { seconds: Math.round(length) } : {}), detailsFrom: short(details.name), ...(f ? {} : { withoutAudio: true }) },
  };
}
