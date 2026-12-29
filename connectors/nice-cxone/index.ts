/** NICE CXone: every finished contact of a contact center, and what was recorded or written in it. */
import { defineConnector, Problem, type Captured, type Ctx, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { isoDate } from '../../core/ids.js';
import { jwtClaims } from '../../core/oauth.js';
import type { TimeWalk } from '../../core/paging.js';
import { htmlToText } from '../../core/text.js';
import { againStream, callTitle, foundAt, fromLast, notAPage, olderStream, OVERLAP, phone, spoken, withCalls, withoutProof, type Calls, type Missing, type Part } from '../_shared/calls.js';
import { inPieces, timeStream, walkMany } from '../../core/many.js';

interface Contact {
  readonly contactId: number | string;
  readonly masterContactId?: number | string;
  readonly contactStartDate: string;
  readonly lastUpdateTime?: string;
  readonly mediaTypeId?: number;
  readonly mediaTypeName?: string;
  readonly mediaSubTypeName?: string | null;
  readonly fromAddress?: string | null;
  readonly toAddress?: string | null;
  readonly agentId?: number;
  readonly firstName?: string | null;
  readonly lastName?: string | null;
  readonly isOutbound?: boolean;
  readonly isLogged?: boolean;
  readonly totalDurationSeconds?: number;
  readonly endReason?: string;
  readonly abandoned?: boolean;
  readonly dispositionNotes?: string | null;
  readonly skillName?: string;
  readonly teamName?: string;
  readonly campaignName?: string;
  readonly tags?: ReadonlyArray<{ readonly tagName?: string }>;
}
interface Interaction {
  readonly mediaType?: string;
  readonly channelType?: string;
  readonly startTime?: string;
  readonly endTime?: string;
  readonly data?: {
    readonly fileToPlayUrl?: string | null;
    readonly participantDataList?: ReadonlyArray<{ readonly participantType?: string; readonly agentName?: string | null }>;
    readonly participants?: ReadonlyArray<{ readonly participantType?: string; readonly participantName?: string | null }>;
    readonly messages?: ReadonlyArray<{ readonly participantType?: string; readonly participantName?: string | null; readonly text?: string; readonly timeStamp?: string }>;
    readonly content?: { readonly sentTime?: string; readonly from?: string; readonly to?: readonly string[]; readonly cc?: readonly string[]; readonly bcc?: readonly string[]; readonly subject?: string; readonly body?: string };
    readonly segmentsDataList?: ReadonlyArray<{ readonly directionType?: string }>;
  };
}
/** The answer comes with every interaction as it is, or inside of an object named "Interaction". */
interface Playback {
  readonly contactId?: string;
  readonly interactions?: ReadonlyArray<Interaction | { readonly Interaction: Interaction }>;
}

/** A contact with recordings costs several requests, and the place is saved after each page. */
const PAGE = 40;
const CLOUDS: Readonly<Record<string, string>> = { world: 'https://cxone.niceincontact.com', gov: 'https://cxone-gov.niceincontact.com', uk: 'https://nicecxone-sov2.uk', eu: 'https://nicecxone-sov1.eu' };
const [EMAIL, CHAT, CALL, VOICEMAIL, DIGITAL] = [1, 3, 4, 5, 9];
const isVoice = (c: Contact): boolean => c.mediaTypeId === CALL || c.mediaTypeId === VOICEMAIL;

interface Tenant {
  readonly id: string;
  readonly reports: Http;
  readonly media: Http;
}

/** Signs in with the access key, and asks NICE where this company's data is. */
async function cxone(ctx: Ctx): Promise<Tenant> {
  const issuer = CLOUDS[ctx.field('cloud')] ?? CLOUDS.world;
  let token = '';
  let until = 0;
  let id = '';
  const signIn = async (fresh: boolean): Promise<string> => {
    if (!fresh && ctx.now().getTime() < until) return token;
    const http = ctx.http.with({ explain: ({ status }) => (status === 400 || status === 401 ? new Problem('key', 'NICE refused the sign-in. Check the client ID and secret from NICE, and the access key and its secret.', { status }) : undefined) });
    const a = await http.json<{ access_token?: string; id_token?: string; expires_in?: number }>(`${issuer}/auth/token`, {
      auth: { basic: [ctx.field('clientId'), ctx.field('clientSecret')] },
      form: { grant_type: 'password', username: ctx.field('accessKey'), password: ctx.field('accessSecret') },
    });
    if (!a.access_token) throw new Problem('format', 'NICE answered the sign-in without a token.');
    token = `Bearer ${a.access_token}`;
    // Good for an hour; a new one is asked for ten minutes early.
    until = ctx.now().getTime() + Math.max(60, (a.expires_in ?? 3600) - 600) * 1000;
    id = String(jwtClaims(a.id_token ?? '').tenantId ?? jwtClaims(a.access_token).tenantId ?? '');
    return token;
  };
  await signIn(true);
  if (!id) throw new Problem('format', 'NICE didn\'t say to which company this access key belongs.');
  const { api_endpoint } = await ctx.http.json<{ api_endpoint?: string }>(`${issuer}/.well-known/cxone-configuration`, { query: { tenantId: id } });
  const host = api_endpoint && URL.canParse(api_endpoint) ? new URL(api_endpoint) : undefined;
  if (host?.protocol !== 'https:' || !/(^|\.)(niceincontact\.com|nice-incontact\.com|nicecxone-sov2\.uk|nicecxone-sov1\.eu)$/.test(host.hostname)) throw new Problem('format', 'NICE gave no address for the data of this company.');
  const slow = (status: number, headers: Headers): Problem | undefined => (status === 429 && !headers.get('retry-after') ? new Problem('limit', 'NICE asks for a pause.', { status, retryAt: new Date(ctx.now().getTime() + 60_000) }) : undefined);
  return {
    id,
    reports: ctx.http.with({
      base: `${host.origin}/incontactapi/services/v33.0`,
      auth: signIn,
      explain: ({ status, headers }) => (status === 403 ? new Problem('permission', 'NICE refused the list of contacts. Give the role of the archive\'s user the rights to the reporting API (step 2).', { status }) : slow(status, headers)),
    }),
    media: ctx.http.with({
      base: `${host.origin}/media-playback/v1`,
      auth: signIn,
      explain: ({ status, headers, json }) => {
        const code = Number((json as { internalCode?: number } | undefined)?.internalCode);
        // These say something about one interaction, not about the sign-in or the service.
        if (code === 8300) return new Problem('gone', 'NICE blocks this recording because of the compliance rules of the company.', { status });
        if (code === 8401) return new Problem('gone', 'NICE can\'t give out this recording. It can be played and downloaded in the CXone Player.', { status });
        if (status === 404) return new Problem('gone', 'NICE has no recording of this contact, or has moved it to long-term storage.', { status });
        if (status === 403) return new Problem('permission', 'NICE refused a recording. Give the role of the archive\'s user the right "Search & Playback, Player, Play/download recordings: Play Any", or choose "No" for recordings in this connection.', { status });
        return slow(status, headers);
      },
    }),
  };
}

type Times = { readonly from: string; readonly to: string; readonly page: number };
async function contacts(http: Http, query: Record<string, string>, page: number): Promise<{ items: readonly Contact[]; more: boolean }> {
  const a = await http.json<{ completedContacts?: readonly Contact[]; totalRecords?: number }>('/contacts/completed', { query: { ...query, top: PAGE, skip: (page - 1) * PAGE } });
  const items = a.completedContacts ?? [];
  return { items, more: page * PAGE < (a.totalRecords ?? 0) || items.length === PAGE };
}
const byStart = (http: Http) => (r: Times) => contacts(http, { startDate: r.from, endDate: r.to, orderBy: 'contactStartDate asc' }, r.page);
/** By the last change, because a contact can be open for days before it is finished. */
const byChange = (http: Http) => (r: Times) => contacts(http, { updatedSince: new Date(Date.parse(r.from) - 1000).toISOString(), orderBy: 'lastUpdateTime asc' }, r.page);

export default defineConnector({
  id: 'nice-cxone',
  name: 'NICE CXone',
  group: 'voice',
  fields: [
    { id: 'cloud', label: 'Cloud', kind: 'choice', start: 'world', choices: [{ value: 'world', label: 'Usual cloud (cxone.niceincontact.com)' }, { value: 'gov', label: 'FedRAMP cloud (cxone-gov.niceincontact.com)' }, { value: 'uk', label: 'UK sovereign cloud (nicecxone-sov2.uk)' }, { value: 'eu', label: 'EU sovereign cloud (nicecxone-sov1.eu)' }] },
    { id: 'clientId', label: 'Client ID from NICE', kind: 'text' },
    { id: 'clientSecret', label: 'Client secret from NICE', kind: 'secret' },
    { id: 'accessKey', label: 'Access key ID', kind: 'secret' },
    { id: 'accessSecret', label: 'Access key secret', kind: 'secret' },
    { id: 'media', label: 'Copy recordings, chats and emails', kind: 'choice', choices: [{ value: 'yes', label: 'Yes, the Media Playback API is in our contract with NICE' }, { value: 'no', label: 'No, only the list of contacts' }], help: 'NICE charges for the Media Playback API, and can bill its use afterwards if it isn\'t in your contract. The list of contacts needs nothing extra.' },
  ],
  setup: [
    { text: 'Fill in NICE\'s form to register an application: a back-end app for a single tenant, sign-in method client_secret_basic, with the Reporting API and the Media Playback API. NICE needs 2 to 3 business days, and sends a client ID and a client secret. Ask your contact at NICE first to put the Media Playback API into your contract: it is charged.', link: { label: 'NICE: getting started', url: 'https://developer.nicecxone.com/documentation/getting-started' } },
    { text: 'In CXone open Admin, Security, Roles and Permissions, New Role. Give the role for the archive the right "Search & Playback, Player, Play/download recordings: Play Any", the rights to the reporting API, and "My Access Key: Edit". In the same role look at the tab Restrict Data: nothing may be limited there. Otherwise contacts of other teams or campaigns are missing here, and NICE doesn\'t say so. Press Save & Activate. Then open Employees, New Employee: a user only for the archive with this role and without a login authenticator. Clear all boxes under Attribute, so that NICE doesn\'t charge for this user.', link: { label: 'NICE: rights for recordings', url: 'https://help.nicecxone.com/content/recording/mediaplaybacksapis.htm' } },
    { text: 'Open this user, Security, Access Keys, Add access key (in some versions Generate New Access Key), then Show Secret Key. The secret is shown only once. Copy both into the fields, and press Save in CXone.' },
    { text: 'Press Test, then Save.' },
  ],

  async test(ctx) {
    const { reports, media } = await cxone(ctx);
    const now = ctx.now().getTime();
    const { items, more } = await byStart(reports)({ from: new Date(now - 7 * 86_400_000).toISOString(), to: new Date(now).toISOString(), page: 1 });
    const one = items.find((c) => isVoice(c) && c.isLogged);
    if (one && ctx.field('media') !== 'no') {
      try {
        await playback(media, one);
      } catch (err) {
        if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
      }
    }
    return { ok: true, message: `Works. In the last 7 days there were ${items.length}${more ? ' or more' : ''} finished contacts.${one ? '' : ' None of them was recorded, so the right to recordings couldn\'t be tried.'}` };
  },

  async *pull(ctx, cursor) {
    const started = ctx.now();
    const tenant = await cxone(ctx);
    const { reports } = tenant;
    const withMedia = ctx.field('media') !== 'no';
    /** `late`: asks for recordings of known contacts, too. */
    const each = (kit: Calls, late: boolean) => {
      const asked = new Set<string>();
      return async (c: Contact): Promise<Captured[]> => {
        const master = masterOf(c);
        const out = [await contactItem(kit, tenant.id, c)];
        if (withMedia && !asked.has(master)) {
          asked.add(master);
          if (late || !(await ctx.known({ account: tenant.id, sourceId: `media ${master}` }))) out.push(await mediaItem(ctx, tenant, kit, c));
        }
        return out.filter((i): i is Captured => i !== undefined);
      };
    };
    const old = inPieces<Contact>(30, fromLast<Contact>((c) => isoDate(c.contactStartDate), byStart(reports)));
    yield* withCalls(ctx, cursor, {
      probe: () => contacts(reports, { startDate: new Date(started.getTime() - 60_000).toISOString(), endDate: started.toISOString() }, 1),
      walk: (kit, at) => {
        const news: TimeWalk<Contact> = {
          overlapMinutes: OVERLAP,
          earliest: started.toISOString(),
          page: fromLast<Contact>((c) => isoDate(c.lastUpdateTime ?? undefined), byChange(reports)),
          each: each(kit, false),
        };
        return walkMany(ctx, at, [timeStream(ctx, 'contacts', 'Contacts', news), olderStream(ctx, 'older', 'Older contacts', { page: old, each: each(kit, false), earliest: ctx.since ?? '2010-01-01T00:00:00Z' }), againStream(ctx, 'again', 'Recordings', { page: old, each: each(kit, true) })]);
      },
      async again(key, kit) {
        const [start, id] = key.split(' ');
        return mediaItem(ctx, tenant, kit, await foundAt(old, start, (c) => String(c.contactId) === id));
      },
    });
  },
});

const masterOf = (c: Contact): string => String(c.masterContactId ?? c.contactId);
const person = (address: string | undefined, name?: string): Person[] => (address || name ? [{ ...(name ? { name } : {}), ...(address ? { address } : {}) }] : []);
const addressOf = (a: string | null | undefined): string | undefined => (a?.includes('@') ? a.toLowerCase() : phone(a));

/** Both sides of a contact: the agent and the other person. */
function sides(c: Contact): { sender?: Person; recipients: Person[]; direction: 'in' | 'out' } {
  const agent = [c.firstName, c.lastName].filter(Boolean).join(' ') || undefined;
  const out = Boolean(c.isOutbound);
  return { sender: person(addressOf(c.fromAddress), out ? agent : undefined)[0], recipients: person(addressOf(c.toAddress), out ? undefined : agent), direction: out ? 'out' : 'in' };
}

function contactItem(kit: Calls, account: string, c: Contact): Promise<Captured | undefined> {
  const s = sides(c);
  const seconds = Math.round(c.totalDurationSeconds ?? 0);
  const type = c.mediaSubTypeName || c.mediaTypeName || 'Contact';
  const title = isVoice(c) ? callTitle(s.direction, seconds, c.mediaTypeId === VOICEMAIL ? 'voicemail' : c.abandoned ? 'abandoned' : undefined) : `${type}, ${s.direction === 'in' ? 'incoming' : 'outgoing'}`;
  const tags = (c.tags ?? []).map((t) => t.tagName ?? '').filter(Boolean);
  const extra = { type, seconds, skill: c.skillName, team: c.teamName, campaign: c.campaignName, ended: c.endReason, tags: tags.join(', ') };
  return kit.item(
    {
      account,
      sourceId: `contact ${c.contactId}`,
      kind: isVoice(c) ? 'call' : 'message',
      ...s,
      sentAt: isoDate(c.contactStartDate),
      conversation: { id: masterOf(c) },
      title,
      text: c.dispositionNotes ? `Note: ${c.dispositionNotes}` : undefined,
      original: { name: 'contact.json', type: 'application/json', data: JSON.stringify(c) },
      extra: Object.fromEntries(Object.entries(extra).filter((e): e is [string, string | number] => e[1] !== undefined && e[1] !== '')),
    },
    { seconds, notes: c.dispositionNotes ?? '', ended: c.endReason, tags },
    c.mediaTypeId === DIGITAL ? [{ name: 'messages', reason: 'The words of this contact aren\'t copied. NICE gives them out only through its Digital Engagement API, which this connection doesn\'t use.' }] : [],
  );
}

const playback = (http: Http, c: Contact): Promise<Playback> => http.json('/contacts', { query: { 'acd-call-id': masterOf(c), 'media-type': 'all', 'exclude-waveforms': 'true', 'exclude-qm-categories': 'true' } });

/** What was said and written in the whole contact, with everybody it was handed on to. */
async function mediaItem(ctx: Ctx, tenant: Tenant, kit: Calls, c: Contact): Promise<Captured | undefined> {
  // A call that wasn't recorded has nothing to ask for.
  if (isVoice(c) && c.isLogged === false) return undefined;
  const r = await kit.attempt(() => playback(tenant.media, c));
  const parts: Array<Part | Missing> = [];
  const all = 'value' in r ? (r.value.interactions ?? []).map((i): Interaction => ('Interaction' in i ? i.Interaction : i)) : [];
  // Written contacts often have no recording; for a recorded call its absence is said.
  const again = `${isoDate(c.contactStartDate) ?? c.contactStartDate} ${c.contactId}`;
  if (!all.length) {
    if (!isVoice(c) || !c.isLogged) {
      if ('reason' in r && r.again) kit.later(again, { kind: isVoice(c) ? 'call' : 'message', sentAt: isoDate(c.contactStartDate) }, { name: 'What was written or recorded', ...r });
      return undefined;
    }
    parts.push({ name: 'recording', ...('reason' in r ? r : { reason: 'NICE gave no recording for this call.' }), soon: true });
  }
  const names = new Set<string>();
  const text: string[] = [];
  for (const [n, i] of all.entries()) {
    const url = i.data?.fileToPlayUrl;
    const written = /^(chat|email)/i.test(i.mediaType ?? '');
    if (url) {
      const ending = URL.canParse(url) ? (/\.([a-z0-9]{2,4})$/i.exec(new URL(url).pathname)?.[1].toLowerCase() ?? 'mp4') : 'mp4';
      const word = /^email/i.test(i.mediaType ?? '') ? 'email' : written ? 'chat' : 'recording';
      let name = `${word}.${ending}`;
      for (let k = 2; names.has(name); k++) name = `${word} ${k}.${ending}`;
      names.add(name);
      parts.push({ name, type: ending === 'mp4' ? 'video/mp4' : undefined, key: `${n} ${i.startTime ?? ''}`, open: () => sound(ctx, tenant.media, c, n, url, written) });
    } else if (!written) parts.push({ name: `recording ${n + 1}`, reason: 'NICE gave no file for this part of the call.', soon: true });
    const mail = i.data?.content;
    if (mail) text.push([mail.subject ? `Subject: ${mail.subject}` : '', /<[a-z][\s\S]*>/i.test(mail.body ?? '') ? htmlToText(mail.body!) : (mail.body ?? '')].filter(Boolean).join('\n\n'));
    if (i.data?.messages?.length) text.push(spoken(i.data.messages.map((m) => ({ who: m.participantName || (m.participantType === 'AGENT' ? 'Agent' : 'Customer'), text: m.text }))));
  }
  const s = sides(c);
  const mail = all.find((i) => i.data?.content)?.data?.content;
  const first = all.map((i) => i.startTime ?? '').filter(Boolean).sort()[0];
  const agents = [...new Set(all.flatMap((i) => [...(i.data?.participantDataList ?? []).map((p) => p.agentName), ...(i.data?.participants ?? []).filter((p) => p.participantType === 'AGENT').map((p) => p.participantName)]).filter((x): x is string => Boolean(x)))];
  const seconds = Math.round(all.reduce((sum, i) => sum + Math.max(0, (Date.parse(i.endTime ?? '') - Date.parse(i.startTime ?? '')) / 1000 || 0), 0));
  const words = text.filter(Boolean).join('\n\n');
  return kit.item(
    {
      account: tenant.id,
      sourceId: `media ${masterOf(c)}`,
      kind: isVoice(c) ? 'recording' : 'message',
      sender: mail?.from ? { address: mail.from.toLowerCase() } : s.sender,
      recipients: mail ? [...(mail.to ?? []), ...(mail.cc ?? []), ...(mail.bcc ?? [])].map((address) => ({ address: address.toLowerCase() })) : s.recipients,
      sentAt: isoDate(mail?.sentTime ?? first ?? c.contactStartDate),
      direction: s.direction,
      conversation: { id: masterOf(c) },
      title: isVoice(c) ? `Recording: ${callTitle(s.direction, seconds)}` : mail?.subject || (c.mediaTypeId === EMAIL ? 'Email' : c.mediaTypeId === CHAT ? 'Chat' : c.mediaSubTypeName || c.mediaTypeName || 'Conversation'),
      text: words || undefined,
      original: { name: 'interactions.json', type: 'application/json', data: withoutProof('value' in r ? r.value : { contactId: masterOf(c), interactions: [] }, /^(fileToPlayUrl|videoImageUrl)$/) },
      extra: { ...(agents.length ? { agents: agents.join(', ') } : {}), ...(seconds ? { seconds } : {}) },
    },
    { words, parts: all.length },
    parts,
    // Recordings are ready some time after the end, and a contact can last for days.
    isoDate(c.lastUpdateTime ?? c.contactStartDate),
    again,
  );
}


/** Links work for half an hour. If one has run out, the contact is asked for again. */
async function sound(ctx: Ctx, http: Http, c: Contact, n: number, url: string, written: boolean): Promise<AsyncIterable<Uint8Array>> {
  const files = ctx.http.with({ explain: ({ status }) => (status === 401 || status === 403 ? new Problem('service', 'The address NICE gave for this file doesn\'t open.', { status }) : undefined) });
  const get = async (address: string) => (written ? files.stream(address) : notAPage(await files.stream(address)));
  try {
    return await get(url);
  } catch (err) {
    if (!(err instanceof Problem) || (err.kind !== 'gone' && ![401, 403].includes(err.more.status ?? 0))) throw err;
    const i = (await playback(http, c)).interactions?.[n];
    const again = i && ('Interaction' in i ? i.Interaction : i).data?.fileToPlayUrl;
    if (!again) throw err;
    return get(again);
  }
}
