/** Search, single items, files, checks, ZIP files and the state of longer work. */
import { checkItem, readItem, versionsOf } from '../archive.js';
import type { Services } from '../connections.js';
import { logError } from '../context.js';
import { Problem } from '../contract.js';
import { parseMail } from '../email.js';
import type { ItemView, RebuildUnderWay } from '../client/types.js';
import { hashOf } from '../ids.js';
import type { Item } from '../item.js';
import { getJob, listJobs, startJob, startRebuild, viewJob, type Which } from '../jobs.js';
import { readPictureTexts, READ_BY_COMPUTER } from '../search/pictures.js';
import type { Order, Searcher } from '../search/search.js';
import type { Filters } from '../search/segment.js';
import { getSettings } from '../settings.js';
import type { Deps } from '../store/types.js';
import { bareType, cleanType, plainName } from '../text.js';
import { startOfDay } from '../time.js';
import { Status, type Call, type Routes } from './router.js';

const LINK_SECONDS = 900;
/** Checked at once up to this size; larger items become a job. */
const CHECK_NOW = 300 * 1024 * 1024;
/** What a browser may show by itself. Everything else is only downloaded, so that no file can run as a page. */
const SHOWN = /^(image\/(png|jpeg|gif|webp|bmp|tiff|avif|heic)|application\/pdf|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)$/;
/** True for a file a browser may show; the type is the whole type, nothing may stand behind it. */
export const shownInBrowser = (type: string): boolean => SHOWN.test(bareType(type));

/** A day ("2026-03-02", in the owner's time zone) or a moment in ISO 8601. `next`: the end of that day. */
function moment(v: string | null | undefined, timeZone: string, next: boolean): string | undefined {
  if (!v) return undefined;
  if (dayOf(v)) {
    const day = new Date(Date.parse(v) + (next ? 86_400_000 : 0));
    return startOfDay(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), timeZone).toISOString();
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Problem('setup', 'Enter a date.');
  return new Date(t).toISOString();
}

/** A day of the calendar as it was sent. Some programs roll February 30 over to March 2: it is refused. */
function dayOf(v: string | undefined): string | undefined {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const t = Date.parse(v);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== v) throw new Problem('setup', `There is no day "${v}". Choose another one under From or To.`);
  return v;
}
/** Filters out of the address (`service=a&service=b`) or out of a JSON object ({ service: ['a', 'b'] }). */
export function filtersOf(get: (name: string) => string[], timeZone: string): Filters {
  const many = (n: string) => {
    const l = get(n).filter(Boolean);
    return l.length ? l.slice(0, 200) : undefined;
  };
  const one = (n: string) => get(n).find(Boolean)?.slice(0, 1000);
  const yes = (n: string) => ({ '1': true, true: true, yes: true, '0': false, false: false, no: false })[one(n) ?? ''];
  const all: Filters = {
    q: one('q'),
    connectors: many('service'),
    connections: many('connection'),
    accounts: many('account'),
    kinds: many('kind'),
    direction: one('direction'),
    person: one('person'),
    conversation: one('conversation'),
    from: moment(one('from'), timeZone, false),
    to: moment(one('to'), timeZone, true),
    fromDay: dayOf(one('from')),
    toDay: dayOf(one('to')),
    withFiles: yes('files'),
    byHand: yes('byHand'),
    unread: yes('unread'),
  };
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined));
}

export function archiveRoutes(deps: Deps, services: Services, searcher: Searcher): Routes {
  const zone = async () => (await getSettings(deps)).timeZone;
  /** An item opens also when the search is damaged. The searcher has written that down. */
  const unreadOf = (id: string) => searcher.unreadOf(id).catch((err: unknown) => void deps.log({ event: 'unread-of', ...logError(err) }));
  const itemOf = async (c: Call) => {
    const found = await readItem(deps, c.params.id);
    if (!found) throw new Problem('gone', 'There is no such item.');
    return found;
  };
  const fromBody = async (input: Record<string, any>): Promise<Which> => {
    if (input.ids !== undefined) {
      if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 5000 || input.ids.some((i: unknown) => typeof i !== 'string' || !/^[0-9a-f]{64}$/.test(i))) throw new Problem('setup', 'Choose between 1 and 5,000 items.');
      return { ids: input.ids as string[] };
    }
    const f = (input.filters ?? {}) as Record<string, unknown>;
    const filters = filtersOf((n) => (f[n] === undefined || f[n] === null ? [] : Array.isArray(f[n]) ? f[n].map(String) : [String(f[n])]), await zone());
    await searcher.fits(filters);
    return { filters };
  };

  return {
    'GET /api/items': async ({ query }) => {
      const order = query.get('order');
      const nice = (id: string, fallback: string) => services.get(id)?.about.service ?? fallback;
      const timeZone = await zone();
      const r = await searcher.search(filtersOf((n) => query.getAll(n), timeZone), { timeZone, order: ['newest', 'oldest', 'best'].includes(order ?? '') ? (order as Order) : undefined, after: query.get('after') ?? undefined, limit: Number(query.get('limit')) || undefined });
      return { ...r, items: r.items.map((i) => ({ ...i, service: nice(i.connector, i.service) })) };
    },
    /** What there is to filter by, with numbers. */
    'GET /api/items/counts': async () => searcher.counts(),
    'GET /api/items/:id': async (c): Promise<ItemView> => {
      const { item, row } = await itemOf(c);
      const [{ versions, deletedAt, backAt }, pictures, unread] = await Promise.all([versionsOf(deps, row.source), readPictureTexts(deps, item.id), unreadOf(item.id)]);
      return {
        item,
        versions: versions.map((v, i) => ({ ...v, number: i + 1 })),
        deletedAt,
        backAt,
        pictures: { note: READ_BY_COMPUTER, texts: (pictures ?? []).map(({ path, name, text }) => ({ path, name, text })) },
        unread,
        itemJsonSha256: row.jsonSha256,
        folder: row.folder,
      };
    },
    /** An address for one file, good for 15 minutes. `path` as in item.files, or item.json. */
    'GET /api/items/:id/file': async (c) => {
      const { item, row } = await itemOf(c);
      const path = c.query.get('path') ?? '';
      const f = path === 'item.json' ? { name: `${item.id.slice(0, 16)}-item.json`, type: 'application/json' } : item.files.find((x) => x.path === path);
      if (!f) throw new Problem('gone', 'This item has no such file.');
      const type = cleanType(f.type, f.name);
      const download = c.query.get('download') === '1' || !shownInBrowser(type);
      return { url: await deps.archive.link(row.folder + path, { seconds: LINK_SECONDS, fileName: plainName(f.name), type, download }), name: f.name, type, download, seconds: LINK_SECONDS };
    },
    /** The formatted text of an e-mail. The page has to clean it and show it in a closed frame. */
    'GET /api/items/:id/html': async (c) => {
      const { item, row } = await itemOf(c);
      const f = item.files.find((x) => x.role === 'original' && /^message\/rfc822/.test(x.type));
      if (!f || f.size > 40 * 1024 * 1024) return { html: null };
      const mail = await parseMail((await deps.archive.read(row.folder + f.path))!);
      return { html: typeof mail.html === 'string' && mail.html.length < 3_000_000 ? mail.html : null };
    },
    'POST /api/items/:id/check': async (c) => {
      const { item, row } = await itemOf(c);
      if (row.size > CHECK_NOW) return new Status(202, { job: await viewJob(deps, await startJob(deps, 'check', { ids: [item.id] })) });
      return checkItem(deps, item.id, hashOf);
    },

    'POST /api/exports': async ({ input }) => new Status(202, await viewJob(deps, await startJob(deps, 'zip', await fromBody(input)))),
    'POST /api/checks': async ({ input }) => new Status(202, await viewJob(deps, await startJob(deps, 'check', await fromBody(input)))),
    'GET /api/jobs': async () => ({ jobs: await Promise.all((await listJobs(deps)).slice(0, 50).map((j) => viewJob(deps, j))) }),
    'GET /api/jobs/:id': async (c) => {
      const j = await getJob(deps, c.params.id);
      if (!j) throw new Problem('gone', 'This work is finished and was cleared away.');
      return viewJob(deps, j);
    },
    'POST /api/index/rebuild': async ({ input }): Promise<Status | RebuildUnderWay> => {
      const j = await startRebuild(deps, input.again === true);
      return j ? new Status(202, await viewJob(deps, j)) : { underWay: true };
    },
  };
}

export type { Item };
