/**
 * The browser's way out. Everything a page asks for, also through a WebSocket or a worker, goes through this gate on
 * the same computer. The gate looks each name up itself and connects to the answer it has checked, so a name that
 * changes its answer can't lead to this computer or into a private network. It counts what comes back and shuts when
 * a page has had its share.
 */
import { createServer, request, type IncomingMessage } from 'node:http';
import { connect, isIP, type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { checkedLookup, INSIDE_CODE, isLocalAddress, type Lookup } from './net.js';

export interface GateOptions {
  /** How a name is looked up. Default: the computer's own way. */
  readonly lookup?: Lookup;
  /** Which addresses are refused. Default: everything that isn't the open internet. */
  readonly inside?: (address: string) => boolean;
  /** How many bytes may come back in all. Default: no limit. */
  readonly most?: number;
}

export interface Gate {
  /** What the browser is told to use, such as http://127.0.0.1:50123. */
  readonly address: string;
  /** Names and numbers that were refused because they don't lead to the internet. */
  readonly refused: ReadonlySet<string>;
  /** True when the share is used up and nothing more comes through. */
  readonly full: boolean;
  close(): Promise<void>;
}

const CONNECT_TIME = 20_000;
const bare = (host: string): string => host.toLowerCase().replace(/^\[|\]$/g, '');

export async function openGate(o: GateOptions = {}): Promise<Gate> {
  const inside = o.inside ?? isLocalAddress;
  const lookup = checkedLookup(o.lookup, inside);
  const most = o.most ?? Number.POSITIVE_INFINITY;
  const refused = new Set<string>();
  const open = new Set<Duplex>();
  let got = 0;
  const keep = <T extends Duplex>(s: T): T => {
    open.add(s);
    s.once('close', () => open.delete(s));
    return s;
  };
  const count = (n: number): void => {
    got += n;
    if (got > most) for (const s of open) s.destroy();
  };
  // A number needs no lookup, so it is checked here.
  const numberInside = (host: string): boolean => isIP(host) !== 0 && inside(host);
  const isInside = (err: NodeJS.ErrnoException): boolean => err.code === INSIDE_CODE;

  // Plain http: the browser sends the whole address, and the gate asks for it.
  const server = createServer((req, res) => {
    let u: URL | undefined;
    try {
      u = new URL(req.url ?? '');
    } catch {
      // not an address
    }
    if (!u || u.protocol !== 'http:') return void res.writeHead(400).end();
    const host = bare(u.hostname);
    // No answer at all, where there is none to give: the browser then says that the page can't be reached, and shows no page of ours.
    if (got > most) return void res.destroy();
    if (numberInside(host)) {
      refused.add(host);
      return void res.destroy();
    }
    const headers: string[] = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) if (!/^proxy-/i.test(req.rawHeaders[i])) headers.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
    const up = request({ host, port: u.port || 80, path: u.pathname + u.search, method: req.method, headers, agent: false, lookup: lookup as never, timeout: CONNECT_TIME });
    up.on('socket', (s) => keep(s));
    up.on('timeout', () => up.destroy());
    up.on('response', (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.rawHeaders);
      answer.on('data', (c: Buffer) => count(c.length));
      answer.on('error', () => res.destroy());
      answer.pipe(res);
    });
    up.on('error', (err: NodeJS.ErrnoException) => {
      if (isInside(err)) refused.add(host);
      res.destroy();
    });
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  server.on('connection', (s) => keep(s));

  // Everything else (https, WebSocket): a tunnel to the address that was checked.
  server.on('connect', (req: IncomingMessage, client: Duplex, head: Buffer) => {
    const say = (status: string): void => void client.end(`HTTP/1.1 ${status}\r\n\r\n`);
    const m = /^(.+):(\d{1,5})$/.exec(req.url ?? '');
    if (!m) return say('400 Bad Request');
    const host = bare(m[1]);
    if (got > most) return say('503 Service Unavailable');
    if (numberInside(host)) {
      refused.add(host);
      return say('403 Forbidden');
    }
    let joined = false;
    const up = keep(connect({ host, port: Number(m[2]), lookup: lookup as never }));
    const timer = setTimeout(() => up.destroy(new Error('The other side did not answer in time.')), CONNECT_TIME);
    up.once('connect', () => {
      clearTimeout(timer);
      joined = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      up.on('data', (c: Buffer) => count(c.length));
      up.pipe(client);
      client.pipe(up);
    });
    up.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (isInside(err)) refused.add(host);
      if (joined) client.destroy();
      else say(isInside(err) ? '403 Forbidden' : '502 Bad Gateway');
    });
    up.on('close', () => {
      clearTimeout(timer);
      if (joined) client.destroy();
    });
    client.on('error', () => up.destroy());
    client.on('close', () => up.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    refused,
    get full() {
      return got > most;
    },
    close: async () => {
      for (const s of open) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
