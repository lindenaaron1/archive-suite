/** FreePBX (Asterisk) in your own house: recordings of calls by SFTP, and the call list if the PBX writes it into a file. */
import { defineConnector, Problem, type Captured, type Ctx, type Cursor, type Json, type Person } from '../../core/contract.js';
import { csvDelimiter, CsvReader } from '../../core/csv.js';
import { versionOf } from '../../core/ids.js';
import { openSftp, type RemoteFile, type RemoteFolder, type SftpLogin } from '../../core/sftp.js';
import { typeOfName } from '../../core/text.js';
import { callTitle, faultOf, phone, withCalls, type Calls, type Missing, type Part } from '../_shared/calls.js';
import { isFull, Pbx, type Opened } from './pbx.js';

const DAY = 86_400_000;
/** A file that changed so recently may be a call that is still going on. */
const STILL = 5 * 60_000;
/** So many days are looked through completely once a day. Between, only files that changed since the last look. */
const WEEK = 7;
/** So long older ones go on before new ones are looked for again. */
const PAUSE = 10 * 60_000;
/** With more folders than this that can't be read, the right is missing as a whole. Then nothing is passed over. */
const MOST_SKIPPED = 400;
const TOO_MANY = 'More than 20,000 files in one folder can\'t be listed. Let the PBX put its recordings into a folder for each day, as FreePBX does by itself, or move the older ones into folders of their own.';
/** Before it there was no FreePBX. */
const FIRST = '2004-01-01';
const SOUND = /\.(wav|wav49|mp3|ogg|opus|gsm|g722|g729|ulaw|alaw|sln|sln16|au|m4a|flac)$/i;
const LISTS = /\.(csv|tsv|txt)$/i;

interface Place {
  /** Everything that changed before this time is copied. */
  seen?: string;
  /** The look that is going on: when it began, and the days it goes through. */
  look?: { began: string; days: string[] };
  /** The day on which the whole week was last compared. */
  week?: string;
  /** Days, months or years that couldn't be read, and why. They are tried again once a day. */
  skipped?: Record<string, 'right' | 'full'>;
  /** The next older day; "flat" for the files outside the folders of days. Missing: finished. */
  older?: string;
  /** Inside one folder: the last file that is done. */
  at?: { folder: string; name: string };
  /** The last call list that is done, and the rows of the next one. */
  list?: string;
  row?: { list: string; done: number };
  /** Call lists that couldn't be read to their end, and so many rows of each are done. They are tried again in each run. */
  left?: Record<string, number>;
}

export type Open = (login: SftpLogin, ctx: Ctx) => Promise<RemoteFolder>;

async function pbxOf(ctx: Ctx, open: Open): Promise<Pbx> {
  if (!ctx.field('password') && !ctx.field('sshKey')) throw new Problem('setup', 'Give a password or an SSH key.');
  const host = ctx.field('host');
  const pbx = new Pbx(ctx.field('folder'), async () => {
    const [knownHost, key, mark] = ((await ctx.keep.get('server-key')) ?? '').split(' ');
    const same = knownHost === host;
    // "Yes" is good for one new key, not for every later one.
    const yes = ctx.field('newKey') === 'yes';
    const take = !same || (yes && mark !== TAKEN);
    if (same && mark === TAKEN && !yes) await ctx.keep.set('server-key', `${host} ${key}`);
    let server: RemoteFolder;
    try {
      server = await open({ host, port: Number(ctx.field('port')) || 22, user: ctx.field('user'), password: ctx.field('password'), privateKey: ctx.field('sshKey'), passphrase: ctx.field('sshPassphrase'), serverKey: take ? undefined : key }, ctx);
    } catch (err) {
      if (err instanceof Problem && err.kind === 'key' && /another key/.test(err.message)) throw new Problem('key', 'The PBX shows another key than on the first visit. Ask the person who looks after it if it was set up anew. Only then choose "Yes" at "Take the new key of the PBX" in this connection.' + (yes ? ' It stands at "Yes" from an earlier time: choose "No", save and press Test, and then choose "Yes" again.' : ''));
      throw err;
    }
    if (take) await ctx.keep.set('server-key', [host, server.serverKey, ...(yes ? [TAKEN] : [])].join(' '));
    return server;
  });
  await pbx.open();
  return pbx;
}

const TAKEN = 'taken';
const dayOf = (t: number): string => new Date(t).toISOString().slice(0, 10);
const folderOf = (day: string): string => (day === 'flat' ? '' : day.replaceAll('-', '/'));
const before = (day: string): string => dayOf(Date.parse(day) - DAY);

export const freepbx = (open: Open) =>
  defineConnector({
    id: 'freepbx',
    name: 'FreePBX',
    group: 'voice',
    fields: [
      { id: 'host', label: 'Address of the PBX', kind: 'text', example: 'pbx.example.com', check: (v) => (/^[a-z0-9.:-]+$/i.test(v) ? undefined : 'Only the name or the address, such as pbx.example.com.') },
      { id: 'port', label: 'Port for SFTP', kind: 'number', start: '22' },
      { id: 'user', label: 'User name', kind: 'text', example: 'archive' },
      { id: 'sshKey', label: 'SSH private key', kind: 'secret-file', optional: true, help: 'Better than a password.' },
      { id: 'sshPassphrase', label: 'Passphrase of the SSH key', kind: 'secret', optional: true },
      { id: 'password', label: 'Password', kind: 'secret', optional: true, help: 'Leave it empty if you use an SSH key.' },
      { id: 'newKey', label: 'Take the new key of the PBX', kind: 'yes-no', start: 'no', optional: true, help: 'Leave it at "No". Choose "Yes" only if the archive says that the PBX shows another key, and you know why: the PBX was set up anew, for example. It is good for one new key.' },
      { id: 'folder', label: 'Folder of the recordings', kind: 'text', start: '/var/spool/asterisk/monitor', help: 'If it was changed: Settings, Advanced Settings, "Override Call Recording Location".' },
      { id: 'calls', label: 'Folder of the call lists', kind: 'text', optional: true, example: '/var/spool/asterisk/call-lists', help: 'With it, calls without a recording are copied too. Step 4 shows how the PBX writes the lists.' },
    ],
    setup: [
      { text: 'Ask the person who looks after your PBX to do steps 2 to 4. The PBX has to be reachable by SFTP from where the archive runs. If the archive runs in AWS and your PBX can\'t be reached from the internet, choose "Any phone system: recordings" instead, and let the PBX send its files.' },
      { text: 'On the PBX, make a user named archive with an SSH key. Give it the right to read the recordings: setfacl -R -m u:archive:rX -m d:u:archive:rX /var/spool/asterisk/monitor' },
      { text: 'Take the command line away from this user, so that it can only fetch files. Add these three lines at the end of /etc/ssh/sshd_config, and restart the SSH server: "Match User archive", "ForceCommand internal-sftp", "AllowTcpForwarding no".' },
      {
        text: 'If you want the call list too: make the folder /var/spool/asterisk/call-lists, and let the user archive read it. Make the file /etc/cron.daily/archive-call-list, which runs once a day as root, and make it executable (chmod 755). Its first line is #!/bin/sh and its second line is: mysql asteriskcdrdb -B -e "SELECT * FROM cdr WHERE calldate >= CURDATE() - INTERVAL 2 DAY" > /var/spool/asterisk/call-lists/calls-$(date +%F).csv. For older calls, open Reports, CDR Reports. Set the start to the first day of your PBX, write 100000 at "Result Limit" (it stands at 100), tick "CSV File" and search. One file holds at most 100,000 calls: with more, make a file for each year or month. Put the files into the same folder.',
        link: { label: 'Asterisk: what a call record holds', url: 'https://docs.asterisk.org/Configuration/Reporting/Call-Detail-Records-CDR/CDR-Specification/' },
      },
      { text: 'Fill in the fields, press Test, then Save.' },
    ],

    async test(ctx) {
      const pbx = await pbxOf(ctx, open);
      try {
        const root = await pbx.list('').catch((err: unknown) => {
          throw isFull(err) ? new Problem('setup', TOO_MANY) : err;
        });
        if (!root) throw new Problem('setup', `The folder "${ctx.field('folder')}" can't be opened.`);
        const now = ctx.now().getTime();
        let n = root.filter((f) => SOUND.test(f.name) && now - Date.parse(f.modified ?? '') < WEEK * DAY).length;
        for (let i = 0; i <= WEEK; i++) n += (await pbx.list(folderOf(dayOf(now - i * DAY))))?.filter((f) => SOUND.test(f.name)).length ?? 0;
        let lists = '';
        if (ctx.field('calls')) {
          const all = await pbx.list(ctx.field('calls'));
          if (!all) throw new Problem('setup', `The folder "${ctx.field('calls')}" can't be opened.`);
          const last = all.filter((f) => LISTS.test(f.name)).sort((a, b) => (order(a) < order(b) ? 1 : -1))[0];
          if (last) for await (const _row of rowsOf(await pbx.read(last), last.name)) break;
          lists = last ? ` The call list "${last.name}" can be read.` : ' There is no call list yet.';
        }
        return { ok: true, message: `${n ? `Works. The PBX has ${n} recordings of the last ${WEEK} days.` : `The folder opens, but it holds no recording of the last ${WEEK} days. Check that calls are recorded, and that the user may read the folders in it.`}${lists}` };
      } finally {
        pbx.close();
      }
    },

    async *pull(ctx, cursor) {
      const pbx = await pbxOf(ctx, open);
      try {
        yield* withCalls(ctx, cursor, {
          probe: () => pbx.list(''),
          walk: (kit, at) => walk(ctx, pbx, kit, structuredClone(at ?? {}) as Place),
          async again(file, kit) {
            const folder = pbx.folderOf(file);
            const { files, bad } = await pbx.filesOf(folder);
            const f = files.find((x) => x.path === file);
            // A folder that is closed says nothing about the files in it.
            if (!f && bad) throw new Problem('permission', `The folder "${folder || ctx.field('folder')}" can't be read at the moment.`);
            if (!f) throw new Problem('gone', 'This file is no longer on the PBX.');
            return LISTS.test(f.name) ? wrongList(kit, pbx, f) : recording(kit, pbx, f, 0);
          },
        });
      } finally {
        pbx.close();
      }
    },
  });

export default freepbx((login) => openSftp(login));

async function* walk(ctx: Ctx, pbx: Pbx, kit: Calls, s: Place): AsyncGenerator<Captured | Cursor> {
  const now = ctx.now().getTime();
  const since = ctx.since ? Date.parse(ctx.since) : 0;
  const place = (done = false): Cursor => ({ cursor: JSON.parse(JSON.stringify(s)) as Json, ...(done ? { done } : {}) });

  /** What stands behind a day, a month or a year. What can't be read is remembered. */
  const look = async (key: string, sure = true): Promise<Opened> => {
    const r = await pbx.filesOf(folderOf(key), sure);
    const mark = key || 'flat';
    if (r.bad) {
      s.skipped = { ...s.skipped, [mark]: r.bad };
      if (Object.keys(s.skipped).length > MOST_SKIPPED) throw new Problem('permission', `The user of the archive can't read the folders in "${ctx.field('folder')}" (step 2).`);
    } else if (s.skipped?.[mark] && key) {
      delete s.skipped[mark];
      if (!Object.keys(s.skipped).length) s.skipped = undefined;
    }
    return r;
  };

  /** The files of one folder in the order of their names, with a place to go on from every few files. */
  async function* folder(name: string, files: readonly RemoteFile[], from: number): AsyncGenerator<Captured | Cursor> {
    let [count, bytes] = [0, 0];
    for (const f of files) {
      const changed = Date.parse(f.modified ?? '') || 0;
      if (!SOUND.test(f.name) || changed < from || (s.at?.folder === name && f.name <= s.at.name)) continue;
      if (now - changed < STILL && changed <= now + STILL) continue;
      const item = await recording(kit, pbx, f, since);
      if (!item) continue;
      yield item;
      s.at = { folder: name, name: f.name };
      count += 1;
      bytes += f.size;
      if (count % 10 === 0 || bytes > 50_000_000) {
        bytes = 0;
        yield place();
      }
    }
    s.at = undefined;
  }

  // What is new. The date on the PBX can be a day ahead of the date here, or a day behind.
  const today = dayOf(now);
  s.older ??= s.seen || s.look ? undefined : dayOf(now - (WEEK + 1) * DAY);
  // The last run looked a moment ago, and older ones are still open. A call list that was begun goes first.
  const goOn = !s.look && !s.row && s.older !== undefined && s.seen !== undefined && now - Date.parse(s.seen) < PAUSE;
  if (!s.look && !goOn) {
    const days = s.week === today && s.seen ? Math.ceil((now - Date.parse(s.seen)) / DAY) + 1 : Math.max(WEEK, s.seen ? Math.ceil((now - Date.parse(s.seen)) / DAY) + 1 : 0);
    s.look = { began: new Date(now).toISOString(), days: [...(s.week === today ? [] : Object.keys(s.skipped ?? {})), '', ...Array.from({ length: days + 2 }, (_x, i) => dayOf(now + (1 - i) * DAY)).reverse()] };
  }
  const whole = s.week !== today || !s.seen;
  let savedAt = now;
  while (s.look?.days.length) {
    const day = s.look.days[0];
    // The folder of today comes with the first call of the day.
    const opened = await look(day, day !== '' && day < before(today));
    const inside = day.length === 4 ? 12 : day.length === 7 ? new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5)), 0)).getUTCDate() : 0;
    if (inside && opened.there) {
      // A month or a year that couldn't be read before. Now one after the other of what is in it.
      s.look.days.splice(0, 1, ...Array.from({ length: inside }, (_x, i) => `${day}-${String(i + 1).padStart(2, '0')}`).filter((d) => d <= today));
      yield place();
      continue;
    }
    const { files } = opened;
    const changed = s.seen ? Date.parse(s.seen) - 3_600_000 : now - (WEEK + 1) * DAY;
    if (!inside) yield* folder(day, files, day && whole ? 0 : changed);
    s.look.days.shift();
    // Days without calls don't each need a saved place.
    if (files.length || ctx.now().getTime() - savedAt > 10_000) {
      yield place();
      savedAt = ctx.now().getTime();
    }
  }
  if (s.look) {
    s.seen = s.look.began;
    s.look = undefined;
    if (whole) s.week = today;
    yield place();
  }

  if (ctx.field('calls') && !goOn) {
    const fault = faultOf(ctx, () => pbx.list(''));
    const lists = await pbx.list(ctx.field('calls'));
    if (!lists) ctx.problemWith('Call lists', new Problem('setup', `The folder "${ctx.field('calls')}" with the call lists can't be opened. The recordings are copied.`));
    const ready = (lists ?? []).filter((x) => LISTS.test(x.name) && now - Date.parse(x.modified ?? '') > 60_000).sort((a, b) => (order(a) < order(b) ? -1 : 1));
    const left = new Map(Object.entries(s.left ?? {}).filter(([mark]) => !lists || ready.some((f) => order(f) === mark)));
    for (const f of ready) {
      const mark = order(f);
      if (s.list && mark <= s.list && !left.has(mark)) continue;
      const skip = s.row?.list === mark ? s.row.done : (left.get(mark) ?? 0);
      let n = 0;
      left.delete(mark);
      try {
        for await (const record of rowsOf(await pbx.read(f), f.name)) {
          if (++n <= skip) continue;
          const c = callOf(record);
          if (since && Date.parse(c.sentAt ?? '') < since) continue;
          yield c;
          if (n % 500 === 0) {
            s.row = { list: mark, done: n };
            yield place();
          }
        }
      } catch (err) {
        // Throws what concerns the whole PBX.
        const p = await fault(err);
        ctx.problemWith('Call lists', p.kind === 'service' ? new Problem('service', `The call list "${f.name}" can't be read to its end. It is tried again by itself. ${p.message}`, p.more) : p);
        if (p.kind !== 'format') {
          // Only this one can't be read. With too many of them the archive waits here, so that none is passed over.
          if (left.size >= MOST_SKIPPED) break;
          left.set(mark, Math.max(skip, n));
        } else {
          // Said once. The file itself is kept, so nothing is lost.
          const item = await wrongList(kit, pbx, f);
          if (item) yield item;
        }
      }
      if (!s.list || mark > s.list) s.list = mark;
      if (s.row?.list === mark) s.row = undefined;
      s.left = left.size ? Object.fromEntries(left) : undefined;
      yield place();
    }
  }

  // Older ones, day by day back to the first year.
  const earliest = since ? dayOf(since - DAY) : FIRST;
  const years = new Map<string, boolean>();
  const months = new Map<string, boolean>();
  while (s.older && s.older !== 'flat') {
    const day = s.older;
    const [y, m] = day.split('-');
    if (day < earliest) {
      s.older = 'flat';
      break;
    }
    const month = `${y}/${m}`;
    if (!years.has(y)) years.set(y, (await look(y)).there);
    if (years.get(y) && !months.has(month)) months.set(month, (await look(`${y}-${m}`)).there);
    if (!years.get(y)) s.older = before(`${y}-01-01`);
    else if (!months.get(month)) s.older = before(`${y}-${m}-01`);
    else {
      yield* folder(day, (await look(day)).files, 0);
      s.older = before(day);
    }
    yield place();
  }
  if (s.older) {
    yield* folder('flat', (await look('flat')).files, 0);
    s.older = undefined;
  }
  const why = (bad: 'right' | 'full') => {
    const keys = Object.entries(s.skipped ?? {}).filter(([, b]) => b === bad).map(([k]) => (k === 'flat' ? ctx.field('folder') : folderOf(k.slice(0, bad === 'right' ? 7 : 10))));
    const all = [...new Set(keys)].sort().reverse();
    return all.slice(0, 5).join(', ') + (all.length > 5 ? ` and ${all.length - 5} more` : '');
  };
  const [closed, full] = [why('right'), why('full')];
  if (closed) ctx.problemWith('Folders that can\'t be read', new Problem('permission', `The user of the archive can't read everything in these folders of the PBX: ${closed}. Give it the right to read everything in "${ctx.field('folder')}" (step 2). They are tried again once a day.`));
  if (full) ctx.problemWith('Folders with too many files', new Problem('setup', `These folders aren't copied: ${full}. ${TOO_MANY}`));
  yield place(true);
}

const order = (f: RemoteFile): string => `${f.modified ?? ''} ${f.name}`;

/** Asterisk's own number of a call begins with the second in which it started: "1772442000.42", also "pbx1-1772442000.42". */
function startOf(uniqueid: string): string | undefined {
  const s = /(?:^|-)(\d{9,10})\.\d+$/.exec(uniqueid)?.[1];
  return s && new Date(Number(s) * 1000).toISOString();
}

const KINDS: Readonly<Record<string, string>> = { q: 'Queue', rg: 'Ring group', conf: 'Conference', page: 'Paging', parking: 'Parked call', parked: 'Parked call' };

/**
 * "out-15555550123-101-20260302-090000-1772442000.42.wav": the kind of call, to, from, the time on the PBX, the number of the
 * call. The name of a conference begins with its number twice, the name of a paging with its number and the caller:
 * "8000-8000-always-20260302-090000-1772442000.42.wav".
 */
export function readName(file: string): { readonly way: string; readonly to: string; readonly from: string; readonly uniqueid: string } | undefined {
  const m = /^([a-z]+)-(.*)-([^-]*)-\d{8}-\d{6}-((?:.+-)?\d{9,10}\.\d+)\.\w+$/i.exec(file);
  if (m) return { way: m[1].toLowerCase(), to: m[2], from: m[3], uniqueid: m[4] };
  const many = /^(\d+)-([^-]*)-[^-]*-\d{8}-\d{6}-((?:.+-)?\d{9,10}\.\d+)\.\w+$/.exec(file);
  if (!many) return undefined;
  const conference = many[1] === many[2];
  return { way: conference ? 'conf' : 'page', to: many[1], from: conference ? '' : many[2], uniqueid: many[3] };
}

/** A call list in a form the archive doesn't know, kept as it is. */
const wrongList = (kit: Calls, pbx: Pbx, f: RemoteFile): Promise<Captured | undefined> =>
  kit.item(
    {
      account: 'call lists',
      sourceId: `list ${f.name}`,
      kind: 'file',
      sentAt: f.modified,
      title: `A call list that can't be read: ${f.name}`,
      original: { name: 'list.json', type: 'application/json', data: JSON.stringify({ path: f.path, size: f.size, modified: f.modified }) },
    },
    { modified: f.modified },
    [{ name: f.name, type: 'text/plain', key: String(f.size), open: () => pbx.read(f) }],
    f.modified,
    f.path,
  );

async function recording(kit: Calls, pbx: Pbx, f: RemoteFile, since: number): Promise<Captured | undefined> {
  const n = readName(f.name);
  const sentAt = (n && startOf(n.uniqueid)) ?? startOf(f.name.replace(/\.\w+$/, '')) ?? f.modified;
  if (since && Date.parse(sentAt ?? '') < since) return undefined;
  const direction = n?.way === 'in' ? 'in' : n?.way === 'out' ? 'out' : n?.way === 'exten' ? 'internal' : undefined;
  const what = direction || !n ? callTitle(direction) : `${KINDS[n.way] ?? 'Call'} ${n.to}`.trim();
  const person = (number: string | undefined): Person[] => (number && number !== 'unknown' ? [{ address: phone(number) }] : []);
  const part: Part | Missing = f.size ? { name: f.name, type: typeOfName(f.name), key: String(f.size), open: () => pbx.read(f) } : { name: f.name, reason: 'The file on the PBX is empty.' };
  return kit.item(
    {
      account: (n && (n.way === 'out' ? n.from : n.to)) || 'recordings',
      sourceId: `recording ${f.name}`,
      kind: 'recording',
      sender: person(n?.from)[0],
      recipients: person(n?.to),
      sentAt,
      ...(n ? { conversation: { id: n.uniqueid } } : {}),
      direction,
      title: `Recording: ${what}`,
      original: { name: 'recording.json', type: 'application/json', data: JSON.stringify({ path: f.path, size: f.size, modified: f.modified }) },
    },
    {},
    [part],
    sentAt,
    f.path,
  );
}

type Row = Readonly<Record<string, string>>;

/** The rows of a call list, piece by piece: CSV as FreePBX writes it, or columns with tabs as MySQL writes them. */
async function* rowsOf(data: AsyncIterable<Uint8Array>, name: string): AsyncGenerator<Row> {
  const text = new TextDecoder();
  let start: string | undefined = '';
  let names: string[] | undefined;
  let split: { push(t: string): Iterable<{ readonly values: readonly string[] }>; end(): Iterable<{ readonly values: readonly string[] }> } = new CsvReader();
  const records = function* (rows: Iterable<{ readonly values: readonly string[] }>) {
    for (const { values } of rows) {
      if (!names) {
        names = values.map((v) => v.trim().toLowerCase());
        if (!names.includes('uniqueid') || !names.includes('calldate')) throw new Problem('format', `"${name}" isn't a call list of FreePBX: its first line has no columns "calldate" and "uniqueid".`);
      } else yield Object.fromEntries(names.map((n, i) => [n, !values[i] || values[i] === 'NULL' ? '' : values[i].trim()]));
    }
  };
  const push = (t: string, last: boolean) => {
    if (start !== undefined) {
      start += t;
      if (!start.includes('\n') && !last && start.length < 100_000) return [];
      split = csvDelimiter(start) === '\t' ? new Tabs() : new CsvReader(csvDelimiter(start));
      [t, start] = [start, undefined];
    }
    return [...records(split.push(t)), ...(last ? records(split.end()) : [])];
  };
  for await (const piece of data) yield* push(text.decode(piece, { stream: true }), false);
  yield* push(text.decode(), true);
  if (!names) throw new Problem('format', `The call list "${name}" is empty.`);
}

/** `mysql -B`: a tab between columns, no quotes, and \t, \n and \\ inside of a value. */
class Tabs {
  private rest = '';
  *push(t: string): Generator<{ readonly values: string[] }> {
    const lines = (this.rest + t).split('\n');
    this.rest = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) yield { values: line.replace(/\r$/, '').split('\t').map((v) => v.replace(/\\([tn\\0])/g, (_m, c: string) => ({ t: '\t', n: '\n', '\\': '\\' })[c] ?? '')) };
  }
  end(): Iterable<{ readonly values: string[] }> {
    return this.push('\n');
  }
}

function callOf(r: Row): Captured {
  const named = readName(r.recordingfile ?? '');
  const inside = /^from-internal/.test(r.dcontext ?? '');
  const direction = r.did || named?.way === 'in' ? 'in' : named?.way === 'exten' || (inside && /^\*?\d{1,6}$/.test(r.dst ?? '')) ? 'internal' : named?.way === 'out' || inside ? 'out' : undefined;
  const clid = /^"?([^"<]*)"?\s*(?:<([^>]*)>)?$/.exec(r.clid ?? '');
  const callerName = r.cnam || clid?.[1]?.trim();
  const callerNumber = r.src || r.cnum || clid?.[2];
  /** "PJSIP/101-0000002a" is the phone that rang. */
  const rang = /^(?:PJSIP|SIP|IAX2|SCCP|Local)\/(\d{2,7})[-@]/i.exec(r.dstchannel ?? '')?.[1];
  const to = r.dst && !/^[a-z]$/i.test(r.dst) ? r.dst : r.did || rang;
  const seconds = Number(r.billsec) || 0;
  const person = (name: string | undefined, number: string | undefined): Person => ({ ...(name && name !== number ? { name } : {}), ...(number ? { address: phone(number) } : {}) });
  return {
    account: (direction === 'in' ? rang || r.did : r.cnum || r.src) || to || 'unknown',
    sourceId: `call ${r.uniqueid ? [r.uniqueid, r.linkedid !== r.uniqueid ? r.linkedid : '', r.sequence || r.dstchannel].filter(Boolean).join(' ') : versionOf(r)}`,
    version: versionOf([r.dst, r.duration, r.billsec, r.disposition, r.recordingfile, r.userfield]),
    kind: 'call',
    sender: person(callerName, callerNumber),
    recipients: to ? [person(r.dst_cnam, to)] : [],
    sentAt: startOf(r.uniqueid ?? ''),
    conversation: { id: r.linkedid || r.uniqueid || versionOf(r) },
    direction,
    title: callTitle(direction, seconds, r.disposition === 'ANSWERED' ? undefined : r.disposition?.toLowerCase()),
    original: { name: 'call.json', type: 'application/json', data: JSON.stringify(r) },
    extra: { seconds, rang: Number(r.duration) - seconds || 0, ...(r.disposition ? { result: r.disposition.toLowerCase() } : {}), ...(rang ? { phone: rang } : {}), ...(r.recordingfile ? { recording: r.recordingfile.split('/').pop()! } : {}) },
  };
}
