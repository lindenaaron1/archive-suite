/** Files, notes and links of Citrix ShareFile, with all versions. Folders that didn't change are passed over, and once a day all are read. */
import { defineConnector, Problem, type Captured, type Ctx, type Cursor, type Json, type SignIn } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { sha256 } from '../../core/ids.js';
import { accessToken } from '../../core/oauth.js';
import { typeOfName } from '../../core/text.js';
import { checkHost, ownHost } from '../../core/careful/address.js';
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { TOO_LARGE } from '../../core/http.js';
import { bytesOf, WALK_BYTES } from '../../core/place.js';
import { oneFile } from '../_shared/calls.js';

interface Entry {
  readonly 'odata.type'?: string;
  readonly 'odata.metadata'?: string;
  /** One version of a file. */
  readonly Id: string;
  /** The file through all its versions. */
  readonly StreamID?: string;
  readonly Name?: string;
  readonly FileName?: string;
  readonly Description?: string;
  readonly CreationDate?: string;
  readonly ProgenyEditDate?: string;
  readonly CreatorFirstName?: string;
  readonly CreatorLastName?: string;
  readonly CreatorNameShort?: string;
  readonly FileSizeBytes?: number;
  readonly FileCount?: number;
  readonly SemanticPath?: string;
  readonly HasMultipleVersions?: boolean;
  readonly HasRemoteChildren?: boolean;
  readonly Uri?: string;
}
interface Feed {
  readonly value?: readonly Entry[];
  readonly 'odata.count'?: number;
}
interface Open {
  id: string;
  /** Its time of change, as short letters. */
  mark?: string;
  /** So many entries of it are done. */
  skip?: number;
  /** It was deleted, and its files with it. */
  gone?: true;
}
/** A folder that couldn't be read. */
interface Failed extends Open {
  /** So often in a row, and the round in which that was the last time. */
  tries: number;
  round: string;
  /** Because of a missing right, which costs one request to find out. */
  right?: true;
}
interface State {
  /** Folder: its time of change when it was read last, and the round "a" or "b" of all folders. */
  seen: Record<string, string>;
  round: 'a' | 'b';
  /** When the round before began. Missing during the first one. */
  last?: string;
  /** When all folders were read last. */
  whole?: string;
  run?: { began: string; whole?: true; open: Open[]; second?: true };
  /** Folders that couldn't be read. A new round takes them up again, never a run that only goes on. */
  again?: Failed[];
}

const ADDRESS = { end: ['.sharefile.com', '.sharefile.eu'], example: 'garden.sharefile.com' };
/** Each new file is a request of its own, and a place is saved after every page. */
const PAGE = 100;
const DAY = 86_400_000;
/** So much of the saved place the folders may take, at 22 bytes each. Others are read each time. */
const FOLDERS = 240_000;
const FOLDER = 22;
/** The folders of the round, the failed ones and all the rest have to fit beside them. */
const ROOM = WALK_BYTES - 10_000;
/** After so many failures in a row a folder is tried once a day only. */
const TRIES = 3;
const MOST_FAILED = 300;

const short = (s: string) => sha256(s).slice(0, 8);
const host = (ctx: Pick<Ctx, 'field'>) => ownHost(ctx.field('address'), ADDRESS);

function signIn(field: (id: string) => string): SignIn {
  const own = ownHost(field('address'), ADDRESS);
  return { authorizeUrl: `https://secure${own.slice(own.lastIndexOf('.sharefile.'))}/oauth/authorize`, tokenUrl: `https://${own}/oauth/token`, scopes: [], clientId: 'clientId', clientSecret: 'clientSecret', proofKey: false };
}

const connect = (ctx: Ctx): Http =>
  ctx.http.with({
    base: `https://${host(ctx).replace('.sharefile.', '.sf-api.')}/sf/v3`,
    auth: accessToken(ctx, { signIn: signIn((id) => ctx.field(id)), name: 'ShareFile' }),
    explain: ({ status }) => (status === 403 ? new Problem('permission', 'ShareFile doesn\'t let the person who signed in open this. Give this person the right to view and download it, or sign in as an administrator.', { status }) : undefined),
  });

const kindOf = (x: Entry): string => {
  const named = /Models\.(\w+)/.exec(`${x['odata.type'] ?? ''} ${x['odata.metadata'] ?? ''}`)?.[1];
  if (named && named !== 'Item') return named;
  return x.FileCount !== undefined ? 'Folder' : x.Uri !== undefined ? 'Link' : 'File';
};

const at = (id: string) => `/Items(${encodeURIComponent(id)})`;
const children = (http: Http, id: string, skip = 0, deleted = false) => http.json<Feed>(`${at(id)}/Children`, { query: { includeDeleted: deleted, $top: PAGE, $skip: skip || undefined } });
/** What was deleted in a folder. ShareFile doesn't say whether this list has pages: it is asked on until nothing new comes. */
async function* deletedIn(http: Http, id: string): AsyncGenerator<Entry> {
  const had = new Set<string>();
  for (let skip = 0; ; ) {
    const r = await http.json<Feed>(`${at(id)}/DeletedChildren`, { query: { $top: PAGE, $skip: skip || undefined } });
    const fresh = (r.value ?? []).filter((x) => !had.has(x.Id));
    for (const x of fresh) had.add(x.Id);
    yield* fresh;
    if (!fresh.length || lastPage(r, skip)) return;
    skip += r.value!.length;
  }
}
const lastPage = (r: Feed, skip: number): boolean => !r.value?.length || (r['odata.count'] !== undefined && skip + r.value.length >= r['odata.count']);

export default defineConnector({
  id: 'sharefile',
  name: 'ShareFile',
  group: 'web',
  everyMinutes: 60,
  quietDays: 30,
  signIn,
  fields: [
    { id: 'address', label: 'Address of your ShareFile', kind: 'text', help: 'What you see in the browser when you use ShareFile.', example: 'garden.sharefile.com', check: checkHost(ADDRESS) },
    { id: 'clientId', label: 'Client ID', kind: 'text', help: 'From step 2.' },
    { id: 'clientSecret', label: 'Client secret', kind: 'secret', help: 'From step 2.' },
    { id: 'home', label: 'Copy the personal folder and the File Box too', kind: 'yes-no', start: 'yes', optional: true, help: 'The folder "Personal Folders" and the File Box of the person who signs in.' },
    { id: 'largest', label: 'Largest file in MB', kind: 'number', start: '2000', optional: true, help: 'Larger files are only noted, with their name and folder.' },
  ],
  setup: [
    { text: 'Open the page for API keys of ShareFile and sign in with an administrator of your account.', link: { label: 'API keys', url: 'https://api.sharefile.com/apikeys' } },
    { text: 'Ask for a key. Name: Archive. As the redirect URI enter the address below. ShareFile then shows a client ID and a client secret. Copy both into the boxes below.', copy: 'return-address' },
    { text: 'Press "Sign in with ShareFile", and sign in as an employee user who can open all folders that are to be copied, and who has the Admin permission on them: ShareFile shows only to such a person what was deleted. The archive sees what this person sees. Then press Test.' },
  ],

  async test(ctx) {
    const http = connect(ctx);
    const account = await http.json<{ CompanyName?: string }>('/Accounts');
    const shared = await children(http, 'allshared');
    const names = (shared.value ?? []).slice(0, 10).map((x) => x.Name ?? 'A folder');
    // Whether files may be fetched too shows only with a file. The first piece of one is enough.
    const folders = (shared.value ?? []).filter((x) => kindOf(x) === 'Folder').slice(0, 5);
    for (const f of folders) {
      const file = (await children(http, f.Id)).value?.find((x) => kindOf(x) === 'File');
      if (!file) continue;
      for await (const _piece of await http.stream(`${at(file.Id)}/Download`)) break;
      break;
    }
    return { ok: true, message: `Works${account.CompanyName ? ` with the account of ${account.CompanyName}` : ''}.`, found: names.length ? names : ['No shared folders yet'] };
  },

  async *pull(ctx, cursor) {
    const http = connect(ctx);
    const probe = () => http.json<{ Id?: string }>('/Accounts');
    const alone = oneFile(ctx, probe);
    const account = (await probe()).Id;
    if (!account) throw new Problem('format', 'ShareFile didn\'t name its account.');
    const largest = (Number(ctx.field('largest')) || 2000) * 1024 * 1024;

    function toItem(x: Entry, folder: string | undefined, care: Care): Captured {
      const kind = kindOf(x);
      const name = x.FileName || x.Name || 'file';
      const by = [x.CreatorFirstName, x.CreatorLastName].filter(Boolean).join(' ') || x.CreatorNameShort;
      const large = kind === 'File' && (x.FileSizeBytes ?? 0) > largest;
      return {
        account: account!,
        sourceId: x.StreamID ?? x.Id,
        version: x.Id,
        kind: 'file',
        sender: by ? { name: by } : undefined,
        sentAt: x.CreationDate,
        conversation: folder ? { id: folder, ...(x.SemanticPath ? { name: x.SemanticPath } : {}) } : undefined,
        title: x.Name ?? name,
        text: [x.Description, x.Uri].filter(Boolean).join('\n'),
        original: { name: 'details.json', type: 'application/json', data: JSON.stringify(x) },
        attachments:
          kind === 'File'
            ? [
                care.file(
                  `${x.Id} ${folder ?? ''}`.trim(),
                  name,
                  typeOfName(name),
                  async () => {
                    if (large) throw new Problem('format', `This file is larger than the limit of ${Math.round(largest / 1024 / 1024)} MB of this connection.`, { code: TOO_LARGE });
                    return alone(() => http.stream(`${at(x.Id)}/Download`));
                  },
                  x.FileSizeBytes,
                ),
              ]
            : [],
        extra: { type: kind, ...(x.FileSizeBytes ? { bytes: x.FileSizeBytes } : {}) },
      };
    }

    const wanted = (v: Entry) => !(ctx.since && v.CreationDate && Date.parse(v.CreationDate) < Date.parse(ctx.since));

    /** All versions of a file that aren't copied yet, the oldest first. */
    async function versions(stream: string, folder: string, care: Care): Promise<Captured[]> {
      const all: Entry[] = [];
      for (let skip = 0; ; ) {
        const r = await http.json<Feed>(`${at(stream)}/Stream`, { query: { includeDeleted: false, $top: PAGE, $skip: skip || undefined } });
        all.push(...(r.value ?? []));
        if (lastPage(r, skip)) break;
        skip += r.value!.length;
      }
      const out: Captured[] = [];
      for (const v of all.sort((a, b) => (a.CreationDate ?? '').localeCompare(b.CreationDate ?? ''))) {
        if (wanted(v) && !(await ctx.known({ account: account!, sourceId: stream, version: v.Id }))) out.push(toItem({ ...v, StreamID: stream }, folder, care));
      }
      return out;
    }

    async function* file(x: Entry, folder: string, care: Care): AsyncGenerator<Captured> {
      const base = { account: account!, sourceId: x.StreamID ?? x.Id };
      if (await ctx.known({ ...base, version: x.Id })) return;
      if (x.StreamID && (x.HasMultipleVersions || (await ctx.known(base)))) {
        try {
          yield* (await versions(x.StreamID, folder, care)).filter((v) => v.version !== x.Id);
        } catch (err) {
          await care.miss(`versions ${x.StreamID} ${folder}`, 'Older versions of a file', err);
        }
      }
      if (wanted(x)) yield toItem(x, folder, care);
    }

    async function deletion(x: Entry): Promise<Captured | undefined> {
      const base = { account: account!, sourceId: x.StreamID ?? x.Id };
      const version = `deleted ${x.Id}`;
      if (!(await ctx.known(base)) || (await ctx.known({ ...base, version }))) return undefined;
      // In the recycle bin there are also single versions of files that still exist.
      try {
        if (x.StreamID && (await http.json<Feed>(`${at(x.StreamID)}/Stream`, { query: { includeDeleted: false } })).value?.length) return undefined;
      } catch (err) {
        if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
      }
      return { ...base, kind: 'deletion', version, sentAt: ctx.now().toISOString(), title: x.Name, original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify(x) } };
    }

    yield* careful(ctx, cursor, {
      probe,
      async *walk(care, before) {
        const s = (before ? structuredClone(before) : { seen: {}, round: 'a' }) as unknown as State;
        const place = (done?: boolean): Cursor => {
          // A folder that isn't remembered is only read once more. A place that can't be saved would stop everything.
          let over = bytesOf(s) - ROOM;
          if (over > 0)
            for (const k of Object.keys(s.seen)) {
              if (over <= 0) break;
              delete s.seen[k];
              over -= FOLDER;
            }
          return { cursor: structuredClone(s) as unknown as Json, ...(done ? { done } : {}) };
        };
        const now = ctx.now();
        if (!s.run) {
          const whole = !s.whole || now.getTime() - Date.parse(s.whole) >= DAY;
          if (whole) s.round = s.round === 'a' ? 'b' : 'a';
          s.run = { began: now.toISOString(), ...(whole ? { whole } : {}), open: [{ id: 'allshared' }] };
          if (ctx.field('home') !== 'no')
            for (const own of ['home', 'box'])
              try {
                s.run.open.push({ id: (await http.json<Entry>(at(own))).Id });
              } catch (err) {
                // Not everybody has a personal folder and a File Box.
                if (isGeneral(err) || (err as Problem).kind === 'service') throw err;
              }
          // Reading everything passes the failed ones anyway, except those in the recycle bin.
          for (const { tries, round: _r, right, ...f } of s.again ?? []) if (whole ? f.gone : right || tries < TRIES) s.run.open.push({ ...f, skip: undefined });
        }
        const run = s.run;
        const worked = (id: string) => {
          if (s.again) s.again = s.again.filter((f) => f.id !== id);
        };
        const failed = (f: Open, err: Problem) => {
          const before = s.again?.find((x) => x.id === f.id);
          worked(f.id);
          if (err.kind === 'gone' || (s.again?.length ?? 0) >= MOST_FAILED) return;
          (s.again ??= []).push({ ...f, skip: undefined, tries: (before?.tries ?? 0) + 1, round: run.began, ...(err.kind === 'permission' ? { right: true } : {}) });
        };
        // The place is large when there are many folders, so it is not saved after each of them.
        let steps = 0;
        let savedAt = now.getTime();
        const pause = (items: number) => {
          if (!items && ++steps < 100 && ctx.now().getTime() - savedAt < 20_000) return false;
          steps = 0;
          savedAt = ctx.now().getTime();
          return true;
        };
        let folders = Object.keys(s.seen).length;
        // ShareFile named its account a moment ago: folders that fail are trouble of theirs.
        care.works('account');
        for (;;) {
          const f = run.open.at(-1);
          if (!f) {
            // At the end of a round, what failed for the first time in it gets one more try.
            const once = run.second ? [] : (s.again ?? []).filter((x) => x.round === run.began && x.tries < 2 && !x.right);
            run.second = true;
            if (!once.length) break;
            run.open.push(...once.map(({ tries: _t, round: _r, ...x }) => x));
            continue;
          }
          const key = short(f.id);
          const skip = f.skip ?? 0;
          let r: Feed;
          try {
            r = await children(http, f.id, skip, f.gone);
            care.works(key);
            worked(f.id);
          } catch (err) {
            // A folder that is gone by now is no fault.
            if (f.id === 'allshared') throw err;
            await care.own(err);
            run.open.pop();
            if ((err as Problem).kind !== 'gone' && (!f.gone || (err as Problem).kind === 'service')) await care.only(key, 'A folder', err);
            failed(f, err as Problem);
            if (pause(0)) yield place();
            continue;
          }
          const below: Open[] = [];
          let items = 0;
          const deleted = async function* (x: Entry): AsyncGenerator<Captured> {
            try {
              const item = await deletion(x);
              if (item) yield item;
            } catch (err) {
              await care.only('deleted', 'A deleted file', err);
            }
          };
          for (const x of r.value ?? []) {
            const kind = kindOf(x);
            // These lead to other stores, such as a file server, that belong to somebody else's program.
            if (kind === 'SymbolicLink' || x.HasRemoteChildren) continue;
            if (kind === 'Folder') {
              const mark = x.ProgenyEditDate && short(x.ProgenyEditDate).slice(0, 6);
              if (f.gone) below.push({ id: x.Id, gone: true });
              // One that failed was taken up at the beginning of the round, or waits for the daily one.
              else if (!run.whole && s.again?.some((a) => a.id === x.Id)) continue;
              else if (run.whole || !mark || s.seen[short(x.Id)]?.slice(0, 6) !== mark) below.push({ id: x.Id, mark: mark || undefined });
            } else
              for await (const item of f.gone ? deleted(x) : file(x, f.id, care)) {
                items += 1;
                yield item;
              }
          }
          if (lastPage(r, skip)) {
            run.open.pop();
            // Before the first round is over nothing can be missing.
            if (s.last && !f.gone && f.id !== 'allshared') {
              try {
                for await (const x of deletedIn(http, f.id)) {
                  if (kindOf(x) !== 'Folder') yield* deleted(x);
                  else if (s.seen[short(x.Id)]) {
                    delete s.seen[short(x.Id)];
                    below.push({ id: x.Id, gone: true });
                  }
                }
                care.works('bin');
              } catch (err) {
                if ((await care.own(err)).kind !== 'gone') await care.only('bin', 'The recycle bin', err);
              }
            }
            if (f.mark && (s.seen[key] || folders * FOLDER < FOLDERS)) {
              if (!s.seen[key]) folders += 1;
              s.seen[key] = f.mark + s.round;
            }
          } else f.skip = skip + r.value!.length;
          run.open.push(...below);
          if (pause(items)) yield place();
        }
        if (run.whole) {
          for (const k of Object.keys(s.seen)) if (!s.seen[k].endsWith(s.round)) delete s.seen[k];
          s.whole = run.began;
          if (s.again) s.again = s.again.filter((f) => f.round === run.began);
        }
        if (!s.again?.length) delete s.again;
        const waiting = s.again?.filter((f) => !f.right && f.tries >= TRIES).length ?? 0;
        if (waiting) ctx.problemWith('Some folders', new Problem('service', `${waiting === 1 ? 'One folder' : `${waiting} folders`} couldn't be read ${TRIES} times or more, because ShareFile has a fault there. ${waiting === 1 ? 'It is' : 'They are'} tried again once a day.`));
        s.last = run.began;
        delete s.run;
        yield place(true);
      },
      async again(id, care) {
        const [item, folder, inside] = id.split(' ');
        if (item === 'versions') return versions(folder, inside, care);
        return toItem(await http.json<Entry>(at(item)), folder, care);
      },
    });
  },
});
