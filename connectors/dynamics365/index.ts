/**
 * E-mail, phone calls, appointments and notes of Microsoft Dynamics 365 through the Web API of Dataverse. New ones, changes
 * and deletions come from the change tracking of each table; older ones are read by the day they were created.
 */
import { defineConnector, isCursor, Problem, type Captured, type Ctx, type Cursor, type Json, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { sha256, versionOf } from '../../core/ids.js';
import { clientCredentials } from '../../core/oauth.js';
import { htmlToText } from '../../core/text.js';
import { checkHost, ownHost } from '../../core/careful/address.js';
import { careful, type Care } from '../../core/careful/care.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';
import { markRanOut } from '../../core/paging.js';
import { appFields, appSteps } from '../_shared/microsoft.js';
import { oneFile } from '../_shared/calls.js';
import { partOf } from '../_shared/part.js';

type Row = Readonly<Record<string, any>>;
interface Page {
  readonly value?: readonly Row[];
  readonly '@odata.nextLink'?: string;
  readonly '@odata.deltaLink'?: string;
}
interface Table {
  readonly name: string;
  /** In addresses: "emails". */
  readonly set: string;
  readonly key: string;
  readonly title?: string;
  readonly tracked: boolean;
  readonly activity: boolean;
}

const address = { end: '.dynamics.com', example: 'https://garden.crm.dynamics.com' };
const TABLES = ['email', 'phonecall', 'appointment', 'annotation'];
const NAMES: Readonly<Record<string, string>> = { email: 'E-mail', phonecall: 'Phone call', appointment: 'Appointment', annotation: 'Note', task: 'Task', letter: 'Letter', fax: 'Fax' };
const FILES = ['email', 'appointment'];
const PAGE = 50;
const SHOWN = '@OData.Community.Display.V1.FormattedValue';
const PARTIES = '$select=participationtypemask,addressused,_partyid_value,unresolvedpartyname';
const NOTE = 'annotationid,subject,notetext,filename,filesize,mimetype,isdocument,createdon,modifiedon,_objectid_value,_createdby_value,_ownerid_value,objecttypecode';
/** Changes of these alone are no change of the message. */
const NOISE = /@|^(modifiedon|_modifiedby_value|_modifiedonbehalfby_value|versionnumber|opencount|lastopenedtime|attachmentopencount|linksclickedcount|replycount|sortdate|timezoneruleversionnumber|utcconversiontimezonecode|onholdtime|lastonholdtime|deliveryattempts|deliverylastattemptedon|postponeemailprocessinguntil|_slaid_value|_slainvokedid_value|exchangerate|processid|stageid|traversedpath)$/;

interface Api {
  readonly http: Http;
  page(link: string, prefer: string): Promise<Page>;
  who(): Promise<{ OrganizationId: string }>;
  /** Opens one file. Trouble with it is told apart from trouble with Dynamics. */
  file(path: string): Promise<AsyncIterable<Uint8Array>>;
}

function dataverse(ctx: Ctx): Api {
  const host = ownHost(ctx.field('address'), address);
  const tenant = encodeURIComponent(ctx.field('tenant'));
  const http = ctx.http.with({
    base: `https://${host}/api/data/v9.2`,
    auth: clientCredentials(ctx, { tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, id: ctx.field('clientId'), secret: ctx.field('clientSecret'), scope: `https://${host}/.default` }),
    headers: { 'odata-version': '4.0', 'odata-maxversion': '4.0', 'if-none-match': 'null' },
    explain: ({ status, json }) =>
      status === 403 ? new Problem('permission', 'Dynamics 365 doesn\'t allow this. Check that the app was added as an application user with the role "Service Reader" (steps 3 and 4).', { status, code: String(json?.error?.code ?? '').slice(0, 40) }) : undefined,
  });
  const who = () => http.json<{ OrganizationId: string }>('/WhoAmI');
  const alone = oneFile(ctx, who);
  return {
    http,
    who,
    file: (path) => alone(() => http.stream(path)),
    page: (link, prefer) => {
      // The key goes with every page, so each address is looked at, whatever way it is written.
      const to = new URL(link, `https://${host}`);
      if (to.host !== host || to.protocol !== 'https:') throw new Problem('format', 'Dynamics 365 gave an address that isn\'t its own.');
      return http.json<Page>(link, { headers: { prefer } });
    },
  };
}

async function tableOf(http: Http, name: string): Promise<Table> {
  try {
    const t = await http.json(`/EntityDefinitions(LogicalName='${name}')?$select=EntitySetName,PrimaryIdAttribute,PrimaryNameAttribute,ChangeTrackingEnabled,IsActivity`);
    return { name, set: t.EntitySetName, key: t.PrimaryIdAttribute, title: t.PrimaryNameAttribute ?? undefined, tracked: t.ChangeTrackingEnabled === true, activity: t.IsActivity === true };
  } catch (err) {
    if (err instanceof Problem && err.kind === 'gone') throw new Problem('setup', `Dynamics 365 has no table "${name}". Check the list of tables.`, err.more);
    throw err;
  }
}

const listPrefer = `odata.maxpagesize=${PAGE},odata.include-annotations="OData.Community.Display.V1.FormattedValue"`;
/** Of each change the record itself is read too, so a page of changes must not be large. */
const changePrefer = 'odata.track-changes,odata.maxpagesize=500';

/** Address of a list with everything that belongs to each row. */
function list(t: Table, filter: string, order?: string): string {
  const expand = [...(t.activity ? [`${t.name}_activity_parties(${PARTIES})`] : []), ...(FILES.includes(t.name) ? [`${t.name}_activity_mime_attachment($select=activitymimeattachmentid,filename,mimetype,filesize)`] : [])];
  const query = { ...(t.name === 'annotation' ? { $select: NOTE } : {}), $filter: filter, ...(order ? { $orderby: order } : {}), ...(expand.length ? { $expand: expand.join(',') } : {}) };
  return `/${t.set}?${Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
}
const between = (column: string, from: string, to: string) => `${column} ge ${from} and ${column} lt ${to}`;

/** The service gives files as Base64 text. */
export async function* fromBase64(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let rest = '';
  for await (const p of source) {
    const text = rest + Buffer.from(p).toString('latin1').replace(/[^A-Za-z0-9+/=]/g, '');
    const whole = text.length - (text.length % 4);
    rest = text.slice(whole);
    if (whole) yield Buffer.from(text.slice(0, whole), 'base64');
  }
  if (rest) yield Buffer.from(rest, 'base64');
}

const person = (p: Row): Person => {
  const name = p[`_partyid_value${SHOWN}`] ?? p.unresolvedpartyname;
  const mail = p.addressused ?? p._partyid_value;
  return { ...(name ? { name } : {}), ...(mail ? { address: mail } : {}) };
};

/** Drafts and mail that waits to be sent aren't messages yet. */
const isDraft = (t: Table, r: Row) => t.name === 'email' && [1, 6, 7].includes(r.statuscode);

function toItem(t: Table, r: Row, account: string, api: Api, care: Care): Captured {
  const id = String(r[t.key]);
  const sourceId = `${t.name} ${id}`;
  const parties = (r[`${t.name}_activity_parties`] ?? []) as Row[];
  const files = (r[`${t.name}_activity_mime_attachment`] ?? []) as Row[];
  const by = (...masks: number[]) => parties.filter((p) => masks.includes(p.participationtypemask)).map(person);
  const about = (r._regardingobjectid_value ?? r._objectid_value) as string | undefined;
  const aboutName = (r[`_regardingobjectid_value${SHOWN}`] ?? r[`_objectid_value${SHOWN}`]) as string | undefined;
  const maker: Person | undefined = r._createdby_value ? { name: r[`_createdby_value${SHOWN}`], address: r._createdby_value } : undefined;
  const words = (r.description ?? r.notetext ?? r.text ?? '') as string;
  const own = Object.fromEntries(Object.entries(r).filter(([k]) => !NOISE.test(k) && !k.includes('_activity_')));
  const base64 = async (path: string) => fromBase64(await api.file(path));
  return {
    sourceId,
    account,
    version: versionOf({
      ...own,
      parties: parties.map((p) => `${p.participationtypemask} ${p._partyid_value ?? ''} ${p.addressused ?? p.unresolvedpartyname ?? ''}`).sort(),
      files: files.map((f) => `${f.activitymimeattachmentid} ${f.filename ?? ''} ${f.filesize ?? ''}`).sort(),
    }),
    kind: t.name === 'phonecall' ? 'call' : 'message',
    sender: by(1, 7)[0] ?? maker,
    recipients: by(2, 3, 4, 5, 6),
    sentAt: r.senton ?? (t.name === 'phonecall' ? r.actualend : undefined) ?? r.createdon,
    ...(about ? { conversation: { id: about, name: aboutName } } : {}),
    direction: typeof r.directioncode === 'boolean' ? (r.directioncode ? 'out' : 'in') : undefined,
    title: (r.subject ?? (t.title ? r[t.title] : undefined)) || undefined,
    text: [/<[a-z!/][^>]*>/i.test(words) ? htmlToText(words) : words, r.location ? `Place: ${r.location}` : ''].filter(Boolean).join('\n\n'),
    original: { name: `${t.name}.json`, type: 'application/json', data: JSON.stringify(r) },
    attachments: [
      ...files.map((f) => care.file(sourceId, f.filename || 'file', f.mimetype ?? undefined, () => base64(`/activitymimeattachments(${f.activitymimeattachmentid})/body/$value`), f.filesize ?? undefined)),
      ...(t.name === 'annotation' && r.isdocument && r.filename ? [care.file(sourceId, r.filename, r.mimetype ?? undefined, () => base64(`/annotations(${id})/documentbody/$value`), r.filesize ?? undefined)] : []),
    ],
    extra: {
      type: NAMES[t.name] ?? t.name,
      ...(r[`statuscode${SHOWN}`] ? { status: r[`statuscode${SHOWN}`] } : {}),
      ...(r.phonenumber ? { number: r.phonenumber } : {}),
      ...(typeof r.actualdurationminutes === 'number' ? { minutes: r.actualdurationminutes } : {}),
      ...(r.scheduledstart ? { start: r.scheduledstart } : {}),
      ...(r.scheduledend ? { end: r.scheduledend } : {}),
    },
  };
}

interface Place {
  /** New items are still being read. */
  run?: boolean;
  /** Older ones. `start`: not begun. `gap`: only what lies in the gap below. */
  old?: { start?: true; gap?: true } & Record<string, Json>;
  /** On the way to the first mark, then the mark from which on changes are listed, and its time. */
  base?: string;
  mark?: string;
  at?: string;
  /** The mark ran out: what changed since then is read by its time of change. */
  gap?: { from: string; at: Json };
  /** Place in a table that doesn't track its changes. */
  time?: Json;
}


function streamOf(ctx: Ctx, name: string, account: string, care: Care, table: (name: string) => Promise<Table>, api: Api): Stream {
  /** By time: created for older ones, changed where the table doesn't track its changes. */
  const byTime = (t: Table, column: 'createdon' | 'modifiedon', earliest?: string): Stream =>
    timeStream<Row>(ctx, name, name, {
      earliest,
      page: async ({ from, to, next }) => {
        const r = await api.page(next ?? list(t, between(column, from, to), `${column} desc`), listPrefer);
        return { items: r.value ?? [], next: r['@odata.nextLink'] };
      },
      each: (r) => (isDraft(t, r) ? undefined : toItem(t, r, account, api, care)),
    });

  /** New ones, changes and deletions since the mark. */
  async function* changes(t: Table, s: Place, place: (done?: boolean) => Cursor): AsyncGenerator<Captured | Cursor> {
    for (let saved = true; ; saved = false) {
      const start = ctx.now().toISOString();
      const from = s.mark!;
      let r: Page;
      try {
        r = await api.page(from, changePrefer);
      } catch (err) {
        if (!saved || !markRanOut(err)) throw err;
        s.gap = { from: s.at ?? start, at: null };
        delete s.mark;
        return;
      }
      const ids: string[] = [];
      for (const x of r.value ?? []) {
        if (x.reason !== 'deleted' && !String(x['@odata.context'] ?? '').endsWith('$deletedEntity')) {
          ids.push(String(x[t.key]));
          continue;
        }
        const sourceId = `${name} ${x.id}`;
        care.done(sourceId);
        // The mark makes the version: the same when this page is read once more, another one when a restored record is deleted again.
        if (await ctx.known({ account, sourceId })) yield { sourceId, account, kind: 'deletion', version: `deleted ${sha256(from).slice(0, 12)}`, sentAt: start, original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify(x) }, extra: { type: NAMES[name] ?? name } };
      }
      for (let i = 0; i < ids.length; i += 20) {
        const rows = await api.page(list(t, ids.slice(i, i + 20).map((id) => `${t.key} eq ${id}`).join(' or ')), listPrefer);
        for (const x of rows.value ?? []) if (!isDraft(t, x) && (!ctx.since || x.createdon >= ctx.since)) yield toItem(t, x, account, api, care);
      }
      const more = r['@odata.nextLink'];
      s.mark = more ?? r['@odata.deltaLink'] ?? s.mark;
      if (more) s.run = true;
      else {
        delete s.run;
        s.at = start;
      }
      yield place(!more);
      if (!more) return;
    }
  }

  /** The mark is taken before anything is copied, so that no change falls between. */
  async function* firstMark(t: Table, s: Place, place: () => Cursor): AsyncGenerator<Cursor> {
    s.run = true;
    for (let again = false; !s.mark; ) {
      if (!s.base) s.at = ctx.now().toISOString();
      let r: Page;
      try {
        r = await api.page(s.base ?? `/${t.set}?$select=${t.key}`, changePrefer);
      } catch (err) {
        if (!s.base || again || !markRanOut(err)) throw err;
        again = true;
        delete s.base;
        continue;
      }
      s.base = r['@odata.nextLink'];
      s.mark = r['@odata.deltaLink'];
      if (!s.base && !s.mark) throw new Problem('format', 'Dynamics 365 sent a list of changes without its next place.');
      yield place();
    }
    delete s.run;
  }

  return {
    key: name,
    name: NAMES[name] ?? name,
    async *walk(cursor, older) {
      const t = await table(name);
      let s: Place = cursor ? (structuredClone(cursor) as unknown as Place) : t.tracked ? { old: { start: true } } : { time: null };
      if (!t.tracked) {
        for await (const x of byTime(t, 'modifiedon').walk(s.time ?? null, older && Boolean(s.time))) {
          if (!isCursor(x)) yield x;
          else {
            const c = x.cursor as { run?: Json; old?: Json };
            yield { cursor: { time: x.cursor, ...(c.run ? { run: true } : {}), ...(c.old ? { old: { time: true } } : {}) }, ...(x.done ? { done: true } : {}) };
          }
        }
        return;
      }
      if ('time' in s) s = { old: { start: true } };
      delete s.run;
      if (s.old?.gap) delete s.old;
      const place = (done = false): Cursor => {
        const old = s.old ?? (s.gap ? { gap: true } : undefined);
        return { cursor: structuredClone({ ...s, ...(old ? { old } : {}) }) as unknown as Json, ...(done && !old ? { done: true } : {}) };
      };
      if (s.mark && !older) yield* changes(t, s, place);
      if (!s.mark) yield* firstMark(t, s, place);
      const gap = s.gap;
      if (gap) {
        for await (const x of byTime(t, 'modifiedon', new Date(Date.parse(gap.from) - 600_000).toISOString()).walk(gap.at, true)) {
          if (isCursor(x)) {
            if (x.done) delete s.gap;
            else gap.at = x.cursor;
            yield place(x.done);
          } else yield x;
        }
      }
      if (s.old) {
        for await (const x of byTime(t, 'createdon').walk(s.old.start ? null : s.old, true)) {
          if (isCursor(x)) {
            if (x.done) delete s.old;
            else s.old = x.cursor as Place['old'];
            yield place(x.done);
          } else yield x;
        }
      }
    },
  };
}

const wanted = (ctx: Ctx) => [...new Set(ctx.list('tables').map((t) => t.toLowerCase()))];

export default defineConnector({
  id: 'dynamics365',
  name: 'Microsoft Dynamics 365',
  group: 'notes',
  quietDays: 14,
  fields: [
    { id: 'address', label: 'Address of your Dynamics 365', kind: 'text', help: 'Copy it from the browser when Dynamics 365 is open.', example: address.example, check: checkHost(address) },
    ...appFields,
    {
      id: 'tables',
      label: 'What to copy',
      kind: 'list',
      start: TABLES.join('\n'),
      help: 'The names of the tables, one a line: email, phonecall, appointment and annotation (notes with their files). You can add letter, fax, task, socialactivity or a table of your own.',
      check: (v) => {
        const wrong = v.split(/[\n,;]+/).map((t) => t.trim()).find((t) => t && !/^[a-z][a-z0-9_]*$/i.test(t));
        return wrong ? `"${wrong.slice(0, 60)}" is not the name of a table. It has only letters, digits and "_".` : undefined;
      },
    },
  ],
  setup: [
    appSteps([])[0],
    { ...appSteps([])[2], text: `${appSteps([])[2].text} No API permission is needed.` },
    { text: 'Open the Power Platform admin center as an administrator: Manage, Environments, and choose the environment of your Dynamics 365. Open Settings, Users + permissions, Application users, and press New app user. Press Add an app and choose the app of step 1, then choose the main business unit. If it asks for an e-mail address, enter one of your firm.', link: { label: 'Power Platform admin center', url: 'https://admin.powerplatform.microsoft.com/' } },
    { text: 'In the same window, press the pencil beside Security roles, tick "Service Reader", save, and press Create. This role can read everything and change nothing.', link: { label: 'About application users', url: 'https://learn.microsoft.com/en-us/power-platform/admin/manage-application-users' } },
    { text: 'Fill in the boxes below and press Test.' },
  ],

  async test(ctx) {
    const api = dataverse(ctx);
    if (!wanted(ctx).length) return { ok: false, message: 'Name at least one table, for example email.' };
    await api.who();
    const found: string[] = [];
    const now = ctx.now();
    for (const name of wanted(ctx)) {
      const t = await tableOf(api.http, name);
      await api.page(list(t, between('createdon', new Date(now.getTime() - 30 * 86_400_000).toISOString(), now.toISOString()), 'createdon desc'), listPrefer);
      if (t.tracked) await api.page(`/${t.set}?$select=${t.key}`, changePrefer);
      found.push(`${NAMES[name] ?? name}: ${t.tracked ? 'new, changed and deleted ones' : 'new and changed ones, no deletions'}`);
    }
    if (wanted(ctx).some((n) => FILES.includes(n))) await api.http.json('/activitymimeattachments', { query: { $select: 'activitymimeattachmentid', $top: 1 } });
    return { ok: true, message: `Works. ${found.length} ${found.length === 1 ? 'table' : 'tables'} can be read.`, found };
  },

  async *pull(ctx, cursor) {
    const api = dataverse(ctx);
    const { who } = api;
    const account = (await who()).OrganizationId;
    const tables = new Map<string, Promise<Table>>();
    const table = (name: string) => {
      let t = tables.get(name);
      if (!t) tables.set(name, (t = tableOf(api.http, name)));
      return t;
    };
    /** One table of several. A fault is its own only while Dynamics still answers. */
    const part = (care: Care, s: Stream): Stream => partOf(care, s, who);
    yield* careful(ctx, cursor, {
      probe: who,
      walk: (care, at) => walkMany(ctx, at, wanted(ctx).map((n) => part(care, streamOf(ctx, n, account, care, table, api)))),
      again: async (id, care) => {
        const [name, guid] = id.split(' ');
        const t = await table(name);
        const r = (await api.page(list(t, `${t.key} eq ${guid}`), listPrefer)).value?.[0];
        if (!r) throw new Problem('gone', 'This record no longer exists.');
        return toItem(t, r, account, api, care);
      },
    });
  },
});
