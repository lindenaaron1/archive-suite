import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { Problem } from './contract.js';
import { pinnedFetch, type Lookup } from './net.js';
import { createHttp, isLocalAddress, redact, redactBytes, retryAfterMs, safeAddress, TIME_UP, TOO_LARGE, type Fetch } from './http.js';

function bench(answers: Array<Response | Error | (() => Response)>, timeLeft = 600_000) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const waits: number[] = [];
  let left = timeLeft;
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, init });
    const a = answers.shift();
    if (!a) throw new Error('no more answers');
    if (a instanceof Error) throw a;
    return typeof a === 'function' ? a() : a;
  };
  const secrets = new Set(['very-secret-key']);
  const http = createHttp({ fetch, secrets, wait: async (ms) => void (waits.push(ms), (left -= ms)), now: () => 1_000_000_000_000, timeLeft: () => left });
  return { http, calls, waits };
}
const json = (b: unknown, status = 200, headers = {}) => new Response(JSON.stringify(b), { status, headers });
const problem = async (p: Promise<unknown>): Promise<Problem> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(Problem);
  return e as Problem;
};

describe('calls to a service', () => {
  it('puts the query, the key and JSON where they belong', async () => {
    const { http, calls } = bench([json({ a: 1 })]);
    const r = await http.with({ base: 'https://api.example.com/v1', auth: { bearer: 'very-secret-key' } }).json('/x', { query: { q: 'a b', no: undefined, l: ['1', '2'] }, json: { z: 1 } });
    expect(r).toEqual({ a: 1 });
    expect(calls[0].url).toBe('https://api.example.com/v1/x?q=a+b&l=1&l=2');
    expect(calls[0].init).toMatchObject({ method: 'POST', body: '{"z":1}' });
    expect(calls[0].init.headers).toMatchObject({ authorization: 'Bearer very-secret-key', accept: 'application/json' });
  });
  it('waits exactly as long as Retry-After says', async () => {
    const { http, waits } = bench([json({}, 429, { 'retry-after': '7' }), json({ ok: 1 })]);
    await http.json('https://a.example.com/');
    expect(waits).toEqual([7000]);
  });
  it('ends the run for a long pause and says when to come back', async () => {
    const { http, waits } = bench([json({}, 429, { 'retry-after': '3600' })]);
    const p = await problem(http.json('https://a.example.com/'));
    expect(p.kind).toBe('limit');
    expect(p.more.retryAt!.getTime()).toBe(1_000_000_000_000 + 3_600_000);
    expect(waits).toEqual([]);
  });
  it('does not wait when the run has no time for it', async () => {
    const { http } = bench([json({}, 429, { 'retry-after': '30' })], 40_000);
    expect((await problem(http.json('https://a.example.com/'))).kind).toBe('limit');
  });
  it('tries faults and broken connections again, then gives up', async () => {
    const ok = bench([json({}, 503), new TypeError('fetch failed'), json({ ok: 1 })]);
    expect(await ok.http.json('https://a.example.com/')).toEqual({ ok: 1 });
    const bad = bench(Array.from({ length: 9 }, () => () => json({}, 500)));
    expect((await problem(bad.http.json('https://a.example.com/'))).kind).toBe('service');
    expect(bad.calls).toHaveLength(5);
    const once = bench([json({}, 500)]);
    await problem(once.http.json('https://a.example.com/', { once: true }));
    expect(once.calls).toHaveLength(1);
  });
  it('asks for a new token once after a refusal', async () => {
    const { http, calls } = bench([json({}, 401), json({ ok: 1 })]);
    const asked: boolean[] = [];
    await http.json('https://a.example.com/', { auth: async (fresh) => (asked.push(fresh), `Bearer token-${asked.length}`) });
    expect(asked).toEqual([false, true]);
    expect((calls[1].init.headers as Record<string, string>).authorization).toBe('Bearer token-2');
  });
  it('calls a refusal the fault of the key only where a sign-in was sent', async () => {
    const kindOf = async (ask: (http: ReturnType<typeof bench>['http']) => Promise<unknown>, answers = [json({}, 401), json({}, 401)]) => {
      const b = bench(answers);
      return `${(await problem(ask(b.http))).kind} ${b.calls.length}`;
    };
    const file = 'https://files.example.net/a.mp4?sig=1';
    // The address is its own key. The file is refused, not the connection.
    expect(await kindOf((h) => h.stream(file))).toBe('permission 1');
    expect(await kindOf((h) => h.with({ explain: ({ status }) => new Problem('key', 'Wrong key.', { status }) }).bytes(file))).toBe('permission 1');
    // The service sends the request on to a file server, which gets no key.
    const on = [new Response(null, { status: 302, headers: { location: file } }), json({}, 401)];
    expect(await kindOf((h) => h.stream('https://api.example.com/file', { auth: async () => 'Bearer very-secret-key' }), on)).toBe('permission 2');
    // A sign-in in a header, in what is sent, or in the address.
    expect(await kindOf((h) => h.json('https://api.example.com/', { auth: { bearer: 'very-secret-key' } }))).toBe('key 1');
    expect(await kindOf((h) => h.json('https://api.example.com/', { headers: { 'x-api-key': 'k' } }))).toBe('key 1');
    expect(await kindOf((h) => h.json('https://api.example.com/token', { form: { secret: 'k' } }))).toBe('key 1');
    expect(await kindOf((h) => h.json('https://api.example.com/', { query: { key: 'k' } }))).toBe('key 1');
    expect(await kindOf((h) => h.json('https://api.example.com/very-secret-key/list'))).toBe('key 1');
  });
  it('gives plain problems without the key or the query', async () => {
    for (const [status, kind] of [[401, 'key'], [403, 'permission'], [404, 'gone'], [400, 'service']] as const) {
      const { http } = bench([json({ error: 'very-secret-key' }, status)]);
      const p = await problem(http.json('https://a.example.com/very-secret-key/list?token=abc123456'));
      expect(p.kind).toBe(kind);
      expect(p.message).not.toMatch(/very-secret-key|abc123456/);
      expect(p.message).toContain('a.example.com');
    }
  });
  it('lets a service explain its own errors, also in good answers', async () => {
    const { http, waits } = bench([json({ ok: false, error: 'ratelimited' }, 200, { 'retry-after': '3' }), json({ ok: false, error: 'no_right' })]);
    const own = http.with({ explain: (a) => (a.json?.ok === false ? new Problem(a.json.error === 'ratelimited' ? 'limit' : 'permission', 'Own words.') : undefined) });
    const p = await problem(own.json('https://a.example.com/'));
    expect(waits).toEqual([3000]);
    expect(p).toMatchObject({ kind: 'permission', message: 'Own words.' });
  });
  it('asks again for half an answer, then says it can\'t be read', async () => {
    const half = () => new Response('{"a": [1, 2');
    const good = bench([half(), json({ a: 1 })]);
    expect(await good.http.json('https://a.example.com/')).toEqual({ a: 1 });
    const bad = bench([half(), half(), half()]);
    expect((await problem(bad.http.json('https://a.example.com/'))).kind).toBe('format');
  });
  it('refuses answers that are too large and addresses inside a network', async () => {
    const { http } = bench([new Response('x'.repeat(100))]);
    expect((await problem(http.bytes('https://a.example.com/', { maxBytes: 10 }))).kind).toBe('format');
    for (const u of ['http://a.example.com/', 'https://127.0.0.1/', 'https://169.254.169.254/latest', 'https://printer/', 'https://[::1]/', 'https://10.0.0.1/', 'file:///etc/passwd']) expect((await problem(http.json(u))).kind, u).toBe('setup');
  });
});

describe('a service that sends the request on', () => {
  const on = (to: string, status = 302) => new Response(null, { status, headers: { location: to } });
  it('is followed, and the key stays with the place it was meant for', async () => {
    const { http, calls } = bench([on('/v2/list?page=1'), on('https://files.example.net/a'), json({ a: 1 })]);
    expect(await http.json('https://a.example.com/list', { auth: { bearer: 'very-secret-key' }, headers: { cookie: 'c=1', 'x-own': 'y', 'X-Api-Key': 'another-secret-key', 'x-goog-api-key': 'a-third-key', range: 'bytes=0-9', 'accept-language': 'en' } })).toEqual({ a: 1 });
    expect(calls.map((c) => c.url)).toEqual(['https://a.example.com/list', 'https://a.example.com/v2/list?page=1', 'https://files.example.net/a']);
    expect(calls.map((c) => (c.init.headers as Record<string, string>).authorization)).toEqual(['Bearer very-secret-key', 'Bearer very-secret-key', undefined]);
    expect(calls.map((c) => (c.init.headers as Record<string, string>).cookie)).toEqual(['c=1', 'c=1', undefined]);
    expect(calls.every((c) => c.init.redirect === 'manual')).toBe(true);
    // A key may be in a header of the service's own. The other place gets only what says nothing about the owner.
    expect(calls[1].init.headers).toMatchObject({ 'x-own': 'y', 'x-api-key': 'another-secret-key', 'x-goog-api-key': 'a-third-key' });
    expect(calls[2].init.headers).toEqual({ accept: 'application/json', 'accept-language': 'en', range: 'bytes=0-9', 'user-agent': expect.stringContaining('archive') });
  });
  it('gets nothing back when it comes home from another place', async () => {
    const { http, calls } = bench([on('https://files.example.net/a'), on('https://a.example.com/again'), json({ a: 1 })]);
    await http.json('https://a.example.com/list', { auth: { bearer: 'very-secret-key' }, headers: { 'x-api-key': 'another-secret-key' } });
    expect(calls.map((c) => Object.keys(c.init.headers as object).sort())).toEqual([['accept', 'authorization', 'user-agent', 'x-api-key'], ['accept', 'user-agent'], ['accept', 'user-agent']]);
  });
  it('does not send what the request holds to another place', async () => {
    for (const status of [307, 308]) {
      const { http, calls } = bench([on('https://files.example.net/take', status), json({})]);
      const p = await problem(http.json('https://a.example.com/list', { json: { key: 'very-secret-key' }, once: true }));
      expect([p.kind, p.message], String(status)).toEqual(['service', expect.stringContaining('another place')]);
      expect(calls, String(status)).toHaveLength(1);
    }
    // Where the service asks for a plain request, nothing of it goes along.
    const plain = bench([on('https://files.example.net/take', 302), json({ a: 1 })]);
    expect(await plain.http.json('https://a.example.com/list', { json: { key: 'very-secret-key' }, headers: { 'x-api-key': 'k' } })).toEqual({ a: 1 });
    expect(plain.calls[1].init).toMatchObject({ method: 'GET', body: undefined });
    expect(Object.keys(plain.calls[1].init.headers as object).sort()).toEqual(['accept', 'user-agent']);
    // The same place may get it again.
    const same = bench([on('/v2/list', 308), json({ a: 1 })]);
    expect(await same.http.json('https://a.example.com/list', { json: { x: 1 } })).toEqual({ a: 1 });
    expect(same.calls[1].init.body).toBe('{"x":1}');
  });
  it('is not followed to this computer, into a private network, or to an address without TLS', async () => {
    for (const to of ['http://127.0.0.1:8080/latest/meta-data', 'https://169.254.169.254/latest/meta-data/', 'https://[::ffff:10.0.0.7]/', 'https://printer.local/', 'http://b.example.com/', 'file:///etc/passwd', 'https://2130706433/']) {
      const { http, calls } = bench([on(to), json({ secret: 1 })]);
      const p = await problem(http.json('https://a.example.com/list'));
      expect([p.kind, p.message], to).toEqual(['setup', expect.stringContaining('sent the request on to an address that can\'t be used')]);
      expect(calls, to).toHaveLength(1);
    }
  });
  it('is followed five times and no more', async () => {
    const five = bench([...Array.from({ length: 5 }, (_x, i) => on(`/${i}`)), json({ a: 1 })]);
    expect(await five.http.json('https://a.example.com/')).toEqual({ a: 1 });
    const six = bench(Array.from({ length: 7 }, (_x, i) => on(`/${i}`)));
    expect(await problem(six.http.json('https://a.example.com/', { once: true }))).toMatchObject({ kind: 'service', message: expect.stringContaining('on and on') });
    expect(six.calls).toHaveLength(6);
  });
  it('keeps what was sent only where the service asks for the same request again', async () => {
    const see = bench([on('/a', 303), json({})]);
    await see.http.json('https://a.example.com/', { json: { x: 1 } });
    expect(see.calls.map((c) => [c.init.method, c.init.body, (c.init.headers as Record<string, string>)['content-type']])).toEqual([['POST', '{"x":1}', 'application/json'], ['GET', undefined, undefined]]);
    const same = bench([on('/a', 307), json({})]);
    await same.http.json('https://a.example.com/', { json: { x: 1 } });
    expect(same.calls.map((c) => [c.init.method, c.init.body])).toEqual([['POST', '{"x":1}'], ['POST', '{"x":1}']]);
    // An answer the caller asked to see is handed over as it is.
    const shown = bench([on('https://b.example.com/')]);
    expect((await shown.http.send('https://a.example.com/', { also: [302] })).status).toBe(302);
    expect(shown.calls).toHaveLength(1);
  });
});

describe('a name that is looked up', () => {
  const servers: Server[] = [];
  afterEach(() => void servers.splice(0).forEach((x) => x.close()));
  /** A server on this computer. In these tests 127.0.0.1 stands for an address on the internet, everything else for one inside. */
  async function server(): Promise<{ port: number; seen: string[] }> {
    const seen: string[] = [];
    const s = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (p: Buffer) => parts.push(p));
      req.on('end', () => {
        seen.push(`${req.method} ${req.url} ${req.headers.host}`);
        if (req.url === '/packed') return void res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(gzipSync('{"packed":true}'));
        if (req.url === '/on') return void res.writeHead(302, { location: 'http://inside.example.com/' }).end();
        if (req.url === '/slow') return;
        res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'] }).end(JSON.stringify({ method: req.method, body: Buffer.concat(parts).toString(), own: req.headers['x-own'] ?? null }));
      });
    });
    servers.push(s);
    await new Promise<void>((done) => s.listen(0, '127.0.0.1', done));
    return { port: (s.address() as AddressInfo).port, seen };
  }
  const answers = (list: string[][]) => {
    let asked = 0;
    const lookup: Lookup = (_host, options, callback) => {
      const now = list[Math.min(asked++, list.length - 1)].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
      if (options.all) callback(null, now);
      else callback(null, now[0].address, now[0].family);
    };
    return { lookup, asked: () => asked };
  };
  const outside = (a: string) => a !== '127.0.0.1';

  it('goes to the address that was checked, also when the name answers differently the next time', async () => {
    const { port, seen } = await server();
    // First an address on the internet, from then on one inside: a name that changes its answer between check and use.
    const names = answers([['127.0.0.1'], ['10.0.0.1']]);
    const ask = pinnedFetch({ lookup: names.lookup, inside: outside });
    const r = await ask(`http://files.example.com:${port}/a?b=1`, { method: 'POST', body: '{"x":1}', headers: { 'x-own': 'y' } });
    expect(await r.json()).toEqual({ method: 'POST', body: '{"x":1}', own: 'y' });
    expect(r.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(seen).toEqual([`POST /a?b=1 files.example.com:${port}`]);
    expect(names.asked(), 'one look for one connection: the check and the use are the same answer').toBe(1);
    // The next connection looks again, gets the inside address, and is refused before anything is sent.
    const p = await problem(ask(`http://files.example.com:${port}/a`, {}));
    expect([p.kind, p.message]).toEqual(['setup', expect.stringContaining('private network')]);
    expect(seen).toHaveLength(1);
  });
  it('refuses a name that leads inside, also when only one of its answers does', async () => {
    const { port, seen } = await server();
    for (const list of [['127.0.0.1'], ['169.254.169.254'], ['8.8.8.8', '10.0.0.5'], ['::1'], ['::ffff:127.0.0.1'], []]) {
      const p = await problem(pinnedFetch({ lookup: answers([list]).lookup })(`http://rebind.example.com:${port}/`, {}));
      expect(p.kind, list.join()).toBe('setup');
    }
    expect((await problem(pinnedFetch()(`http://127.0.0.1:${port}/`, {}))).kind).toBe('setup');
    expect((await problem(pinnedFetch()(`http://[::1]:${port}/`, {}))).kind).toBe('setup');
    expect(seen).toEqual([]);
  });
  it('unpacks an answer, hands a redirect back unfollowed, and stops when it is told to', async () => {
    const { port } = await server();
    const ask = pinnedFetch({ lookup: answers([['127.0.0.1']]).lookup, inside: outside });
    const packed = await ask(`http://a.example.com:${port}/packed`, {});
    expect(packed.headers.get('content-encoding')).toBeNull();
    expect(await packed.json()).toEqual({ packed: true });
    const on = await ask(`http://a.example.com:${port}/on`, {});
    expect([on.status, on.headers.get('location')]).toEqual([302, 'http://inside.example.com/']);
    const stop = new AbortController();
    const slow = ask(`http://a.example.com:${port}/slow`, { signal: stop.signal });
    setTimeout(() => stop.abort(), 50);
    await expect(slow).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('the end of a run and of a call', () => {
  /** A service that never answers: the call ends when the caller stops waiting. */
  const hanging: Fetch = (_url, init) => new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
  /** A service that begins its answer and then says nothing more. */
  const stalling: Fetch = async (_url, init) =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(Buffer.from('{"a":'));
          init.signal!.addEventListener('abort', () => c.error(init.signal!.reason));
        },
      }),
    );
  /** The run has a second left, as the smallest time a call gets. */
  const lastSecond = (fetch: Fetch) => createHttp({ fetch, now: () => 1_000_000_000_000, timeLeft: () => 300, reserve: 100, wait: async () => undefined });
  const all = async (s: AsyncIterable<Uint8Array>) => {
    const parts: Uint8Array[] = [];
    for await (const p of s) parts.push(p);
    return Buffer.concat(parts).toString();
  };

  it('says "the time of this run is over" when the run ends while the service is silent', async () => {
    const p = await problem(lastSecond(hanging).json('https://a.example.com/'));
    expect(p).toMatchObject({ kind: 'limit', more: { code: TIME_UP } });
  });
  it('says the same when the run ends in the middle of an answer', async () => {
    expect(await problem(lastSecond(stalling).json('https://a.example.com/'))).toMatchObject({ kind: 'limit', more: { code: TIME_UP } });
    expect(await problem(lastSecond(stalling).bytes('https://a.example.com/'))).toMatchObject({ kind: 'limit', more: { code: TIME_UP } });
  });
  it('says the same when the run ends in the middle of a large file', async () => {
    const file = await lastSecond(stalling).stream('https://a.example.com/file');
    expect(await problem(all(file))).toMatchObject({ kind: 'limit', more: { code: TIME_UP } });
  });
  it('calls a call that only ran out of its own time a slow service', async () => {
    const http = createHttp({ fetch: hanging, wait: async () => undefined });
    const p = await problem(http.json('https://a.example.com/', { timeout: 30, once: true }));
    expect(p).toMatchObject({ kind: 'network', message: expect.stringContaining('took too long') });
    expect(p.more.code).toBeUndefined();
  });
  it('gives a large file the time it needs: the limit of a stream is for the start of the answer only', async () => {
    const slow: Fetch = async (_url, init) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(Buffer.from('first '));
            const t = setTimeout(() => (c.enqueue(Buffer.from('second')), c.close()), 150);
            init.signal!.addEventListener('abort', () => (clearTimeout(t), c.error(init.signal!.reason)));
          },
        }),
      );
    const http = createHttp({ fetch: slow, wait: async () => undefined });
    expect(await all(await http.stream('https://a.example.com/file', { timeout: 40 }))).toBe('first second');
    // A whole answer has to be there within the time of the call.
    expect((await problem(http.bytes('https://a.example.com/file', { timeout: 40, once: true }))).kind).toBe('network');
  });
  it('marks an answer that is too large, so that a file like that can be kept as missing', async () => {
    const { http } = bench([new Response('x'.repeat(100)), new Response('x'.repeat(100), { headers: { 'content-length': '100' } })]);
    for (let i = 0; i < 2; i++) expect(await problem(http.bytes('https://a.example.com/', { maxBytes: 10 }))).toMatchObject({ kind: 'format', more: { code: TOO_LARGE } });
  });
});

describe('small parts', () => {
  it('knows local addresses', () => {
    for (const h of ['localhost', 'x.local', '192.168.1.1', '172.20.0.1', '100.64.0.1', '[fd00::1]', '0.0.0.0']) expect(isLocalAddress(h), h).toBe(true);
    for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '[2001:db8::1]']) expect(isLocalAddress(h), h).toBe(false);
    // Ranges that stand for an address inside, and an IPv4 address written as IPv6 in every way there is.
    for (const h of ['192.0.0.1', '198.18.0.1', '198.19.255.254', '[64:ff9b::7f00:1]', '[2002:7f00:1::]', '[::127.0.0.1]', '[::7f00:1]', '[::ffff:10.0.0.1]', '[::ffff:a00:1]', '[::]', '[fe80::1%25eth0]', '[ff02::1]', '[2001:0:53aa:64c::1]', '255.255.255.255', '1.2.3', 'intranet', 'db.corp']) expect(isLocalAddress(h), h).toBe(true);
    for (const h of ['[2606:4700:4700::1111]', '198.17.255.255', '198.20.0.1', '192.0.1.1', '223.255.255.254', 'home.example.com']) expect(isLocalAddress(h), h).toBe(false);
    // However a number is written, the address of a request names it the plain way before it is checked.
    for (const u of ['https://2130706433/', 'https://0x7f.1/', 'https://0177.0.0.1/', 'https://127.1/', 'https://[0:0:0:0:0:ffff:7f00:1]/']) expect(isLocalAddress(new URL(u).hostname), u).toBe(true);
  });
  it('reads every kind of "come back later"', () => {
    const now = 1_700_000_000_000;
    const h = (o: Record<string, string>) => retryAfterMs(new Headers(o), now);
    expect(h({ 'retry-after': '1.5' })).toBe(1500);
    expect(h({ 'retry-after': new Date(now + 5000).toUTCString() })).toBe(5000);
    expect(h({ 'x-ratelimit-reset': String(now / 1000 + 9) })).toBe(9000);
    expect(h({ 'x-ratelimit-reset': '12' })).toBe(12_000);
    expect(h({})).toBeUndefined();
  });
  it('hides secrets and queries', () => {
    expect(redact('a very-secret-key b', ['very-secret-key'])).toBe('a (hidden) b');
    // However it is written: an address, a form, JSON of any program, hex.
    const key = 'gr\u00fcn/key &"x+y 77';
    const written = [
      key, 'gr%C3%BCn%2Fkey%20%26%22x%2By%2077', 'gr%c3%bcn%2fkey%20%26%22x%2by%2077', 'gr%C3%BCn%2Fkey+%26%22x%2By+77', 'gr%c3%bcn%2fkey+%26%22x%2by+77',
      'gr\u00fcn/key &\\"x+y 77', 'gr\u00fcn\\/key &\\"x+y 77', 'gr\\u00fcn/key &\\"x+y 77', 'gr\\u00FCn\\/key &\\"x+y 77', 'gr\\u00fcn\\/key &\\"x+y 77',
      Buffer.from(key).toString('hex'), Buffer.from(key).toString('hex').toUpperCase(), Buffer.from(key).toString('base64'),
    ];
    for (const w of written) {
      expect(redact(`<${w}>`, [key]).replace(/=*>$/, '>'), w).toMatch(/^<\(hidden\)[A-Za-z0-9+/]?>$/);
      expect(Buffer.from(redactBytes(Buffer.from(`<${w}>`), [key])).toString(), w).toContain('<(hidden)');
    }
    expect(safeAddress('https://u:p@x.example.com/a?b=c')).toBe('x.example.com/a');
  });
});
