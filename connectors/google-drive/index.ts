/**
 * Chosen folders of Google Drive, seen through the eyes of one person (domain-wide delegation, read only). The folders
 * are walked once; after that each drive tells by itself what has changed.
 */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Captured, type Ctx, type Cursor, type Json } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { sha256, versionOf } from '../../core/ids.js';
import { typeOfName } from '../../core/text.js';
import { forPerson, google, googleSteps, keyField, wrongAddress } from '../_shared/google.js';
import { walkMany, type Stream } from '../../core/many.js';
import { markRanOut } from '../../core/paging.js';
import { fromMark } from '../_shared/marks.js';
import { onlyThisFile } from '../_shared/one-file.js';

export const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const FOLDER = 'application/vnd.google-apps.folder';
const OFFICE = 'application/vnd.openxmlformats-officedocument.';
/** Google's own documents have no file; they are saved in the format of Microsoft Office, which keeps the most. */
const SAVE_AS: Record<string, readonly [type: string, ending: string]> = {
  document: [`${OFFICE}wordprocessingml.document`, '.docx'],
  spreadsheet: [`${OFFICE}spreadsheetml.sheet`, '.xlsx'],
  presentation: [`${OFFICE}presentationml.presentation`, '.pptx'],
  drawing: ['application/pdf', '.pdf'],
  script: ['application/vnd.google-apps.script+json', '.json'],
};
const FIELDS = 'id,name,mimeType,description,size,md5Checksum,createdTime,modifiedTime,trashed,explicitlyTrashed,parents,driveId,webViewLink,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),capabilities(canDownload)';

interface DriveFile {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly description?: string;
  readonly size?: string;
  readonly md5Checksum?: string;
  readonly createdTime?: string;
  readonly modifiedTime?: string;
  readonly trashed?: boolean;
  readonly explicitlyTrashed?: boolean;
  readonly parents?: readonly string[];
  readonly driveId?: string;
  readonly webViewLink?: string;
  readonly owners?: ReadonlyArray<{ readonly displayName?: string; readonly emailAddress?: string }>;
  readonly lastModifyingUser?: { readonly displayName?: string; readonly emailAddress?: string };
  readonly capabilities?: { readonly canDownload?: boolean };
}
interface Place {
  /** Changes from here on are still to be copied. */
  token: string;
  run?: boolean;
  /**
   * Folders that are still to be read; the last one is next. "-" in front: it lies in the bin. After a space: the page
   * to go on from.
   */
  old?: { open: string[] };
  /** The chosen folders that were read, or stand in the list. */
  folders: string[];
}
/** With more folders than this waiting, a folder waits with its next page until the ones inside it are read. */
const MANY = 1500;

/** The number in https://drive.google.com/drive/folders/… , or the number itself, or "My Drive". */
export function folderId(text: string): string {
  if (/^my drive$/i.test(text.trim())) return 'root';
  const m = /\/folders\/([\w-]{10,})/.exec(text) ?? /[?&]id=([\w-]{10,})/.exec(text) ?? /^([\w-]{10,})$/.exec(text.trim());
  if (!m) throw new Problem('setup', `"${text.slice(0, 80)}" is not the address of a folder. Open the folder in Google Drive and copy the address from the browser.`);
  return m[1];
}

const drive = (ctx: Ctx): Http => google(ctx, { base: 'https://www.googleapis.com/drive/v3', person: ctx.field('person').toLowerCase(), scopes: [SCOPE], api: 'Google Drive API' });

/** `wrong` is told about a folder that can't be read; without it, that is an error, as Test wants it. */
async function roots(ctx: Ctx, http: Http, wrong?: (name: string, err: Problem) => void): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let trouble: Problem | undefined;
  for (const f of ctx.list('folders')) {
    try {
      const x = await http.json<DriveFile>(`/files/${folderId(f)}`, { query: { fields: FIELDS, supportsAllDrives: true } });
      if (x.mimeType !== FOLDER) throw new Problem('setup', `"${x.name.slice(0, 80)}" is not a folder.`);
      out.push(x);
    } catch (err) {
      const p = err instanceof Problem && err.kind === 'gone' ? new Problem('setup', `${ctx.field('person')} can't see the folder ${f.slice(0, 120)}. Share it with this person, or name another one.`, err.more) : err;
      if (!wrong || !(p instanceof Problem) || p.kind !== 'setup') throw p === err ? forPerson(ctx.field('person'), err) : p;
      trouble ??= p;
      wrong('A folder', p);
    }
  }
  if (!out.length && trouble) throw trouble;
  return out;
}

export default defineConnector({
  id: 'google-drive',
  name: 'Google Drive',
  group: 'web',
  everyMinutes: 60,
  quietDays: 30,
  fields: [
    keyField,
    { id: 'person', label: 'Read as this person', kind: 'text', help: 'The address of somebody who can open all of the folders. The archive sees what this person sees.', example: 'pat@example.com', check: wrongAddress },
    { id: 'folders', label: 'Folders', kind: 'list', help: 'One address a line, copied from the browser with the folder open. Folders inside them are copied too. "My Drive" means all files of this person.', example: 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn', check: (v) => { try { v.split(/[\n,;]+/).filter((x) => x.trim()).forEach(folderId); return undefined; } catch (err) { return (err as Error).message; } } },
    { id: 'largest', label: 'Largest file in MB', kind: 'number', start: '2000', optional: true, help: 'Larger files are only noted, with their name and address.' },
  ],
  setup: [...googleSteps([{ name: 'Google Drive API', id: 'drive.googleapis.com' }], [SCOPE]), { text: 'Add the key file, the person and the folders below, then press Test. Google can need up to a day until the entry in the Admin console works.' }],

  async test(ctx) {
    if (!ctx.list('folders').length) return { ok: false, message: 'Name at least one folder.' };
    const http = drive(ctx);
    const found = await roots(ctx, http);
    await http.json('/files', { query: { q: `'${found[0].id}' in parents and trashed = false`, pageSize: 200, fields: 'files(id)', supportsAllDrives: true, includeItemsFromAllDrives: true } });
    return { ok: true, message: `Works. Found ${found.length} ${found.length === 1 ? 'folder' : 'folders'}.`, found: found.map((f) => f.name) };
  },

  async *pull(ctx, cursor) {
    const http = drive(ctx);
    const chosen = await roots(ctx, http, (name, err) => ctx.problemWith(name, err));
    // The number Google gives the person is the account: an address can change.
    const { user } = await http.json<{ user?: { permissionId?: string } }>('/about', { query: { fields: 'user(permissionId)' } });
    if (!user?.permissionId) throw new Problem('format', 'Google didn\'t say who this person is.');
    const account = user.permissionId;
    const byDrive = new Map<string, string[]>();
    for (const f of chosen) byDrive.set(f.driveId ?? '', [...(byDrive.get(f.driveId ?? '') ?? []), f.id]);
    yield* careful(ctx, cursor, {
      probe: () => http.json('/about', { query: { fields: 'user(permissionId)' } }),
      walk: (care, at) => walkMany(ctx, at, [...byDrive].map(([id, folders]) => driveStream(ctx, http, account, id, folders, care))),
      again: async (id, care) => {
        const x = await http.json<DriveFile>(`/files/${id}`, { query: { fields: FIELDS, supportsAllDrives: true } });
        if (x.trashed) throw new Problem('gone', 'This file lies in the bin.');
        return toItem(ctx, http, account, x, care, true);
      },
    });
  },
});

/** The file with its content, which is opened only when its turn to be stored has come. */
async function toItem(ctx: Ctx, http: Http, account: string, x: DriveFile, care: Care, again = false): Promise<Captured | undefined> {
  if (x.mimeType === FOLDER || x.mimeType === 'application/vnd.google-apps.shortcut') return undefined;
  if (ctx.since && x.modifiedTime && Date.parse(x.modifiedTime) < Date.parse(ctx.since)) return undefined;
  const version = versionOf({ name: x.name, content: x.md5Checksum ?? x.modifiedTime });
  if (!again && (await ctx.known({ account, sourceId: x.id, version }))) return undefined;
  const largest = (Number(ctx.field('largest')) || 2000) * 1024 * 1024;
  const own = /^application\/vnd\.google-apps\.(.+)$/.exec(x.mimeType)?.[1];
  const as = own ? SAVE_AS[own] : undefined;
  let why: string | undefined;
  if (own === 'vid') why = 'This connection can\'t fetch videos made in Google Vids yet.';
  else if (own && !as) why = `Google gives no file for a ${own}.`;
  else if (x.capabilities?.canDownload === false) why = 'The owner has switched off downloads.';
  else if (Number(x.size ?? 0) > largest) why = 'Larger than the limit of this connection.';
  const name = as && !x.name.toLowerCase().endsWith(as[1]) ? `${x.name}${as[1]}` : x.name;
  const open = async () => {
    try {
      return await onlyThisFile('Google didn\'t give this file to this person.', () => (as ? http.stream(`/files/${x.id}/export`, { query: { mimeType: as[0] } }) : http.stream(`/files/${x.id}`, { query: { alt: 'media', supportsAllDrives: true } })));
    } catch (err) {
      const code = err instanceof Problem ? (err.more.code ?? '') : '';
      if (code === 'exportSizeLimitExceeded') throw new Problem('gone', 'Google saves its own documents only up to 10 MB.');
      if (/cannotDownload|fileNotDownloadable|fileNotExportable|cannotExport/i.test(code)) throw new Problem('gone', 'Google doesn\'t give out this file.');
      throw err;
    }
  };
  const by = x.lastModifyingUser ?? x.owners?.[0];
  return {
    account,
    sourceId: x.id,
    version,
    kind: 'file',
    sender: by ? { ...(by.displayName ? { name: by.displayName } : {}), ...(by.emailAddress ? { address: by.emailAddress.toLowerCase() } : {}) } : undefined,
    sentAt: x.modifiedTime ?? x.createdTime,
    versionAt: x.modifiedTime,
    title: x.name,
    text: x.description,
    original: { name: 'file.json', type: 'application/json', data: JSON.stringify(x) },
    attachments: why ? [] : [care.file(x.id, name, as?.[0] ?? x.mimeType ?? typeOfName(x.name), open)],
    extra: { person: ctx.field('person').toLowerCase(), ...(x.webViewLink ? { address: x.webViewLink } : {}), ...(x.size ? { bytes: Number(x.size) } : {}), ...(why ? { withoutFile: why } : {}) },
  };
}

function driveStream(ctx: Ctx, http: Http, account: string, driveId: string, folders: readonly string[], care: Care): Stream {
  const all = { supportsAllDrives: true, includeItemsFromAllDrives: true };
  const inside = new Map<string, Promise<boolean>>(folders.map((f) => [f, Promise.resolve(true)]));

  /** Is one of the chosen folders above this one? */
  const isInside = (id: string | undefined, depth = 0): Promise<boolean> => {
    if (!id || depth > 100) return Promise.resolve(false);
    let known = inside.get(id);
    if (!known) {
      known = http.json<DriveFile>(`/files/${id}`, { query: { fields: 'id,parents', supportsAllDrives: true } }).then((f) => isInside(f.parents?.[0], depth + 1), (err) => {
        if (err instanceof Problem && ['gone', 'permission'].includes(err.kind)) return false;
        throw err;
      });
      inside.set(id, known);
    }
    return known;
  };

  async function deletion(id: string, x?: DriveFile, time?: string, version = `deleted ${time ?? ''}`.trim()): Promise<Captured | undefined> {
    if (!(await ctx.known({ account, sourceId: id }))) return undefined;
    return { account, sourceId: id, version, kind: 'deletion', sentAt: time, title: x?.name, original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify(x ?? { id, removed: true, time }) } };
  }

  return {
    key: driveId ? sha256(driveId).slice(0, 16) : 'my',
    name: driveId ? 'A shared drive' : ctx.field('person').toLowerCase(),
    async *walk(cursor, older) {
      const start = async () => (await http.json<{ startPageToken: string }>('/changes/startPageToken', { query: { supportsAllDrives: true, driveId: driveId || undefined } })).startPageToken;
      const s: Place = cursor ? (structuredClone(cursor) as unknown as Place) : { token: await start(), old: { open: [...folders] }, folders: [...folders] };
      let stored = 0;
      /** Yes after every 50 items: the place stays at the beginning of the page, and what is stored isn't fetched again. */
      const often = () => ++stored % 50 === 0;
      // A folder that was added to the list, or can be seen again, is read from its start.
      const added = folders.filter((f) => !s.folders.includes(f));
      if (added.length) s.old = { open: [...added, ...(s.old?.open ?? [])] };
      s.folders = [...folders];
      const place = (): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(s.run || s.old ? {} : { done: true }) });
      if (cursor && !older) {
        s.run = true;
        while (s.run) {
          let r: { changes?: Array<{ fileId?: string; removed?: boolean; time?: string; file?: DriveFile }>; nextPageToken?: string; newStartPageToken?: string };
          try {
            r = await http.json('/changes', { query: { pageToken: s.token, pageSize: 200, includeRemoved: true, ...all, driveId: driveId || undefined, fields: `nextPageToken,newStartPageToken,changes(fileId,removed,time,file(${FIELDS}))` } });
          } catch (err) {
            if (!markRanOut(err)) throw err;
            // Google doesn't know the place any more: the folders are walked once more. Known files aren't fetched again.
            s.token = await start();
            s.old = { open: [...folders] };
            s.run = undefined;
            yield place();
            break;
          }
          for (const c of r.changes ?? []) {
            if (!c.fileId) continue;
            const f = c.file;
            const gone = c.removed || !f || f.trashed || !(await isInside(f.parents?.[0]));
            if (f?.mimeType === FOLDER) {
              // A folder that was moved here, or went into the bin, takes files along that have no change of their own.
              const entry = gone ? `-${f.id}` : f.id;
              if (!folders.includes(f.id)) inside.delete(f.id);
              if (gone && (c.removed || !f.trashed || !(await isInside(f.id)))) continue;
              s.old ??= { open: [] };
              if (!s.old.open.includes(entry)) s.old.open.unshift(entry);
              continue;
            }
            const item = gone ? (c.removed || !f || f.trashed ? await deletion(c.fileId, f, c.time) : undefined) : await toItem(ctx, http, account, f, care);
            if (!item) continue;
            yield item;
            if (often()) yield place();
          }
          if (!r.nextPageToken && !r.newStartPageToken) throw new Problem('format', 'Google sent a list of changes without its next place.');
          s.token = (r.nextPageToken ?? r.newStartPageToken)!;
          if (!r.nextPageToken) s.run = undefined;
          yield place();
        }
      }
      const list = fromMark(
        (entry?: string) => {
          const [folder, pageToken] = (entry ?? current).split(' ');
          const bin = folder.startsWith('-');
          return http.json<{ files?: DriveFile[]; nextPageToken?: string }>('/files', { query: { q: `'${bin ? folder.slice(1) : folder}' in parents and trashed = ${bin}`, pageSize: 200, pageToken, ...all, ...(driveId ? { corpora: 'drive', driveId } : {}), fields: `nextPageToken,files(${FIELDS})` } });
        },
        (r) => (r.nextPageToken ? `${current} ${r.nextPageToken}` : undefined),
      );
      /** The folder that is being read, without its page. */
      let current = '';
      while (s.old) {
        const entry = s.old.open.at(-1);
        if (entry === undefined) {
          s.old = undefined;
          yield place();
          break;
        }
        current = entry.split(' ')[0];
        const bin = current.startsWith('-');
        let r: Awaited<ReturnType<typeof list>>;
        try {
          r = await list(entry.includes(' ') ? entry : undefined);
        } catch (err) {
          // Deleted for good or taken away since it was put on the list: the others are read.
          if (!(err instanceof Problem) || err.kind !== 'gone' || folders.includes(current)) throw err;
          r = {};
        }
        for (const x of r.files ?? []) {
          // What went into the bin on its own has told so itself.
          if (bin && x.explicitlyTrashed) continue;
          const item = bin ? await deletion(x.id, x, ctx.now().toISOString(), `deleted with its folder ${x.modifiedTime ?? ''}`.trim()) : await toItem(ctx, http, account, x, care);
          if (!item) continue;
          yield item;
          if (often()) yield place();
        }
        const others: string[] = s.old.open.slice(0, -1);
        const more = (r.files ?? []).filter((x) => x.mimeType === FOLDER).map((x) => (bin ? `-${x.id}` : x.id)).filter((x) => !others.includes(x));
        const rest = r.nextPageToken ? [`${current} ${r.nextPageToken}`] : [];
        s.old = { open: others.length + more.length > MANY ? [...others, ...rest, ...more] : [...more, ...others, ...rest] };
        if (!s.old.open.length) s.old = undefined;
        yield place();
      }
    },
  };
}
