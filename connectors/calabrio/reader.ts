/**
 * Bulk Contact Exports of Calabrio ONE: a CSV file with one line for each contact, and beside it the recordings and the
 * transcripts. The day stands before the month there, and each line names its own time zone.
 */
import { Problem, type Captured, type Person } from '../../core/contract.js';
import { columnNames, csvRows, recordOf } from '../../core/csv.js';
import { nothingLost, textOf, textPieces } from '../../core/encoding.js';
import { sha256, stableJson, versionOf } from '../../core/ids.js';
import { defineReader, notStored, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { isTimeZone, readLength, readTime } from '../../core/time.js';
import { rootName, xmlElements } from '../../core/xml.js';
import { asAttachment, asOriginal, baseName, Damaged, loneRecording, MEDIA, notThere, titleOf, turns, unlessDamaged } from '../_shared/recorded.js';

type Row = Readonly<Record<string, string>>;
const TABLE = /\.csv$/i;
const TRANSCRIPT = /\.(json|xml)$/i;
const SCREEN = /(^|[_ .-])screen([_ .-]|$)/i;
/** The folder of an export: "scheduled-Service team-20260302-0615". */
const EXPORT_FOLDER = /(^|\/)(immediate|scheduled)-[^/]*\//i;
/** In a ZIP file the files may stand without that folder. Then a transcript shows only by the number of its contact. */
const NUMBERED = /\d{5}/;
/** What Calabrio writes instead of everything when the contact was recycled. */
const RECYCLED = /^#+$/;
const LARGEST_TRANSCRIPT = 30 * 1024 * 1024;
/** More files than this never belong to one contact. */
const MOST_OF_ONE = 200;

export default defineReader({
  id: 'calabrio',
  name: 'Calabrio ONE: exported contacts',
  endings: ['.csv', '.wav', '.mp3', '.mp4', '.webm', '.json', '.xml'],
  together: true,
  onlyWhenNamed: true,
  whole: (f) => MEDIA.test(f.name),
  beside: (f) => TRANSCRIPT.test(f.name) && NUMBERED.test(baseName(f.name)),
  look(file, start) {
    if (MEDIA.test(file.name)) return { sure: 52, what: 'A recording' };
    if (TABLE.test(file.name)) {
      const head = textOf(start).split(/\r?\n/, 1)[0].toLowerCase();
      return /contact id/.test(head) && /(calling number|contact type|recording type)/.test(head) ? { sure: 96, what: 'Contacts of Calabrio ONE' } : { sure: 0 };
    }
    return TRANSCRIPT.test(file.name) && EXPORT_FOLDER.test(file.name) ? { sure: 60, what: 'A transcript of Calabrio ONE' } : { sure: 0 };
  },
  async *read(ctx, files) {
    const damaged = new Damaged(ctx);
    const parts = files.filter((f) => !TABLE.test(f.name));
    const byNumber = new Map<string, InFile[]>();
    for (const f of parts) {
      for (const n of numbersIn(f)) {
        const there = byNumber.get(n);
        if (there && there.length < MOST_OF_ONE) there.push(f);
        else if (there) continue;
        else byNumber.set(n, [f]);
      }
    }
    const used = new Set<InFile>();

    for (const table of files.filter((f) => TABLE.test(f.name))) {
      let lacking = 0;
      /** Contacts without their sound: are they stored already? */
      const open: Array<{ readonly account: string; readonly sourceId: string }> = [];
      const mine = new Set<InFile>();
      const zones = new Set<string>();
      yield* damaged.skip(table, async function* () {
        for await (const row of rowsOf(table)) {
          const id = row['Contact ID'];
          const own = nearest(table, byNumber.get(id) ?? []);
          const media = own.filter((f) => MEDIA.test(f.name));
          for (const f of own) used.add(f), mine.add(f);
          const zone = row['Time Zone'] ?? '';
          if (zone && !RECYCLED.test(zone) && !isTimeZone(zone) && zones.size < 5) zones.add(zone.slice(0, 40));
          // The picture of a screen is a file of its own, and may come before the sound of the call.
          const lacks = hasSound(row) && (!media.length || (!ctx.final && !/^SCREEN_ONLY$/i.test(row['Contact Type']) && media.every((f) => SCREEN.test(baseName(f.name)))));
          if (lacks && !ctx.final) {
            open.push({ account: ctx.account, sourceId: id });
            if (open.length === 25) lacking += await notStored(ctx, open.splice(0));
            continue;
          }
          const transcripts = own.filter((f) => TRANSCRIPT.test(f.name));
          const said: string[] = [];
          for (const t of transcripts) {
            const words = await wordsOf(t);
            if (words === undefined) damaged.note(t, `The transcript "${baseName(t.name)}" can't be read.`);
            else if (words) said.push(words);
          }
          // A later list may name the contact again without its recording. What is stored stays as it is.
          yield { ...contact(ctx, row, media, transcripts, said.join('\n\n')), unlessStored: lacks };
        }
      });
      lacking += await notStored(ctx, open);
      // Contacts without a recording may be complete: with "Transcriptions Only" and "None" no sound comes at all.
      if (lacking) ctx.wait(table, `The recordings of ${lacking} contacts haven't come yet.`, [...mine]);
      if (zones.size) damaged.note(table, `"${baseName(table.name)}" names a time zone that isn't known here (${[...zones].join(', ')}). The times of these contacts are read in the time zone of this connection, and each contact shows what stood there.`, true);
    }
    for (const f of parts) {
      if (used.has(f)) continue;
      if (!ctx.final) ctx.wait(f, 'The list of contacts for this file hasn\'t come yet.');
      else if (MEDIA.test(f.name)) yield loneRecording(f, ctx.account);
      else if (!EXPORT_FOLDER.test(f.name)) ctx.unused?.(f);
      else {
        const text = await wordsOf(f);
        if (text) yield { sourceId: `transcript ${sha256(await f.bytes(LARGEST_TRANSCRIPT)).slice(0, 40)}`, version: 'transcript', kind: 'file', account: ctx.account, sentAt: f.modified, title: baseName(f.name), text, original: asOriginal(f), extra: { withoutCallDetails: true } };
        else damaged.note(f, `The transcript "${baseName(f.name)}" can't be read.`);
      }
    }
    damaged.tell();
  },
});

/**
 * The numbers in the name of a file that may be the number of its contact. A date and a short number may stand in the
 * name of any file, so they count only if there is no other number.
 */
function numbersIn(f: InFile): Set<string> {
  const all = new Set(baseName(f.name).replace(/\.[a-z0-9]{1,5}$/i, '').match(/\d+/g) ?? []);
  const good = [...all].filter((n) => n.length >= 5 && !/^20\d\d(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(n));
  return good.length ? new Set(good) : all;
}

/** The rows of the table by the names in its first line, piece by piece. */
async function* rowsOf(f: InFile): AsyncGenerator<Row> {
  let names: string[] | undefined;
  let bad = 0;
  const signs = { lost: 0 };
  for await (const row of csvRows(textPieces(await f.stream(), signs))) {
    if (!names) names = columnNames(row);
    else {
      const r = recordOf(names, row);
      if (/^\d+$/.test(r['Contact ID'] ?? '')) yield r;
      else bad += 1;
    }
  }
  if (bad) throw new Problem('format', `${bad} lines of "${baseName(f.name)}" have no Contact ID, so they can't be read.`);
  nothingLost(baseName(f.name), signs);
}

const folderOf = (f: InFile): string => f.name.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
/** Files with this number in their name; the ones in the table's own folder, if there are some. */
function nearest(table: InFile, found: readonly InFile[]): InFile[] {
  const near = found.filter((f) => folderOf(f).startsWith(folderOf(table)));
  return near.length ? near : [...found];
}

const hasSound = (r: Row): boolean => /^(CALL|SCREEN_ONLY)$/i.test(r['Contact Type'] || 'CALL') && !RECYCLED.test(r['Contact Type'] ?? '') && !RECYCLED.test(r['Date'] ?? '');

function contact(ctx: ReadCtx, r: Row, media: readonly InFile[], transcripts: readonly InFile[], said: string): Captured {
  const id = r['Contact ID'];
  const v = (n: string) => (RECYCLED.test(r[n] ?? '') ? '' : (r[n] ?? ''));
  const recycled = Object.entries(r).every(([n, x]) => n === 'Contact ID' || x === '' || RECYCLED.test(x));
  const type = v('Contact Type').toUpperCase() || 'CALL';
  const written = /^(EMAIL|TEXT|CHAT|SMS)$/.test(type);
  const seconds = readLength(v('Call Duration'));
  const zoneKnown = v('Time Zone') !== '' && isTimeZone(v('Time Zone'));
  const zone = zoneKnown ? v('Time Zone') : ctx.timeZone;
  const agent: Person | undefined = [v('First Name'), v('Last Name')].some(Boolean) ? { name: [v('First Name'), v('Last Name')].filter(Boolean).join(' '), ...(v('Agent ID') ? { address: v('Agent ID') } : {}) } : v('Agent ID') ? { address: v('Agent ID') } : undefined;
  const people = (list: string): Person[] => list.split(/[;,]/).map((s) => s.trim()).filter(Boolean).map((address) => ({ address }));
  const [from, to] = [v('From Address') || v('Calling Number'), v('To Address') || v('Called Number')];
  const outside = v('External Party');
  const row = JSON.stringify(r, null, 1);
  const details = { name: 'contact.json', type: 'application/json', data: Buffer.from(row) };
  const [main, ...more] = media;
  const missing = !main && hasSound(r) && !recycled;
  return {
    sourceId: id,
    version: versionOf({ row: sha256(stableJson(r)), files: [...media, ...transcripts].map((f) => `${baseName(f.name)} ${f.size}`).sort() }),
    kind: written ? 'message' : main ? 'recording' : 'call',
    account: ctx.account,
    sender: people(from)[0] ?? (outside ? { address: outside } : undefined),
    recipients: [...people(to), ...(agent ? [agent] : [])],
    ...(v('Date') ? { sentAt: readTime(`${v('Date')} ${v('Time')}`, zone, 'dmy') } : {}),
    title: recycled ? `Contact ${id}, recycled in Calabrio ONE` : v('Subject') || titleOf(NAMES[type] ?? 'Contact', undefined, seconds),
    ...(said ? { text: said } : {}),
    original: main ? asOriginal(main) : { ...details },
    attachments: [...(main ? [details] : []), ...more.map(asAttachment), ...transcripts.map(asAttachment), ...(missing ? [notThere('recording', 'The export of Calabrio ONE held no recording for this contact.')] : [])],
    extra: {
      ...(agent?.name ? { agent: agent.name } : {}),
      ...(v('Team Name') ? { team: v('Team Name') } : {}),
      ...(seconds !== undefined && !written ? { seconds: Math.round(seconds) } : {}),
      ...(v('Associated Call ID') ? { associatedCall: v('Associated Call ID') } : {}),
      ...(v('Time Zone') && !zoneKnown ? { timeZoneNotRead: v('Time Zone').slice(0, 80) } : {}),
      ...(recycled ? { recycled: true } : {}),
    },
  };
}
const NAMES: Readonly<Record<string, string>> = { CALL: 'Call', NON_CALL: 'Contact without a call', SCREEN_ONLY: 'Screen', EMAIL: 'E-mail', TEXT: 'Text', CHAT: 'Chat', SMS: 'Text message' };

const WORDS = /^(text|transcript|transcription|utterance|phrase|sentence|word|content|value)$/i;
const SPEAKER = /^(speaker|party|channel|participant|who)$/i;

/** The words of a transcript. How Calabrio builds it isn't published, so everything that holds words is taken in order. */
const wordsOf = (f: InFile): Promise<string | undefined> => unlessDamaged(f, LARGEST_TRANSCRIPT, (data) => wordsIn(textOf(data), /\.xml$/i.test(f.name)));

async function wordsIn(text: string, xml: boolean): Promise<string> {
  if (xml) {
    const root = rootName(text);
    if (!root) throw new Problem('format', 'no XML');
    let out = '';
    for await (const e of xmlElements(text, [root])) out += e.text;
    return out.replace(/[ \t]+/g, ' ').replace(/ ?\n[\s]*/g, '\n').trim();
  }
  const found: Array<{ who?: string; words?: string }> = [];
  const walk = (v: unknown, who: string | undefined, depth: number): void => {
    if (!v || typeof v !== 'object' || depth > 12) return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, who, depth + 1));
    const o = Object.entries(v);
    const speaker = o.find(([k, x]) => SPEAKER.test(k) && (typeof x === 'string' || typeof x === 'number'));
    const now = speaker ? String(speaker[1]) : who;
    const own = o.filter(([k, x]) => WORDS.test(k) && typeof x === 'string') as Array<[string, string]>;
    if (own.length) found.push({ who: now, words: own[0][1] });
    // With the words of a whole turn at hand, the single words below it would say everything twice.
    else for (const [, x] of o) walk(x, now, depth + 1);
  };
  walk(JSON.parse(text), undefined, 0);
  return turns(found);
}
