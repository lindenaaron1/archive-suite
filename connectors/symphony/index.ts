/**
 * The content export of Symphony. Symphony puts all messages of a company into locked files, by a plan an administrator
 * sets. Every file is kept as it came. With the PGP key of the export, smaller ones are opened too, for the search.
 */
import { defineConnector, Problem, type Bytes, type Captured, type Ctx, type Cursor, type Json } from '../../core/contract.js';
import { emailItem } from '../../core/email.js';
import { TIME_UP, type Http } from '../../core/http.js';
import { isoDate, sha256 } from '../../core/ids.js';
import { signJwt } from '../../core/oauth.js';
import { MOST_OPENED, openPgp, type PgpKey } from '../../core/pgp.js';
import { htmlToText, tidyText, typeOfName } from '../../core/text.js';
import { openZip, type RandomAccess, type ZipEntry } from '../../core/zip.js';
import { checkHost, ownHost } from '../../core/careful/address.js';
import { careful, type Care } from '../../core/careful/care.js';
import { sturdy } from '../../core/careful/sturdy.js';
import { oneFile } from '../_shared/calls.js';

interface ExportFile {
  readonly id: string;
  readonly name?: string;
  readonly size?: number;
  readonly uploadTime?: string;
  readonly contentType?: string;
  readonly integrityHash?: string;
  readonly encryption?: { readonly encryptionKeyId?: string; readonly alg?: string };
  readonly typeSpecificMetadata?: { readonly jobType?: string; readonly fileFormat?: string; readonly startTime?: string; readonly endTime?: string; readonly generationDate?: string };
}
interface State {
  /** Upload time of the last file seen. */
  after?: string;
  /** Tells whether the PGP key is another one than last time. */
  key?: string;
  /** All files are gone through once more, because the PGP key is new. */
  all?: true;
  /** How far that is: all files up to this upload time, and these ones of exactly this time. */
  opened?: { at: string; ids: string[] };
  /** The export file the last run ended in, and how many of the files inside are done. */
  in?: { id: string; n: number };
}

const ADDRESS = { end: '.symphony.com', example: 'garden.symphony.com' };
const TYPE = 'ContentExport';
const PAGE = 100;
const MB = 1024 * 1024;
/** A message larger than this is kept as a file. */
const MOST_MAIL = 50 * MB;
/** So much of one file inside is read for the search. */
const MOST_WORDS = 8 * MB;
const DAY = 86_400_000;
/** After so many files inside, or so much time, a place to go on from is saved. */
const MANY = 100;
const LONG = 20_000;

const host = (ctx: Pick<Ctx, 'field'>) => ownHost(ctx.field('address'), ADDRESS);
const isLocked = (f: ExportFile) => /\.(pgp|gpg)$/i.test(f.name ?? '') || /pgp/i.test(f.contentType ?? '');
const needsRole = (status: number) => new Problem('permission', 'Symphony doesn\'t let this service account read the export files. Give it the role Content Export Reader, as in step 3.', { status });

/** Symphony takes only this kind of signature (RS512), and only for five minutes. */
const proof = (ctx: Ctx): string =>
  signJwt({ algorithm: 'RS512', key: ctx.field('privateKey'), claims: { sub: ctx.field('user').trim(), exp: Math.floor(ctx.now().getTime() / 1000) + 240 } });

function connect(ctx: Ctx): Http {
  const base = `https://${host(ctx)}`;
  const door = ctx.http.with({
    base: `${base}/login`,
    explain: ({ status }) =>
      status === 401
        ? new Problem('key', 'Symphony refused the sign-in. Check the user name of the service account, and that the public key from step 1 is stored with it.', { status })
        : status === 403
          ? needsRole(status)
          : undefined,
  });
  let token: { value: string; until: number } | undefined;
  return ctx.http.with({
    base,
    explain: ({ status }) => (status === 403 ? needsRole(status) : undefined),
    auth: async (fresh) => {
      if (fresh || !token || token.until < ctx.now().getTime()) {
        const session = await door.json<{ token?: string }>('/pubkey/authenticate', { json: { token: proof(ctx) } });
        if (!session?.token) throw new Problem('format', 'Symphony answered the sign-in without a token.');
        const a = await door.json<{ access_token?: string; expires_in?: number }>('/idm/tokens', { method: 'POST', query: { scope: 'sym-files' }, headers: { sessionToken: session.token } });
        if (!a?.access_token) throw new Problem('format', 'Symphony answered the sign-in without a token.');
        token = { value: a.access_token, until: ctx.now().getTime() + Math.max(60, (a.expires_in ?? 3600) - 120) * 1000 };
      }
      return `Bearer ${token.value}`;
    },
  });
}

async function list(http: Http, query: Record<string, string | number | undefined>): Promise<{ files: ExportFile[]; total?: number }> {
  const { body, headers } = await http.jsonWithHeaders<ExportFile[]>('/files/v1/', { query: { type: TYPE, pageSize: PAGE, sortBy: 'uploadTime', ...query } });
  if (!Array.isArray(body) || body.some((f) => !f?.id)) throw new Problem('format', 'Symphony answered with something else than a list of files.');
  const total = headers.get('x-total-count');
  return { files: body, total: total ? Number(total) : undefined };
}

/** The file from the address Symphony gives for it. That address is open to everybody who has it, and gets no key. */
async function download(ctx: Ctx, http: Http, id: string): Promise<AsyncGenerator<Uint8Array>> {
  const broken = () => new Problem('network', 'The connection to Symphony broke off. It is tried again by itself.');
  const answer = (await http.stream(`/files/v1/${encodeURIComponent(id)}`, { query: { type: TYPE } }))[Symbol.asyncIterator]();
  const next = () => answer.next().catch(() => Promise.reject(broken()));
  const first = await next();
  if (first.done) throw broken();
  // The answer names the address, or already leads to it. A ZIP or PGP file never starts with this sign.
  if (first.value[0] !== 0x7b) {
    return (async function* () {
      try {
        yield first.value;
        for (let r = await answer.next(); !r.done; r = await answer.next()) yield r.value;
      } finally {
        await answer.return?.();
      }
    })();
  }
  const parts = [first.value];
  let size = first.value.length;
  for (let r = await next(); !r.done && size < MB; r = await next()) size += parts[parts.push(r.value) - 1].length;
  let url: unknown;
  try {
    url = (JSON.parse(Buffer.concat(parts).toString('utf8')) as { signedUrl?: unknown }).signedUrl;
  } catch {
    // Told below.
  }
  if (typeof url !== 'string' || !url) throw new Problem('service', 'Symphony didn\'t name an address for this file.');
  const store = ctx.http.with({ explain: ({ status }) => ([400, 401, 403].includes(status) ? new Problem('service', `The address Symphony gave for this file didn't work (${status}).`, { status }) : undefined) });
  const file = await store.stream(url);
  return (async function* () {
    yield* file;
  })();
}

/** All of it in pieces, or nothing if it is larger than can be opened. */
async function whole(from: Bytes): Promise<Uint8Array[] | undefined> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const p of from instanceof Uint8Array ? [from] : from) {
    size += p.length;
    if (size > MOST_OPENED) return undefined;
    parts.push(p);
  }
  return parts;
}

/** Reads from pieces without putting them together: a large file would need its room twice. */
function inPieces(parts: readonly Uint8Array[]): RandomAccess {
  const starts: number[] = [];
  let size = 0;
  for (const p of parts) {
    starts.push(size);
    size += p.length;
  }
  return {
    size,
    async read(from, to) {
      let i = 0;
      for (let high = parts.length - 1; i < high; ) {
        const middle = Math.ceil((i + high) / 2);
        if (starts[middle] <= from) i = middle;
        else high = middle - 1;
      }
      const out: Uint8Array[] = [];
      for (; i < parts.length && starts[i] < to; i++) out.push(parts[i].subarray(Math.max(0, from - starts[i]), to - starts[i]));
      return out.length === 1 ? out[0] : Buffer.concat(out);
    },
  };
}

/** The words of a file whose exact form Symphony doesn't describe in public. */
function words(name: string, data: Buffer): string | undefined {
  if (!/\.(xml|html?|json|txt|csv)$/i.test(name)) return undefined;
  const raw = data.toString('utf8');
  if (!/\.(xml|html?)$/i.test(name)) return tidyText(raw).text;
  return htmlToText(raw.replace(/<!\[CDATA\[|\]\]>/g, ' ').replace(/<\/[^<>]{1,200}>/g, '$&<br>'));
}

const isZip = async (d: RandomAccess) => d.size > 3 && Buffer.from(await d.read(0, 2)).toString('latin1') === 'PK';
const TOO_LARGE_TO_OPEN = `It holds more than ${MOST_OPENED / MB} MB. That is too much to be opened here.`;
const lastName = (name: string) => name.split('/').at(-1) || name;

/** The PGP key, if one is entered. Throws in plain words if it can't be opened itself. */
async function goodPgpKey(ctx: Ctx): Promise<PgpKey | undefined> {
  const privateKey = ctx.field('pgpKey').trim();
  if (!privateKey) return undefined;
  const key = { privateKey, passphrase: ctx.field('pgpPassphrase') };
  try {
    await openPgp(new Uint8Array([0]), key);
  } catch (err) {
    if (err instanceof Problem && err.kind === 'setup') throw err;
  }
  return key;
}

export default defineConnector({
  id: 'symphony',
  name: 'Symphony',
  group: 'chat',
  everyMinutes: 60,
  quietDays: 8,
  fields: [
    { id: 'address', label: 'Address of your Symphony', kind: 'text', help: 'What you see in the browser when you use Symphony.', example: 'garden.symphony.com', check: checkHost(ADDRESS) },
    { id: 'user', label: 'User name of the service account', kind: 'text', help: 'From step 2.', example: 'archive' },
    { id: 'privateKey', label: 'Private key of the service account', kind: 'secret-file', help: 'The file archive-key from step 1. It begins with "-----BEGIN PRIVATE KEY-----".', check: (v) => (/-----BEGIN (RSA )?PRIVATE KEY-----/.test(v) ? undefined : 'This is not the private key. It begins with "-----BEGIN PRIVATE KEY-----".') },
    { id: 'pgpKey', label: 'PGP key of the export', kind: 'secret-file', optional: true, help: 'The private key your company opens its export files with. With it the messages can be searched. Without it the files are kept locked.', check: (v) => (!v.trim() || v.includes('PGP PRIVATE KEY BLOCK') ? undefined : 'This is not a private PGP key. It begins with "-----BEGIN PGP PRIVATE KEY BLOCK-----".') },
    { id: 'pgpPassphrase', label: 'Passphrase of the PGP key', kind: 'secret', optional: true, help: 'Only if the PGP key has one.' },
  ],
  setup: [
    { text: 'Make a pair of keys on your computer. Open the Terminal (on Windows: PowerShell) and enter: ssh-keygen -t rsa -b 4096 -m PKCS8 -f archive-key    Press Enter twice when it asks for a passphrase. Then enter: ssh-keygen -e -m PKCS8 -f archive-key.pub    It shows the public key, from "-----BEGIN PUBLIC KEY-----" to "-----END PUBLIC KEY-----". Copy all of it.' },
    { text: 'As an administrator open the Admin Portal of Symphony, then Create an account, Service Account. Enter a name and a user name, for example archive. Paste the public key into the box under Authentication.', link: { label: 'How Symphony describes it', url: 'https://docs.developers.symphony.com/bots/authentication/rsa-authentication' } },
    { text: 'Give the service account the role Content Export Reader, and no other role that can be left out. Press Create.' },
    { text: 'Look in the Admin Portal whether a content export is planned. If not, plan one for every day. EML is the best format here, because each message can then be shown by itself. If the export files can\'t be fetched by program yet, ask Symphony to turn that on for your company.', link: { label: 'What Symphony says about the export files', url: 'https://rest-api.symphony.com/main/content-export-files' } },
    { text: 'Enter the address, the user name and the private key below. The private key is in the file archive-key, in the folder the Terminal shows. If your company has the PGP key of the export, enter it too. Then press Test, and delete the file archive-key from your computer.' },
  ],

  async test(ctx) {
    const http = connect(ctx);
    const { files, total } = await list(http, { sortOrder: 'desc', page: 1 });
    const key = await goodPgpKey(ctx);
    // Whether files may be fetched too shows only with a file. Its first piece is enough.
    if (files[0]) {
      const file = await download(ctx, http, files[0].id);
      await file.next();
      await file.return(undefined);
    }
    const n = Math.max(total ?? 0, files.length);
    const locked = files.some(isLocked) && !key;
    return {
      ok: true,
      message: n ? `Works. Found ${n} export file${n === 1 ? '' : 's'}.${locked ? ' They are locked and are kept like that, because no PGP key is entered.' : ''}` : 'Works, but there are no export files yet. Look in step 4 whether an export is planned.',
      found: files.slice(0, 10).map((f) => f.name ?? f.id),
    };
  },

  async *pull(ctx, cursor) {
    const http = connect(ctx);
    const probe = () => list(http, { page: 1, pageSize: 1 });
    const alone = oneFile(ctx, probe);
    // Symphony gives no number for the company itself. Its address is the only fixed name.
    const account = host(ctx);
    let key: PgpKey | undefined;
    let badKey: unknown;
    try {
      key = await goodPgpKey(ctx);
    } catch (err) {
      badKey = err;
    }

    /** Files that were tried and can't be opened, and why. */
    const closed = new Map<string, string>();

    function toItem(f: ExportFile, care: Care): Captured {
      const why = closed.get(f.id);
      const m = f.typeSpecificMetadata ?? {};
      const name = f.name ?? `${f.id}.zip`;
      return {
        account,
        sourceId: f.id,
        version: f.integrityHash ?? 'file',
        kind: 'file',
        sentAt: isoDate(f.uploadTime),
        title: name,
        text: ['Content export of Symphony', m.startTime && m.endTime ? `${m.startTime} to ${m.endTime}` : m.generationDate].filter(Boolean).join('\n'),
        original: { name: 'details.json', type: 'application/json', data: JSON.stringify(f) },
        attachments: [care.file(f.id, name, f.contentType, () => alone(() => download(ctx, http, f.id)), f.size)],
        extra: { ...(m.fileFormat ? { format: m.fileFormat } : {}), ...(m.jobType ? { job: m.jobType } : {}), ...(f.encryption?.encryptionKeyId ? { lockedWithKey: f.encryption.encryptionKeyId } : {}), ...(why ? { notOpened: why } : {}) },
      };
    }

    async function entry(f: ExportFile, e: ZipEntry, n: number): Promise<Captured> {
      const sentAt = isoDate(f.typeSpecificMetadata?.endTime) ?? isoDate(f.uploadTime);
      if (/\.eml$/i.test(e.name) && e.size <= MOST_MAIL) {
        const raw = await e.bytes(MOST_MAIL);
        try {
          // Two exports can hold the same message, or more of the same conversation under the same number.
          const mail = await emailItem(raw, { account, version: sha256(raw).slice(0, 16), sentAt, extra: { exportFile: f.name ?? f.id } });
          // Whose message it is can't be told from an export of the whole company.
          return { ...mail, direction: undefined, versionAt: isoDate(f.uploadTime) };
        } catch {
          // Then it is kept as a file.
        }
      }
      const name = lastName(e.name);
      return {
        account,
        sourceId: `${f.id} ${n} ${e.name}`.slice(0, 500),
        version: 'file',
        kind: 'file',
        sentAt,
        conversation: { id: f.id, name: f.name },
        title: name,
        text: e.size <= MOST_WORDS ? words(name, Buffer.from(await e.bytes(MOST_WORDS))) : undefined,
        original: { name: 'details.json', type: 'application/json', data: JSON.stringify({ exportFile: f, path: e.name, size: e.size, modified: e.modified }) },
        attachments: [{ name, type: typeOfName(name), data: async () => e.stream() }],
        extra: { exportFile: f.name ?? f.id, ...(e.size > MOST_WORDS ? { notSearchable: 'Too large to be read for the search.' } : {}) },
      };
    }

    /**
     * What is in an export file, one by one, and now and then the number of files that are done. `done`: so many were
     * done before. Nothing if it is locked and there is no key, or if it is too large.
     */
    async function* inside(f: ExportFile, care: Care, done = 0): AsyncGenerator<Captured | number> {
      if (isLocked(f) && !key) return;
      if ((f.size ?? 0) > MOST_OPENED) return void closed.set(f.id, TOO_LARGE_TO_OPEN);
      const file = await sturdy(() => alone(() => download(ctx, http, f.id)), f.size, ctx);
      let parts: Uint8Array[] | undefined;
      if (!isLocked(f)) parts = await whole(file);
      else {
        try {
          parts = await openPgp(file, key!);
        } catch (err) {
          // Another key is trouble with this file only: a company changes its key now and then.
          if (err instanceof Problem && err.kind === 'format' && err.message.includes('holds more than')) closed.set(f.id, TOO_LARGE_TO_OPEN);
          throw err instanceof Problem && err.kind === 'key' ? new Problem('setup', 'It is locked with another PGP key than the one entered here. The locked file is kept.') : err;
        }
      }
      if (!parts) return void closed.set(f.id, TOO_LARGE_TO_OPEN);
      const open = inPieces(parts);
      if (!(await isZip(open))) throw new Problem('format', 'There is no ZIP file in it. The file is kept as it is.');
      let n = 0;
      let count = 0;
      let last = ctx.now().getTime();
      for (const e of await openZip(open)) {
        if (++n <= done) continue;
        if (ctx.timeLeft() < LONG) throw new Problem('limit', 'The time of this run is over. It goes on by itself.', { code: TIME_UP });
        try {
          yield await entry(f, e, n);
        } catch (err) {
          await care.only('inside', 'A file in an export', err);
        }
        if (++count >= MANY || ctx.now().getTime() - last >= LONG) {
          count = 0;
          last = ctx.now().getTime();
          yield n;
        }
      }
    }

    yield* careful(ctx, cursor, {
      probe,
      async *walk(care, before) {
        const s = { ...(before as object | null) } as State;
        // The files are copied in any case, locked.
        if (badKey) await care.only('pgp', 'The export files stay locked', badKey);
        const keyNow = key ? sha256(`${key.privateKey}\n${key.passphrase}`).slice(0, 8) : undefined;
        if (before && keyNow && s.key !== keyNow) {
          s.all = true;
          delete s.after;
          delete s.opened;
          delete s.in;
        }
        if (keyNow) s.key = keyNow;
        else delete s.key;
        const place = (done?: boolean): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(done ? { done } : {}) });

        // Goes on from the time of the last file, not by page numbers: Symphony deletes old files, and the pages move.
        // A day is read twice, for files that show up late.
        let after = s.opened ? new Date(Date.parse(s.opened.at) - 1000).toISOString() : s.after ? new Date(Date.parse(s.after) - DAY).toISOString() : ctx.since ? isoDate(ctx.since) : undefined;
        const seen = new Set<string>();
        for (let page = 1; ; ) {
          const { files, total } = await list(http, { sortOrder: 'asc', page, 'upload-after': after });
          care.works('list');
          for (const f of files) {
            if (seen.has(f.id)) continue;
            seen.add(f.id);
            const time = isoDate(f.uploadTime) ?? '';
            const known = await ctx.known(toItem(f, care));
            if (known && (!s.all || (s.opened?.at === time && s.opened.ids.includes(f.id)))) continue;
            // What is in it comes first. If the run ends in the middle, the next one goes on there.
            try {
              for await (const x of inside(f, care, s.in?.id === f.id ? s.in.n : 0)) {
                if (typeof x !== 'number') yield x;
                else {
                  s.in = { id: f.id, n: x };
                  yield place();
                }
              }
              care.works(`open ${f.id}`);
            } catch (err) {
              // A file that breaks off in the middle each time is no trouble of Symphony, as long as that answers.
              const { kind } = await care.own(err);
              // Another key is needed: trying again doesn't help. When one is entered, all files are gone through again.
              if (kind === 'setup') await care.only('open', 'Opening an export file', err);
              // Neither does it with a file that is too large. The file says so.
              else if (closed.has(f.id)) await care.only('open', 'Opening an export file', err);
              else if (kind !== 'gone') await care.miss(`open ${f.id}`, 'The content of an export file', err);
            }
            if (!known) yield toItem(f, care);
            delete s.in;
            if (s.all) s.opened = { at: time, ids: [...(s.opened?.at === time ? s.opened.ids : []), f.id] };
            if (time > (s.after ?? '')) s.after = time;
            yield place();
          }
          const last = files.map((f) => isoDate(f.uploadTime) ?? '').reduce((a, b) => (b > a ? b : a), '');
          if (last > (s.after ?? '')) s.after = last;
          if (!files.length || (page === 1 && total !== undefined && total <= files.length)) break;
          yield place();
          // One second back, for files of the same moment.
          const next = last ? new Date(Date.parse(last) - 1000).toISOString() : undefined;
          if (next && next > (after ?? '')) {
            after = next;
            page = 1;
          } else page += 1;
        }
        delete s.all;
        delete s.opened;
        delete s.in;
        yield place(true);
      },
      async *again(id, care) {
        const open = id.startsWith('open ');
        const f = await http.json<ExportFile>(`/files/v1/${encodeURIComponent(open ? id.slice(5) : id)}/metadata`, { query: { type: TYPE } });
        if (!open) yield toItem(f, care);
        else for await (const x of inside(f, care)) if (typeof x !== 'number') yield x;
      },
    });
  },
});
