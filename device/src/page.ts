/**
 * The small page of the helper: set-up step by step, what was last kept, and what is wrong. It is served to this
 * computer only (127.0.0.1, a port of its own), only while the person has it open, and only to the browser that was
 * opened with a key that works once. The background job itself never listens anywhere.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { backups, choose, chosen, connect, connectionOf, disconnect, isRunning, keptOf, notesLost, setPassword, statusOf, type Helper, type Status } from './helper.js';
import { readLine, Sorry } from './line.js';
import { faultOf } from './log.js';
import { PAGE, SCRIPT, STYLE } from './page-content.js';
import { NAME, VERSION } from './places.js';
import { writePrivate } from './snapshot.js';

export interface PageState {
  readonly version: string;
  readonly system: 'windows' | 'mac';
  /** The archive this computer sends to. Nothing while it has no key that works. */
  readonly connection: { readonly address: string } | null;
  /** ok: there is a key and the archive takes it. refused: the archive doesn't take it any more. unreadable: the protected store doesn't give it. none: not connected. */
  readonly key: 'ok' | 'refused' | 'unreadable' | 'none';
  /** The background job is set up. */
  readonly background: boolean;
  /** The last try to set it up failed. */
  readonly jobFailed: boolean;
  readonly running: boolean;
  readonly status: Status | null;
  /** Messages the archive has confirmed, all in all. */
  readonly kept: number;
  readonly backups: ReadonlyArray<{ readonly id: string; readonly name: string; readonly system?: string; readonly date?: string; readonly encrypted: boolean; readonly finished: boolean; readonly tooOld: boolean; readonly chosen: boolean; readonly password: 'not-needed' | 'kept' | 'missing' }>;
  readonly folders: readonly string[];
  readonly ownFolder: boolean;
  /** Mac: whether the last run was allowed to read Messages. */
  readonly access: 'yes' | 'no' | 'unknown';
  /** The helper's notes were lost and it began new ones: it has to be connected again. */
  readonly lostNotes: boolean;
  readonly program: string;
}

export interface Page {
  /** The address to open once in the browser. */
  readonly address: string;
  readonly port: number;
  /** Done when the browser has come in with the key that works once. */
  readonly opened: Promise<void>;
  /** Ends when the page was closed or nobody used it for a while. */
  readonly closed: Promise<void>;
  close(): void;
}

const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * The way from the system into the page. What a program is started with can be read by other users of the computer,
 * so the address with the key that works once is not handed to the browser itself. It is written into a small file
 * that only this user's programs can read, and the browser is asked to open that file, which leads it on.
 */
export function writeDoor(file: string, address: string): void {
  const to = address.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  writePrivate(file, `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${to}"><title>${NAME}</title><p><a href="${to}">Go on to ${NAME}</a></p>\n`);
}
/** Takes that file away again, unless a later start of the page has written its own into it meanwhile. */
export function removeDoor(file: string, address: string): void {
  try {
    if (readFileSync(file, 'utf8').includes(`url=${address}"`)) rmSync(file, { force: true });
  } catch {
    // gone already
  }
}
const HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export async function startPage(h: Helper, o: { idleMinutes?: number } = {}): Promise<Page> {
  await notesLost(h);
  let once: string | undefined = randomBytes(24).toString('base64url');
  const session = randomBytes(24).toString('base64url');
  const passwords = new Map<string, boolean>();
  let port = 0;
  let timer: NodeJS.Timeout | undefined;
  let finish: () => void = () => undefined;
  const closed = new Promise<void>((r) => (finish = r));
  let cameIn: () => void = () => undefined;
  const opened = new Promise<void>((r) => (cameIn = r));
  const rest = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => close(), ms);
    timer.unref?.();
  };
  const idle = (o.idleMinutes ?? 20) * 60_000;

  const state = async (): Promise<PageState> => {
    const all = h.platform === 'darwin' ? [] : backups(h);
    const mine = new Set(chosen(h, all).map((b) => b.id));
    for (const b of all) if (b.encrypted && !passwords.has(b.id)) passwords.set(b.id, (await h.secrets.get(`password-${b.id}`).catch(() => undefined)) !== undefined);
    const c = connectionOf(h);
    const key = !c ? 'none' : h.state.get('noKey') === true ? 'unreadable' : h.state.get('refusedKey') === true ? 'refused' : 'ok';
    return {
      version: VERSION,
      system: h.platform === 'darwin' ? 'mac' : 'windows',
      connection: c && key === 'ok' ? { address: c.address } : null,
      key,
      background: await h.background.there().catch(() => false),
      jobFailed: h.state.get('jobFailed') === true,
      running: isRunning(h),
      status: statusOf(h) ?? null,
      kept: keptOf(h),
      backups: all.map((b) => ({ id: b.id, name: b.name, system: b.system, date: b.date?.toISOString(), encrypted: b.encrypted, finished: b.finished, tooOld: b.tooOld, chosen: mine.has(b.id), password: !b.encrypted ? 'not-needed' : passwords.get(b.id) ? 'kept' : 'missing' })),
      folders: h.state.get<string[]>('folders') ?? [],
      ownFolder: h.state.get<string[]>('folders') !== undefined,
      access: h.state.get<'yes' | 'no'>('access') ?? 'unknown',
      lostNotes: h.state.get('lostNotes') === true,
      program: h.places.node,
    };
  };
  const look = async (): Promise<void> => {
    if (h.platform === 'darwin' && (await h.background.there().catch(() => false))) await h.background.runNow();
    else h.background.start('run');
  };

  /** Sets up the background job if it isn't there. False if the system didn't take it. */
  const job = async (): Promise<boolean> => {
    let there = await h.background.there().catch(() => false);
    if (!there) {
      try {
        await h.background.install();
        there = true;
        h.log('job-made');
      } catch (err) {
        h.log('job-not-made', faultOf(err));
      }
    }
    h.state.set('jobFailed', there ? undefined : true);
    return there;
  };

  const actions: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {
    /** Reads the pasted line and says where it leads. Nothing is kept and nothing is sent. */
    async check(input) {
      const c = readLine(String(input.line ?? ''));
      return { address: c.address, same: connectionOf(h)?.address === c.address };
    },
    async connect(input) {
      const line = String(input.line ?? '');
      // Messages go only to an address that the person has read and said yes to.
      if (readLine(line).address !== input.address) throw new Sorry('Read the address of the archive first, and say that it is yours.');
      const r = await connect(h, line);
      // A new key can have begun a new protected store, without the passwords of the old one.
      passwords.clear();
      const started = await job();
      await look();
      return { address: r.address, job: started };
    },
    async job() {
      if (!(await job())) throw new Sorry(h.platform === 'darwin' ? 'This Mac didn\'t take the background job. Open System Settings, General, Login Items & Extensions, and switch the helper on under "Allow in the Background". Then press Start it again.' : 'Windows didn\'t take the scheduled task. Press Start it again. If it stays so, your account may not be allowed to make tasks on this computer.');
      await look();
    },
    async password(input) {
      await setPassword(h, String(input.id ?? ''), String(input.password ?? ''));
      passwords.set(String(input.id), true);
      await look();
    },
    async choose(input) {
      const ids = Array.isArray(input.ids) ? input.ids.filter((i): i is string => typeof i === 'string' && /^b[a-z]{12}$/.test(i)) : [];
      choose(h, ids);
      await look();
    },
    async folder(input) {
      const folder = typeof input.folder === 'string' ? input.folder.trim() : '';
      if (!folder) h.state.set('folders', undefined);
      else {
        if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Sorry('There is no such folder on this computer.');
        h.state.set('folders', [folder]);
      }
    },
    look,
    async disconnect() {
      await disconnect(h);
      passwords.clear();
    },
    async show(input) {
      if (input.what === 'settings') h.background.settings?.();
      else if (input.what === 'file') h.background.reveal?.();
    },
    async bye() {
      // A page that is only loaded again says hello again at once.
      rest(8000);
    },
  };

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, type: string, body: string, more: Record<string, string> = {}) => {
      res.writeHead(status, { ...HEADERS, 'content-type': type, ...more });
      res.end(body);
    };
    const json = (status: number, body: unknown) => send(status, 'application/json; charset=utf-8', JSON.stringify(body));
    // Only the name this server has itself: a web page elsewhere can't reach it under a name of its own.
    if (req.headers.host !== `127.0.0.1:${port}`) return send(403, 'text/plain; charset=utf-8', 'This address is not the one of the helper.');
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const first = /^\/open\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (first && req.method === 'GET') {
      if (!once || !same(first[1], once)) return send(403, 'text/html; charset=utf-8', `<!doctype html><title>${NAME}</title><p>This link works once only. Open ${NAME} again.</p>`);
      once = undefined;
      cameIn();
      // The key of this session goes to this one page and to nowhere else. A cookie would go to every port of this
      // computer (RFC 6265, 8.5), so also to a page of another program or another account. The page keeps the key for
      // its own tab and port, and names it with each request.
      return send(200, 'text/html; charset=utf-8', PAGE.replace('</head>', `<meta name="helper" content="${session}">\n</head>`));
    }
    // The frame, its look and its script say nothing about anybody. Everything else asks for the key of this session.
    if (req.method === 'GET') {
      if (url.pathname === '/') return send(200, 'text/html; charset=utf-8', PAGE);
      if (url.pathname === '/app.js') return send(200, 'text/javascript; charset=utf-8', SCRIPT);
      if (url.pathname === '/app.css') return send(200, 'text/css; charset=utf-8', STYLE);
    }
    if (!same(String(req.headers['x-helper'] ?? ''), session)) return json(403, { error: `Open ${NAME} again: this page belongs to an earlier start.` });
    if (url.pathname !== '/api/bye') rest(idle);

    if (req.method === 'GET') {
      if (url.pathname === '/api/state') return json(200, await state());
      return send(404, 'text/plain; charset=utf-8', 'There is nothing at this address.');
    }
    const action = /^\/api\/([a-z]+)$/.exec(url.pathname)?.[1];
    if (req.method !== 'POST' || !action || !Object.hasOwn(actions, action)) return send(404, 'text/plain; charset=utf-8', 'There is nothing at this address.');
    // A page of another site doesn't come from this address.
    if (req.headers.origin !== undefined && req.headers.origin !== `http://127.0.0.1:${port}`) return json(403, { error: 'Another page is not allowed to do this.' });
    const parts: Buffer[] = [];
    let size = 0;
    for await (const p of req as AsyncIterable<Buffer>) {
      if ((size += p.length) > 64 * 1024) return json(413, { error: 'This is too long.' });
      parts.push(p);
    }
    let input: Record<string, unknown> = {};
    try {
      const o: unknown = parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {};
      if (o && typeof o === 'object' && !Array.isArray(o)) input = o as Record<string, unknown>;
    } catch {
      return json(400, { error: 'The page sent something the helper can\'t read.' });
    }
    try {
      return json(200, { ok: true, ...((await actions[action](input)) as object | undefined) });
    } catch (err) {
      if (err instanceof Sorry) return json(400, { error: err.message });
      h.log('page-action-failed', { action, ...faultOf(err) });
      return json(500, { error: 'Something went wrong inside the helper. Try it once more.' });
    }
  }

  const server: Server = createServer((req, res) => {
    answer(req, res).catch((err: unknown) => {
      h.log('page-failed', faultOf(err));
      if (!res.headersSent) res.writeHead(500, HEADERS);
      res.end();
    });
  });
  await new Promise<void>((ok, bad) => {
    server.once('error', bad);
    server.listen(0, '127.0.0.1', ok);
  });
  port = (server.address() as { port: number }).port;
  function close(): void {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close(() => finish());
  }
  rest(idle);
  h.log('page-opened');
  return { address: `http://127.0.0.1:${port}/open/${once}`, port, opened, closed, close };
}
