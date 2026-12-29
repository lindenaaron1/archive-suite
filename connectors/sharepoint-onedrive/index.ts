/** Files of SharePoint sites and OneDrive through Microsoft Graph. Each library has its own list of changes (delta). */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Captured, type Cursor, type Json } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { sha256, versionOf } from '../../core/ids.js';
import { markRanOut } from '../../core/paging.js';
import { typeOfName } from '../../core/text.js';
import { walkMany, type Stream } from '../../core/many.js';
import { appFields, appSteps, graph, graphLink, graphPages, personOf, type GraphPage, type IdentitySet } from '../_shared/microsoft.js';
import { onlyThisFile } from '../_shared/one-file.js';

interface DriveItem {
  readonly id: string;
  readonly name?: string;
  readonly size?: number;
  readonly eTag?: string;
  readonly webUrl?: string;
  readonly createdDateTime?: string;
  readonly lastModifiedDateTime?: string;
  readonly lastModifiedBy?: IdentitySet;
  readonly file?: { readonly mimeType?: string; readonly hashes?: { readonly quickXorHash?: string; readonly sha256Hash?: string } };
  readonly folder?: object;
  readonly deleted?: { readonly state?: string };
}
interface Drive {
  readonly id: string;
  readonly name?: string;
  /** "Garden / Documents" or "OneDrive of pat@example.com". */
  readonly title: string;
}

/** https://example.sharepoint.com/sites/garden as Microsoft Graph wants it. */
export function sitePath(address: string): string {
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    throw new Problem('setup', `"${address.slice(0, 80)}" is not the address of a site. Copy it from the browser: https://example.sharepoint.com/sites/garden`);
  }
  const m = /^\/((?:sites|teams)\/[^/]+)/i.exec(u.pathname);
  return m ? `/sites/${u.hostname}:/${m[1]}` : `/sites/${u.hostname}`;
}

/** `wrong` is told about a site or a person that can't be read; without it, that is an error, as Test wants it. */
async function drives(http: Http, sites: readonly string[], owners: readonly string[], wrong?: (name: string, err: Problem) => void): Promise<Drive[]> {
  const out: Drive[] = [];
  let first: Problem | undefined;
  const one = async (name: string, unknown: string, get: () => Promise<Drive[]>): Promise<void> => {
    try {
      out.push(...(await get()));
    } catch (err) {
      if (!(err instanceof Problem) || !['gone', 'setup', 'permission'].includes(err.kind)) throw err;
      const p = err.kind === 'gone' ? new Problem('setup', unknown, err.more) : err;
      if (!wrong) throw p;
      first ??= p;
      wrong(name, p);
    }
  };
  for (const s of sites) {
    await one(s.slice(0, 120), `Microsoft doesn't know the site ${s.slice(0, 120)}. Copy its address from the browser.`, async () => {
      const site = await http.json<{ id: string; displayName?: string }>(sitePath(s));
      const found: Drive[] = [];
      for await (const page of graphPages<{ id: string; name?: string }>(http, `/sites/${site.id}/drives`, { $select: 'id,name' })) found.push(...page.map((d) => ({ ...d, title: `${site.displayName ?? s} / ${d.name ?? 'Documents'}` })));
      return found;
    });
  }
  for (const o of owners) {
    await one(o, `${o} has no OneDrive, or Microsoft doesn't know the address.`, async () => {
      const d = await http.json<{ id: string }>(`/users/${encodeURIComponent(o)}/drive`, { query: { $select: 'id' } });
      return [{ id: d.id, title: `OneDrive of ${o.toLowerCase()}` }];
    });
  }
  if (!out.length && first) throw first;
  return out;
}

export default defineConnector({
  id: 'sharepoint-onedrive',
  name: 'SharePoint and OneDrive',
  group: 'web',
  everyMinutes: 60,
  quietDays: 30,
  fields: [
    ...appFields,
    { id: 'sites', label: 'SharePoint sites', kind: 'list', optional: true, help: 'One address a line, copied from the browser. All document libraries of the site are copied.', example: 'https://example.sharepoint.com/sites/garden' },
    { id: 'owners', label: 'OneDrive of these people', kind: 'list', optional: true, help: 'One sign-in address a line.', example: 'pat@example.com' },
    { id: 'largest', label: 'Largest file in MB', kind: 'number', start: '2000', optional: true, help: 'Larger files are only noted, with their name and address.' },
  ],
  setup: [
    ...appSteps(['Files.Read.All', 'Sites.Read.All']),
    { text: 'You can leave this step out. It is for administrators who know how to send requests to Microsoft Graph: to let the app see only chosen sites, tick Sites.Selected instead of the two permissions, and give the app the right "read" on each site with such a request. OneDrive can\'t be copied then.', link: { label: 'About Sites.Selected', url: 'https://learn.microsoft.com/en-us/graph/permissions-selected-overview' } },
    { text: 'Fill in the boxes below, with at least one site or one person, and press Test.' },
  ],

  async test(ctx) {
    if (!ctx.list('sites').length && !ctx.list('owners').length) return { ok: false, message: 'Name at least one SharePoint site or one person.' };
    const http = graph(ctx);
    const all = await drives(http, ctx.list('sites'), ctx.list('owners'));
    if (all.length) await http.json(`/drives/${all[0].id}/root/delta`, { query: { token: 'latest' } });
    return { ok: all.length > 0, message: all.length ? `Works. Found ${all.length} ${all.length === 1 ? 'library' : 'libraries'}.` : 'The sign-in works, but the site has no document library.', found: all.map((d) => d.title) };
  },

  async *pull(ctx, cursor) {
    const http = graph(ctx);
    const all = await drives(http, ctx.list('sites'), ctx.list('owners'), (name, err) => ctx.problemWith(name, err));
    const largest = (Number(ctx.field('largest')) || 2000) * 1024 * 1024;

    /** The number of the library is the account: its name and the name of the site can change. */
    async function toItem(d: Drive, x: DriveItem, care: Care, again = false): Promise<Captured | undefined> {
      const base = { account: d.id, sourceId: x.id, kind: 'file' as const, conversation: { id: d.id, name: d.title } };
      if (x.deleted) {
        if (!(await ctx.known({ account: d.id, sourceId: x.id }))) return undefined; // a folder, or never copied
        return { ...base, kind: 'deletion', version: `deleted ${x.eTag ?? ''}`.trim(), title: x.name, sentAt: ctx.now().toISOString(), original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify(x) } };
      }
      if (!x.file || !x.name) return undefined;
      if (ctx.since && x.lastModifiedDateTime && x.lastModifiedDateTime < ctx.since) return undefined;
      const hash = x.file.hashes?.quickXorHash ?? x.file.hashes?.sha256Hash;
      // Sharing a file or opening it doesn't change its content or its name.
      const version = versionOf({ name: x.name, hash: hash ?? x.lastModifiedDateTime, size: x.size });
      if (!again && (await ctx.known({ ...base, version }))) return undefined;
      const tooLarge = (x.size ?? 0) > largest;
      // Opened only when its turn to be stored has come. A file that is locked or refused doesn't stop the ones behind it.
      const content = () =>
        care.file(`${d.id} ${x.id}`, x.name!, x.file?.mimeType ?? typeOfName(x.name!), async () => {
          try {
            return await onlyThisFile('Microsoft didn\'t give this file to the app.', () => http.stream(`/drives/${d.id}/items/${encodeURIComponent(x.id)}/content`));
          } catch (err) {
            if (!(err instanceof Problem) || !/malware/i.test(err.more.code ?? '')) throw err;
            throw new Problem('gone', 'Microsoft holds this file back because it found malware in it.', err.more);
          }
        });
      const { '@microsoft.graph.downloadUrl': _secret, ...record } = x as DriveItem & { '@microsoft.graph.downloadUrl'?: string };
      return {
        ...base,
        version,
        sender: personOf(x.lastModifiedBy),
        sentAt: x.lastModifiedDateTime ?? x.createdDateTime,
        title: x.name,
        original: { name: 'file.json', type: 'application/json', data: JSON.stringify(record) },
        attachments: tooLarge ? [] : [content()],
        extra: { ...(x.webUrl ? { address: x.webUrl } : {}), ...(x.size !== undefined ? { bytes: x.size } : {}), ...(tooLarge ? { tooLarge: true } : {}) },
      };
    }

    const stream = (d: Drive, care: Care): Stream => ({
      key: sha256(d.id).slice(0, 16),
      name: d.title,
      async *walk(cursor) {
        type Place = { run?: boolean; old?: { next?: string }; next: string };
        const s: Place = cursor ? (structuredClone(cursor) as unknown as Place) : { old: { next: 'first' }, next: '' };
        if (cursor && !s.old) s.run = true;
        let again = false;
        let stored = 0;
        for (;;) {
          let r: GraphPage<DriveItem>;
          try {
            r = await http.json<GraphPage<DriveItem>>(s.next ? graphLink(s.next) : `/drives/${d.id}/root/delta`, s.next ? {} : { query: { $top: 100 } });
          } catch (err) {
            // The place is too old: the whole library is compared once more. Known files aren't fetched again.
            if (again || !s.next || !markRanOut(err)) throw err;
            again = true;
            s.next = '';
            continue;
          }
          // A library gives the newest state of a file, and the last mention counts.
          for (const x of new Map((r.value ?? []).map((i) => [i.id, i])).values()) {
            const item = await toItem(d, x, care);
            if (!item) continue;
            yield item;
            // Microsoft decides how long a page is. The place stays at its beginning; what is stored isn't fetched again.
            if (++stored % 50 === 0) yield { cursor: structuredClone(s) as unknown as Json };
          }
          const next = r['@odata.nextLink'];
          const end = r['@odata.deltaLink'];
          if (!next && !end) throw new Problem('format', 'Microsoft sent a list without its next place.');
          s.next = (next ?? end)!;
          if (next) {
            if (s.old) s.old.next = 'more';
          } else {
            delete s.old;
            delete s.run;
          }
          yield { cursor: structuredClone(s) as unknown as Json, ...(next ? {} : { done: true }) } satisfies Cursor;
          if (!next) return;
        }
      },
    });
    yield* careful(ctx, cursor, {
      probe: () => http.json(`/drives/${all[0].id}`, { query: { $select: 'id' } }),
      walk: (care, at) => walkMany(ctx, at, all.map((d) => stream(d, care))),
      again: async (id, care) => {
        const [drive, file] = id.split(' ');
        const d = all.find((x) => x.id === drive);
        if (!d) throw new Problem('gone', 'This library is no longer copied.');
        return toItem(d, await http.json<DriveItem>(`/drives/${d.id}/items/${encodeURIComponent(file)}`), care, true);
      },
    });
  },
});
