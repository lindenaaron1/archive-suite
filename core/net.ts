/**
 * Requests to services on the internet. The name in an address is looked up once for each connection, the answer is
 * checked, and the connection goes to exactly that answer. A name can't answer with an address on the internet for the
 * check and with one inside this computer or its network for the request.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { Problem } from './contract.js';

/** Addresses that don't belong to the open internet: this computer, private networks, the cloud's own, and what stands for them. */
const INSIDE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) INSIDE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  // "::" and "::1", an IPv4 address written as IPv6, and the ranges that are never on the internet. An address written
  // as "::ffff:10.0.0.1" is checked against the IPv4 list by itself.
  ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) INSIDE.addSubnet(net, bits, 'ipv6');

/** True for names and numbers that don't belong to the open internet. */
export function isLocalAddress(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/, '');
  const kind = isIP(h);
  if (kind) return INSIDE.check(h, kind === 4 ? 'ipv4' : 'ipv6');
  // A name of this computer or of a network at home or at work, a name without a dot, or digits that aren't an address.
  return h === 'localhost' || /\.(localhost|internal|local|lan|home|corp|intranet)$/.test(h) || !h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':');
}

export type Lookup = (hostname: string, options: dns.LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void) => void;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface PinnedOptions {
  /** How a name is looked up. Default: the computer's own way. */
  readonly lookup?: Lookup;
  /** Which addresses are refused. Default: everything that isn't the open internet. */
  readonly inside?: (address: string) => boolean;
}

/** The code of the error for a name that leads inside. */
export const INSIDE_CODE = 'EINSIDE';

/** Looks a name up and refuses the answer if one of its addresses leads inside. */
export function checkedLookup(find: Lookup = dns.lookup as Lookup, inside: (address: string) => boolean = isLocalAddress): Lookup {
  return (hostname, options, callback) => {
    find(hostname, options, (err, address, family) => {
      if (err) return callback(err, address, family);
      const all = Array.isArray(address) ? address.map((a) => a.address) : [address];
      if (!all.length || all.some(inside)) return callback(Object.assign(new Error('This name leads to an address that is not on the internet.'), { code: INSIDE_CODE }), address, family);
      callback(null, address, family);
    });
  };
}
const agents = { 'http:': new http.Agent({ keepAlive: true, maxSockets: 16 }), 'https:': new https.Agent({ keepAlive: true, maxSockets: 16 }) };

/**
 * Like `fetch`, for a body that is text or bytes, without following redirects. Each connection looks the name up
 * itself and refuses an answer that leads inside, so check and use are one step.
 */
export function pinnedFetch(o: PinnedOptions = {}): Fetch {
  const inside = o.inside ?? isLocalAddress;
  const lookup = checkedLookup(o.lookup, inside);
  // Never reused for another name, and a connection that is reused goes where the check has looked.
  const ownAgents = o.lookup || o.inside ? { 'http:': new http.Agent({ keepAlive: false }), 'https:': new https.Agent({ keepAlive: false }) } : agents;

  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const u = new URL(url);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return reject(new TypeError('Only http and https addresses can be asked.'));
      const host = u.hostname.replace(/^\[|\]$/g, '');
      // A number needs no lookup, so it is checked here.
      if (isIP(host) && inside(host)) return reject(insideProblem(u.host));
      const method = (init.method ?? 'GET').toUpperCase();
      const headers = new Headers(init.headers);
      const body = init.body === undefined || init.body === null ? undefined : typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : init.body instanceof Uint8Array ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength) : null;
      if (body === null) return reject(new TypeError('The body of a request is text or bytes.'));
      if (body) headers.set('content-length', String(body.length));
      if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate, br');
      const plain: Record<string, string> = {};
      headers.forEach((v, k) => (plain[k] = v));
      const signal = init.signal ?? undefined;
      const request = (u.protocol === 'https:' ? https : http).request(
        { protocol: u.protocol, hostname: host, port: u.port || undefined, path: u.pathname + u.search, method, headers: plain, lookup: lookup as never, agent: ownAgents[u.protocol], ...(signal ? { signal } : {}) },
        (res) => {
          const status = res.statusCode ?? 0;
          const answer = new Headers();
          for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) answer.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
          const empty = method === 'HEAD' || status === 204 || status === 205 || status === 304;
          if (empty || status < 200 || status > 599) {
            res.resume();
            return status < 200 || status > 599 ? reject(new TypeError('The answer has no status that makes sense.')) : resolve(new Response(null, { status, statusText: res.statusMessage, headers: answer }));
          }
          const packed = (answer.get('content-encoding') ?? '').trim().toLowerCase();
          const open = packed === 'gzip' || packed === 'x-gzip' ? createGunzip() : packed === 'deflate' ? createInflate() : packed === 'br' ? createBrotliDecompress() : undefined;
          let stream: Readable = res;
          if (open) {
            res.on('error', (e) => open.destroy(e));
            stream = res.pipe(open);
            answer.delete('content-encoding');
            answer.delete('content-length');
          }
          resolve(new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status, statusText: res.statusMessage, headers: answer }));
        },
      );
      request.on('error', (err: NodeJS.ErrnoException) => reject(err.code === INSIDE_CODE ? insideProblem(u.host) : err));
      request.end(body);
    });
}

const insideProblem = (host: string): Problem => new Problem('setup', `The address ${host} can't be used. It leads to this computer or to a private network, not to the internet.`);
