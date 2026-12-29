/**
 * Call detail records of Cisco Unified Communications Manager. The files have no ending: cdr_StandAloneCluster_01_202603021404_1.
 * The first line holds the names of the fields, the second one their types, then comes one line for each leg of a call.
 * Times are seconds since 1970. The files that begin with cmr_ hold numbers about the sound and no calls; they are kept whole.
 */
import { Problem, type Captured, type Person } from '../../core/contract.js';
import { columnNames, parseCsv } from '../../core/csv.js';
import { nothingLost, textOf, textPieces } from '../../core/encoding.js';
import { sha256, versionOf } from '../../core/ids.js';
import { directionOf } from '../../core/readers/_mapping.js';
import { defineReader, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { baseName, titleOf } from '../_shared/recorded.js';

const isCdr = (f: InFile) => /^cdr_/i.test(baseName(f.name));
const isCmr = (f: InFile) => /^cmr_/i.test(baseName(f.name));
const TYPE = /^(INTEGER|VARCHAR\s*\(\d+\)|UNIQUEIDENTIFIER|BIGINT|SMALLINT|TINYINT|CHAR\s*\(\d+\)|)$/i;
const NEEDED = ['globalCallID_callId', 'dateTimeOrigination', 'callingPartyNumber'];

export default defineReader({
  id: 'cisco-cucm',
  name: 'Calls of Cisco Unified Communications Manager (CDR files)',
  endings: [],
  // Each call keeps its own line with the names of the fields, so the file isn't needed besides.
  whole: isCdr,
  look(file, start) {
    const head = (textOf(start).split(/\r?\n/, 1)[0] ?? '').toLowerCase();
    if (!head.includes('cdrrecordtype') || !head.includes('globalcallid_callid')) return { sure: 0 };
    return isCmr(file) || !head.includes('datetimeorigination') ? { sure: 90, what: 'Sound quality of calls (Cisco)' } : { sure: 96, what: 'Calls of Cisco Unified Communications Manager' };
  },
  async *read(ctx, files) {
    for (const f of files) {
      let names: string[] | undefined;
      let head = '';
      let bad = 0;
      const signs = { lost: 0 };
      for await (const raw of linesOf(f, signs)) {
        const row = parseCsv(raw, ',')[0];
        const values = row?.values ?? [];
        if (!names) {
          names = row ? columnNames(row) : [];
          head = raw;
          const lacking = NEEDED.filter((n) => !names!.some((x) => x.toLowerCase() === n.toLowerCase()));
          if (lacking.length === NEEDED.length || (isCmr(f) && lacking.length)) return; // no calls in it
          if (lacking.length) throw new Problem('format', `"${baseName(f.name)}" lacks the fields ${lacking.join(', ')}.`);
          continue;
        }
        if (values.every((v) => TYPE.test(v.trim()))) continue;
        // A line that was cut off has too few values. Two lines in one have too many.
        if (values.length < names.length || values.slice(names.length).some((v) => v)) {
          bad += 1;
          continue;
        }
        const r = new Map(names.map((n, i) => [n.toLowerCase(), (values[i] ?? '').trim()]));
        // Cut in the last value, a quote never closes.
        if ((raw.match(/"/g) ?? []).length % 2 || !/^\d+$/.test(r.get('globalcallid_callid') ?? '')) bad += 1;
        // 1 is a call. A list that holds both kinds has 2 for the lines about the sound.
        else if (r.get('cdrrecordtype') !== '2') yield leg(ctx, r, `${head}\n${raw}\n`, raw);
      }
      if (!names) throw new Problem('format', `"${baseName(f.name)}" is empty.`);
      if (bad) throw new Problem('format', `${bad} lines of "${baseName(f.name)}" are damaged or not complete.`);
      nothingLost(baseName(f.name), signs);
    }
  },
});

/** Each call is one line, whatever stands in it: so a damaged line never takes the next one with it. */
async function* linesOf(f: InFile, signs: { lost: number }): AsyncGenerator<string> {
  let open = '';
  for await (const piece of textPieces(await f.stream(), signs)) {
    const lines = piece.split('\n');
    // Only the new piece is looked through, however long the open line is already.
    lines[0] = open + lines[0];
    open = lines.pop()!;
    for (const l of lines) if (l.trim()) yield l.replace(/\r$/, '');
    if (open.length > LONGEST_LINE) throw new Problem('format', `"${baseName(f.name)}" is damaged: one of its lines doesn't end.`);
  }
  if (open.trim()) yield open.replace(/\r$/, '');
}
const LONGEST_LINE = 4 * 1024 * 1024;

/** Reasons of Q.850, as far as they say something to a person. 0 on both sides: the call went on elsewhere. */
const CAUSES: Readonly<Record<string, string>> = {
  1: 'number not in use', 3: 'no way to the number', 17: 'busy', 18: 'no answer', 19: 'no answer', 20: 'not reachable', 21: 'refused', 22: 'number changed', 27: 'not reachable', 28: 'wrong number', 34: 'no line free', 38: 'network fault', 41: 'network fault', 42: 'network too busy', 47: 'no line free',
};

function leg(ctx: ReadCtx, r: ReadonlyMap<string, string>, original: string, raw: string): Captured {
  const v = (n: string) => r.get(n.toLowerCase()) ?? '';
  const when = (n: string) => (Number(v(n)) > 0 ? new Date(Number(v(n)) * 1000).toISOString() : undefined);
  const start = when('dateTimeOrigination');
  const answered = when('dateTimeConnect');
  const seconds = Number(v('duration')) || 0;
  const caller: Person | undefined = v('callingPartyNumber') ? { address: v('callingPartyNumber'), ...(v('callingPartyUnicodeLoginUserID') ? { name: v('callingPartyUnicodeLoginUserID') } : {}) } : v('origDeviceName') ? { name: v('origDeviceName') } : undefined;
  const [dialled, reached] = [v('originalCalledPartyNumber'), v('finalCalledPartyNumber')];
  const recipients: Person[] = [
    ...(reached || dialled ? [{ address: reached || dialled, ...(v('finalCalledPartyUnicodeLoginUserID') ? { name: v('finalCalledPartyUnicodeLoginUserID') } : {}) }] : []),
    ...(dialled && reached && dialled !== reached ? [{ address: dialled }] : []),
  ];
  const cluster = v('globalCallId_ClusterID') || 'cluster';
  // The numbers of the calls begin again after a restart, so the day belongs to it.
  const call = [cluster, v('globalCallID_callManagerId'), v('globalCallID_callId'), (start ?? '').slice(0, 10)].join('-');
  const cause = answered ? undefined : CAUSES[v('origCause_value')] ?? CAUSES[v('destCause_value')] ?? 'not answered';
  const direction = directionOf('', caller ? [caller] : [], recipients, ctx.own);
  return {
    sourceId: v('pkid') || `${call}-${v('origLegCallIdentifier')}-${v('destLegIdentifier') || v('destLegCallIdentifier')}-${sha256(raw).slice(0, 12)}`,
    version: versionOf({ line: raw }),
    kind: 'call',
    account: cluster === 'cluster' ? ctx.account : cluster,
    sender: caller,
    recipients,
    sentAt: start,
    conversation: { id: call },
    direction,
    title: titleOf('Call', direction, seconds, cause),
    original: { name: 'call.csv', type: 'text/csv', data: original },
    extra: {
      seconds,
      answered: Boolean(answered),
      ...(v('origDeviceName') ? { fromDevice: v('origDeviceName') } : {}),
      ...(v('destDeviceName') ? { toDevice: v('destDeviceName') } : {}),
      ...(v('lastRedirectDn') && v('lastRedirectDn') !== reached ? { redirectedBy: v('lastRedirectDn') } : {}),
    },
  };
}
