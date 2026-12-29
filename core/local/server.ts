/**
 * The local mode: the whole program on this computer, for trying it out and for the tests. Everything lies in one folder,
 * nothing of AWS is used, and only this computer can reach it. It isn't meant for a real archive.
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { App } from '../api/app.js';
import { reply, type ApiReply } from '../api/router.js';
import { localPages } from '../capture-page.js';
import { pageHeaders } from '../client/headers.js';
import type { PageConfig } from '../client/types.js';
import { logError } from '../context.js';
import { allReaders, allServices } from '../services.js';
import { Searcher } from '../search/search.js';
import { disposition } from '../store/file-name.js';
import { LocalFiles, LocalLinks, LocalSecrets, LocalTable } from '../store/local.js';
import type { Deps } from '../store/types.js';
import { bareType, typeOfName } from '../text.js';
import { VERSION } from '../version.js';
import { dispatch } from '../work.js';
import { LocalStarter } from './starter.js';

export interface LocalOptions {
  readonly folder: string;
  /** Default 4630. 0: any free one. */
  readonly port?: number;
  /** The built pages. */
  readonly web?: string;
  /** Seconds between two looks at what is due. Default 5. */
  readonly tick?: number;
  /** Sets the password without the first page, for tests. */
  readonly password?: string;
  /** Other names under which this computer is reached, such as 10.0.2.2:4630 from an Android emulator. */
  readonly hosts?: readonly string[];
  /** The address in QR codes and links, if not the usual one. */
  readonly address?: string;
  readonly log?: Deps['log'];
}
export interface Local {
  readonly address: string;
  readonly deps: Deps;
  /** Waits until all started work is done. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

/** As much as a function in AWS is handed, so that what works here works there. Files go another way and have no such limit. */
const MOST_BODY = 6 * 1024 * 1024;
const SIGNED_IN = 12 * 3_600_000;
const NO_ADDRESS = { error: 'This is not an address the program can read.' };
/** Undefined: a percent sign without what belongs behind it. */
const plainPath = (p: string): string | undefined => {
  try {
    return decodeURIComponent(p);
  } catch {
    return undefined;
  }
};
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

/** So many tries wait for each other. More are refused at once, or a flood of them would keep the owner out. */
const MOST_TRIES = 20;

/** One password for the one person. In AWS this is Cognito with an authenticator app. */
export class LocalSignIn {
  private readonly tokens = new Map<string, number>();
  private wrong = 0;
  private waiting = 0;
  /** The try before this one. Tries that are made at the same time would else share the pause of the first. */
  private last: Promise<unknown> = Promise.resolve();
  constructor(private readonly secrets: Pick<LocalSecrets, 'get' | 'set'>) {}
  async isSet(): Promise<boolean> {
    return (await this.secrets.get('owner')) !== undefined;
  }
  async setPassword(p: unknown): Promise<ApiReply> {
    if (await this.isSet()) return reply(409, { error: 'There is a password already.' });
    if (typeof p !== 'string' || p.length < 12) return reply(400, { error: 'The password needs at least 12 characters.', fields: { password: 'At least 12 characters.' } });
    const salt = randomBytes(16).toString('hex');
    await this.secrets.set('owner', { salt, hash: scryptSync(p, salt, 32).toString('hex') });
    return this.token();
  }
  async signIn(p: unknown): Promise<ApiReply> {
    if (this.waiting >= MOST_TRIES) return reply(429, { error: 'Too many tries at the same time. Wait a minute and try again.' });
    this.waiting += 1;
    const mine = this.last.then(() => this.oneTry(p)).finally(() => { this.waiting -= 1; });
    this.last = mine.catch(() => undefined);
    return mine;
  }
  private async oneTry(p: unknown): Promise<ApiReply> {
    const s = await this.secrets.get('owner');
    if (this.wrong > 2) await new Promise((r) => setTimeout(r, Math.min(this.wrong, 10) * 500));
    const ok = s && typeof p === 'string' && timingSafeEqual(scryptSync(p, s.salt, 32), Buffer.from(s.hash, 'hex'));
    if (!ok) {
      this.wrong += 1;
      return reply(401, { error: 'The password is wrong.' });
    }
    this.wrong = 0;
    return this.token();
  }
  private token(): ApiReply {
    const t = randomBytes(32).toString('base64url');
    this.tokens.set(t, Date.now() + SIGNED_IN);
    return reply(200, { token: t, expiresIn: SIGNED_IN / 1000 });
  }
  valid(header: string | undefined): boolean {
    const until = this.tokens.get((header ?? '').replace(/^Bearer /, ''));
    return until !== undefined && until > Date.now();
  }
  signOut(header: string | undefined): void {
    this.tokens.delete((header ?? '').replace(/^Bearer /, ''));
  }
}

export async function startLocal(o: LocalOptions): Promise<Local> {
  const folder = path.resolve(o.folder);
  mkdirSync(folder, { recursive: true });
  let address = '';
  const links = new LocalLinks(() => address);
  const places = { archive: new LocalFiles(folder, 'archive', links), intake: new LocalFiles(folder, 'intake', links), index: new LocalFiles(folder, 'index', links) };
  const table = new LocalTable(folder);
  const secrets = new LocalSecrets(folder);
  const services = allServices({ demo: true });
  const searcher = new Searcher({ index: places.index, table });
  const starter: LocalStarter = new LocalStarter(() => deps, () => ({ services, readers: allReaders, searcher }));
  const log = o.log ?? ((l) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...l })}\n`));
  const pages = localPages();
  const deps: Deps = {
    ...places,
    table,
    secrets,
    starter,
    notifier: { tell: async (m) => appendFileSync(path.join(folder, 'notices.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...m })}\n`) },
    now: () => new Date(),
    log,
    address: async () => address,
    mode: 'local',
    intakePlace: path.join(folder, 'intake').replace(/\\/g, '/'),
    allowLocal: true,
    browser: pages,
  };
  const app = new App({ deps, services, readers: allReaders, searcher });
  const signIn = new LocalSignIn(secrets);
  if (o.password && !(await signIn.isSet())) await signIn.setPassword(o.password);
  const config: PageConfig = { mode: 'local', version: VERSION };
  const headers = pageHeaders({ files: [], signIn: [] });

  let hosts = new Set<string>();
  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = URL.parse(req.url ?? '/', 'http://local');
    const p = url?.pathname ?? '';
    // Another web page open in the browser must not reach the program under a name of its own.
    if (!hosts.has((req.headers.host ?? '').toLowerCase())) return send(res, reply(403, { error: 'This address is not the one of the program.' }));
    if (!url) return send(res, reply(400, NO_ADDRESS));
    if (p === '/files') return files(req, res, url);
    const device = p.startsWith('/device/') || p.startsWith('/hook/');
    if (!device && req.headers.origin && !hosts.has(req.headers.origin.replace(/^http:\/\//, ''))) return send(res, reply(403, { error: 'Another page is not allowed to do this.' }));
    const body = await readBody(req);
    if (!body) return send(res, reply(413, { error: 'This request is too large.' }));
    const r = { method: req.method ?? 'GET', path: p, query: url.searchParams, headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : (v ?? '')])), body };

    if (p === '/config.json') return send(res, reply(200, config));
    if (p.startsWith('/api/local/')) {
      const input = () => {
        try {
          return (JSON.parse(Buffer.from(body).toString('utf8')) as { password?: unknown }).password;
        } catch {
          return undefined;
        }
      };
      if (p === '/api/local/signin' && r.method === 'GET') return send(res, reply(200, { first: !(await signIn.isSet()) }));
      if (p === '/api/local/signin' && r.method === 'POST') return send(res, await signIn.signIn(input()));
      if (p === '/api/local/first' && r.method === 'POST') return send(res, await signIn.setPassword(input()));
      if (p === '/api/local/signout' && r.method === 'POST') {
        signIn.signOut(r.headers.authorization);
        return send(res, reply(204));
      }
    }
    const open = await app.open(r);
    if (open) return send(res, open);
    if (p.startsWith('/api/')) return send(res, signIn.valid(r.headers.authorization) ? await app.forOwner(r) : reply(401, { error: 'Sign in first.' }));
    return page(res, p, r.method);
  }

  async function page(res: ServerResponse, p: string, method: string): Promise<void> {
    if (method !== 'GET' && method !== 'HEAD') return send(res, reply(405, { error: 'There is nothing at this address.' }));
    const web = o.web && path.resolve(o.web);
    const name = plainPath(p);
    if (name === undefined) return send(res, reply(400, NO_ADDRESS));
    let file = web && path.join(web, path.normalize(name));
    if (!web || !file || !existsSync(path.join(web, 'index.html'))) return send(res, { status: 200, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' }, body: '<!doctype html><title>Archive Suite</title><p>The program runs. Its pages aren\'t built yet: run <code>npm run build</code>.</p>' });
    if ((file !== web && !file.startsWith(web + path.sep)) || !existsSync(file) || !statSync(file).isFile()) file = path.join(web, 'index.html'); // addresses inside the page
    res.writeHead(200, { ...headers, 'content-type': TYPES[path.extname(file)] ?? typeOfName(file), 'cache-control': p.startsWith('/assets/') ? 'max-age=31536000, immutable' : 'no-cache' });
    res.end(await readFile(file));
  }

  /** Files behind signed addresses, in the place of S3. */
  async function files(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, PUT', 'access-control-expose-headers': 'etag' };
    if (req.method === 'OPTIONS') return send(res, { status: 204, headers: cors });
    const l = links.open(url.searchParams);
    const place = l && places[l.place as keyof typeof places];
    if (!l || !place) return send(res, { status: 403, headers: cors, body: 'This address is no longer good. Open the file again.' });
    if (l.do === 'get' && req.method === 'GET') {
      const info = await place.head(l.key);
      if (!info) return send(res, { status: 404, headers: cors, body: 'There is no such file.' });
      const name = l.name ?? l.key.split('/').pop()!;
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
      const from = range ? (range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]))) : 0;
      const to = range?.[1] && range[2] ? Math.min(Number(range[2]) + 1, info.size) : info.size;
      if (range && from >= info.size) return send(res, { status: 416, headers: { ...cors, 'content-range': `bytes */${info.size}` } });
      res.writeHead(range ? 206 : 200, {
        ...cors,
        'content-type': l.type ?? 'application/octet-stream',
        'content-length': String(to - from),
        'accept-ranges': 'bytes',
        'content-disposition': disposition(name, l.download === '1'),
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        // Nothing in a stored file runs: no script, no form, no plug-in but the browser's own PDF view (which a sandbox would shut out).
        'content-security-policy': `default-src 'none'; img-src 'self'; media-src 'self'; object-src 'self'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'${bareType(l.type) === 'application/pdf' ? '' : '; sandbox'}`,
        ...(range ? { 'content-range': `bytes ${from}-${to - 1}/${info.size}` } : {}),
      });
      return pipeline(Readable.from(await place.stream(l.key, { from, to })), res);
    }
    if (req.method === 'PUT' && l.do === 'put') {
      if (req.headers['content-length'] !== l.size) return send(res, { status: 403, headers: cors, body: 'The file has another size than was said.' });
      await place.put(l.key, req, { type: req.headers['content-type'] ?? '' });
      return send(res, { status: 200, headers: cors });
    }
    if (req.method === 'PUT' && l.do === 'part') return send(res, { status: 200, headers: { ...cors, etag: `"${await place.putPart(l.upload, Number(l.part), req)}"` } });
    return send(res, { status: 405, headers: cors });
  }

  const server: Server = createServer((req, res) => {
    answer(req, res).catch((err: unknown) => {
      log({ event: 'server-error', ...logError(err) });
      if (!res.headersSent) send(res, reply(500, { error: 'Something went wrong inside the program. Try it once more.' }));
      else res.destroy();
    });
  });
  server.requestTimeout = 0; // a large upload takes its time
  await new Promise<void>((ok, bad) => {
    server.once('error', bad);
    server.listen(o.port ?? 4630, '127.0.0.1', ok);
  });
  const port = (server.address() as { port: number }).port;
  address = o.address?.replace(/\/$/, '') ?? `http://127.0.0.1:${port}`;
  hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...(o.hosts ?? [])]);

  let ticking: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    ticking = ticking.then(() => dispatch(deps, services)).catch((err: unknown) => log({ event: 'clock-error', ...logError(err) }));
  }, (o.tick ?? 5) * 1000);
  return {
    address,
    deps,
    idle: () => starter.idle(),
    close: async () => {
      clearInterval(timer);
      await ticking;
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await starter.stop();
      await pages?.close();
      searcher.close();
      table.close();
    },
  };
}

function send(res: ServerResponse, a: ApiReply): void {
  res.writeHead(a.status, a.headers);
  res.end(a.body);
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const p of req as AsyncIterable<Buffer>) {
    if ((size += p.length) > MOST_BODY) return undefined;
    parts.push(p);
  }
  return Buffer.concat(parts);
}
