import { createSocket } from 'node:dgram';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { WARCParser } from 'warcio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChromePages, findBrowser, localPages } from './capture-page.js';
import type { Lookup } from './net.js';
import { openGate, type Gate } from './page-gate.js';
import { checkPage, countsVisitors, unsafeAddress } from './page-check.js';
import { robotsAllow } from './robots.js';
import { textOf } from './search/extract.js';

describe('robots.txt', () => {
  const txt = `# a comment\nUser-agent: Other\nUser-agent: ArchiveSuite\nDisallow: /private/\nAllow: /private/open\nDisallow: /*.pdf$\n\nUser-agent: *\nDisallow: /\n`;
  it('is followed: own group, longest rule, signs', () => {
    const ok = (p: string, t = txt) => robotsAllow(t, `https://example.com${p}`);
    expect([ok('/'), ok('/private/x'), ok('/private/open/x'), ok('/a.pdf'), ok('/a.pdf?x=1')]).toEqual([true, false, true, false, true]);
    expect(robotsAllow(txt, 'https://example.com/', 'Another')).toBe(false);
    expect(ok('/x', 'User-agent: *\nDisallow:\n')).toBe(true);
    expect(ok('/x', '<html>not found</html>')).toBe(true);
    expect(ok('/a%20b', 'User-agent: *\nDisallow: /a b\n')).toBe(false);
    expect(ok('/same', 'User-agent: *\nDisallow: /same\nAllow: /same\n')).toBe(true);
    const slow = `User-agent: *\nDisallow: /${'*a'.repeat(5000)}$\n`;
    const t0 = performance.now();
    ok(`/${'a'.repeat(5000)}b`, slow);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('what a page is', () => {
  const page = (o: Partial<Parameters<typeof checkPage>[1]> = {}) => checkPage('https://example.com/pat', { address: 'https://example.com/pat', status: 200, title: 'Pat', text: 'Words '.repeat(200), rendered: '<p>Words</p>', ...o });
  it('is told apart', () => {
    expect(page()).toBe('good');
    expect(page({ address: 'https://example.com/login?next=/pat' })).toBe('sign-in');
    expect(page({ status: 401 })).toBe('sign-in');
    expect(page({ text: 'Sign in to go on', rendered: '<form><input name="p" type="password"></form>' })).toBe('sign-in');
    expect(page({ status: 403 })).toBe('blocked');
    expect(page({ title: 'Just a moment...', text: 'Checking your browser' })).toBe('blocked');
    expect(page({ text: `Just a moment, please. ${'Words '.repeat(200)}` })).toBe('good');
    expect(page({ status: 404 })).toBe('gone');
    expect(page({ status: 500 })).toBe('fault');
  });
  it('a page built to be slow to look through costs no more than its length', () => {
    // 500,000 signs of half-written boxes took about 50 seconds.
    const began = Date.now();
    expect(page({ text: 'short', rendered: '<input '.repeat(72_000) })).toBe('good');
    expect(Date.now() - began).toBeLessThan(5000);
    expect(page({ text: 'short', rendered: `${'<input '.repeat(5000)}<input class="${'x'.repeat(500)}" type=password>` })).toBe('sign-in');
  });
  it('leaves out counters and everything inside a network', () => {
    expect(countsVisitors('https://www.google-analytics.com/g/collect', 'example.com')).toBe(true);
    expect(countsVisitors('https://example.com/collect', 'example.com')).toBe(false);
    for (const a of ['http://127.0.0.1/', 'http://localhost:9001/', 'http://169.254.169.254/', 'http://[::1]/', 'file:///etc/passwd', 'http://intern/', 'http://2130706433/', 'http://a.internal/']) expect(unsafeAddress(a), a).toBe(true);
    expect(unsafeAddress('https://example.com/')).toBe(false);
  });
});

/** Names for the tests: "inner.test" leads inside, "turns.test" does so once `turned` is set, every other name is outside. */
let turned = false;
const lookup: Lookup = (host, options, callback) => {
  const address = host === 'inner.test' || (host === 'turns.test' && turned) ? '127.0.0.2' : '127.0.0.1';
  if (options.all) callback(null, [{ address, family: 4 }]);
  else callback(null, address, 4);
};
const inside = (address: string): boolean => address !== '127.0.0.1';

describe("the browser's way out", () => {
  let server: Server;
  let port: number;
  let gate: Gate;
  const asked: string[] = [];
  const through = (g: Gate, address: string) =>
    new Promise<{ status: number; body: string } | 'no answer'>((resolve) => {
      const at = new URL(g.address);
      const q = request({ host: at.hostname, port: at.port, path: address, headers: { host: new URL(address).host } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        res.on('close', () => resolve('no answer'));
      });
      q.on('error', () => resolve('no answer'));
      q.end();
    });
  /** Opens a tunnel as the browser does for https and WebSocket, and asks one thing through it. */
  const tunnel = (g: Gate, to: string) =>
    new Promise<{ status: number; body: string }>((resolve) => {
      const at = new URL(g.address);
      const q = request({ host: at.hostname, port: at.port, method: 'CONNECT', path: to });
      q.on('connect', (res, socket) => {
        let body = '';
        if (res.statusCode !== 200) {
          socket.destroy();
          return resolve({ status: res.statusCode ?? 0, body });
        }
        socket.on('data', (c: Buffer) => (body += c.toString('latin1')));
        socket.on('close', () => resolve({ status: 200, body }));
        socket.write('GET /tunnel HTTP/1.1\r\nHost: outer.test\r\nConnection: close\r\n\r\n');
      });
      q.on('error', () => resolve({ status: 0, body: '' }));
      q.end();
    });
  beforeAll(async () => {
    server = createServer((q, s) => {
      asked.push(q.url!);
      if (q.url === '/large') return void s.writeHead(200, { 'content-type': 'application/octet-stream' }).end(Buffer.alloc(300_000, 1));
      s.writeHead(200, { 'content-type': 'text/plain', 'x-asked-as': String(q.headers.host), 'x-proxy': String(q.headers['proxy-connection'] ?? 'none') }).end(`answer to ${q.url}`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    gate = await openGate({ lookup, inside });
  });
  afterAll(async () => {
    await gate.close();
    server.close();
  });

  it('lets a page on the internet through, plain and through a tunnel', async () => {
    expect(await through(gate, `http://outer.test:${port}/hello?a=1`)).toEqual({ status: 200, body: 'answer to /hello?a=1' });
    const t = await tunnel(gate, `outer.test:${port}`);
    expect(t.status).toBe(200);
    expect(t.body).toContain('answer to /tunnel');
    expect(gate.refused.size).toBe(0);
  });

  it('checks a name again for every connection, so a name that changes its answer never leads inside', async () => {
    turned = false;
    expect(await through(gate, `http://turns.test:${port}/first`)).toMatchObject({ status: 200 });
    turned = true;
    asked.length = 0;
    expect(await through(gate, `http://turns.test:${port}/second`)).toBe('no answer');
    expect((await tunnel(gate, `turns.test:${port}`)).status).toBe(403);
    expect((await tunnel(gate, `inner.test:${port}`)).status).toBe(403);
    expect(asked).toEqual([]);
    expect([...gate.refused].sort()).toEqual(['inner.test', 'turns.test']);
    turned = false;
  });

  it('refuses this computer, private networks and the cloud\'s own addresses when they are written as numbers', async () => {
    const strict = await openGate();
    try {
      asked.length = 0;
      for (const a of [`http://127.0.0.1:${port}/x`, `http://[::1]:${port}/x`, 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/', `http://[::ffff:127.0.0.1]:${port}/x`]) expect(await through(strict, a), a).toBe('no answer');
      for (const a of [`127.0.0.1:${port}`, `[::1]:${port}`, '169.254.169.254:80', '192.168.1.1:443', `localhost:${port}`]) expect((await tunnel(strict, a)).status, a).toBe(403);
      expect(asked).toEqual([]);
      expect(strict.refused.has('127.0.0.1') && strict.refused.has('::1') && strict.refused.has('localhost')).toBe(true);
    } finally {
      await strict.close();
    }
  });

  it('shuts when a page has had its share', async () => {
    const small = await openGate({ lookup, inside, most: 100_000 });
    try {
      expect(await through(small, `http://outer.test:${port}/hello`)).toMatchObject({ status: 200 });
      expect(small.full).toBe(false);
      expect(await through(small, `http://outer.test:${port}/large`)).toBe('no answer');
      expect(small.full).toBe(true);
      asked.length = 0;
      expect(await through(small, `http://outer.test:${port}/hello`)).toBe('no answer');
      expect((await tunnel(small, `outer.test:${port}`)).status).toBe(503);
      expect(asked).toEqual([]);
    } finally {
      await small.close();
    }
  });

  it('hands on what the browser asked, without its words to the gate', async () => {
    const at = new URL(gate.address);
    const headers = await new Promise<Record<string, unknown>>((resolve) => {
      request({ host: at.hostname, port: at.port, path: `http://outer.test:${port}/h`, headers: { host: `outer.test:${port}`, 'proxy-connection': 'keep-alive' } }, (res) => {
        res.resume();
        resolve(res.headers);
      }).end();
    });
    expect(headers).toMatchObject({ 'x-asked-as': `outer.test:${port}`, 'x-proxy': 'none' });
  });
});

const pages = localPages({ allowLocal: true });
if (!pages && process.env.CI) throw new Error('These tests need Chrome, Edge or Chromium. Set CHROME_PATH.');

describe.skipIf(!pages)('a page in a real browser', () => {
  let server: Server;
  let at: string;
  const asked: string[] = [];
  beforeAll(async () => {
    server = createServer((q, s) => {
      asked.push(q.url!);
      if (q.url === '/style.css') return void s.writeHead(200, { 'content-type': 'text/css' }).end('body{margin:0;font:20px Arial} div{height:1000px}');
      if (q.url === '/lazy.png') {
        const p = new PNG({ width: 200, height: 100 });
        for (let i = 0; i < p.data.length; i++) p.data[i] = i % 2 ? 255 : 0; // green
        return void s.writeHead(200, { 'content-type': 'image/png' }).end(PNG.sync.write(p));
      }
      if (q.url === '/moved') return void s.writeHead(302, { location: '/long' }).end();
      const port = (server.address() as AddressInfo).port;
      const html = (body: string): void => void s.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>${body}`);
      if (q.url === '/outer') return html(`<title>Outer</title><p>Outer page</p><img src="http://inner.test:${port}/lazy.png"><script>try { new WebSocket('ws://inner.test:${port}/ws') } catch (e) {} fetch('http://inner.test:${port}/secret', { mode: 'no-cors' }).catch(() => {})</script>`);
      if (q.url?.startsWith('/moving')) return html(`<title>Moving</title><p>Moving page</p><script>setTimeout(() => location.replace('/moving?' + Math.random()), 150)</script>`);
      if (q.url === '/turning') {
        turned = true; // from now on the page's own name answers with an address inside
        return html('<title>Turning</title><p>Turning page</p><script>setTimeout(() => fetch("/secret").catch(() => {}), 200)</script>');
      }
      if (q.url === '/heavy') return html(`<title>Heavy</title><p>Heavy page</p><link rel=stylesheet href=/style.css><script src=/packed.js></script><img src=/endless.bin><iframe src="http://other.test:${port}/frame"></iframe>`);
      if (q.url === '/packed.js') {
        const packed = gzipSync(`// ${'x'.repeat(500_000)}`);
        return void s.writeHead(200, { 'content-type': 'text/javascript', 'content-encoding': 'gzip', 'content-length': packed.length }).end(packed);
      }
      if (q.url === '/endless.bin') {
        s.writeHead(200, { 'content-type': 'application/octet-stream' }); // no length is told
        for (let i = 0; i < 10; i++) s.write(Buffer.alloc(30_000, 7));
        return void s.end();
      }
      if (q.url === '/frame') {
        const packed = gzipSync('<!doctype html><p>inside the frame</p>');
        return void s.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': packed.length }).end(packed);
      }
      if (q.url?.startsWith('/calls') || q.url?.startsWith('/popup')) {
        // Tries the call from the page itself, from a frame it has just made, and from a window it opens.
        const call = `const call = (w) => { try { const pc = new w.RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${q.url.split('=')[1]}' }] }); pc.createDataChannel('x'); pc.createOffer().then((o) => pc.setLocalDescription(o)); } catch (e) {} };`;
        const more = q.url.startsWith('/calls') ? `const f = document.createElement('iframe'); document.body.append(f); call(f.contentWindow); window.open('/popup?udp=${q.url.split('=')[1]}');` : '';
        return html(`<title>Calls</title><p>Calls page</p><script>${call} call(window); ${more}</script>`);
      }
      const colours = Array.from({ length: 21 }, (_x, i) => `<div style="background:rgb(${i * 10},0,200)">Part ${i}</div>`).join('');
      return void s.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'a=1' }).end(`<!doctype html><title>Long page</title><link rel=stylesheet href=/style.css>${colours}<img src=/lazy.png loading=lazy width=200 height=100 style="display:block"><script>document.body.append('made by the script'); fetch('https://www.google-analytics.com/collect').catch(()=>0)</script>`);
    });
    server.on('upgrade', (q, socket) => {
      asked.push(`upgrade ${q.url}`);
      socket.destroy();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  // Like the function in the cloud, but with the names of the tests and with small limits.
  const strict = new ChromePages(async () => ({ executablePath: findBrowser()!, args: process.env.CI ? ['--no-sandbox'] : [], lookup, inside, limits: { oneBody: 100_000 } }));
  const named = (name: string, path: string): string => `http://${name}:${new URL(at).port}${path}`;
  const records = async (warc: Uint8Array): Promise<Map<string, string>> => {
    const all = new Map<string, string>();
    for await (const r of new WARCParser((async function* () { yield warc; })())) if (r.warcType === 'response') all.set(new URL(r.warcTargetURI ?? '').pathname, Buffer.from(await r.readFully()).toString('latin1'));
    return all;
  };
  afterAll(async () => {
    await pages!.close();
    await strict.close();
    server.close();
  });

  it('is taken whole, to its very end', async () => {
    const p = await pages!.open(`${at}/moved`);
    expect(p).toMatchObject({ address: `${at}/long`, status: 200, title: 'Long page', blocked: 1 });
    expect(p.text).toContain('Part 20');
    expect(p.text).toContain('made by the script');
    const png = PNG.sync.read(Buffer.from(p.picture.data));
    expect(png.width).toBe(1280);
    expect(png.height).toBeGreaterThan(21_000);
    const dot = (x: number, y: number) => [...png.data.subarray((y * 1280 + x) * 4, (y * 1280 + x) * 4 + 3)];
    for (const i of [0, 5, 6, 12, 16, 17, 20]) expect(dot(600, i * 1000 + 500), `part ${i}`).toEqual([i * 10, 0, 200]);
    expect(dot(50, 21_050), 'the picture that loads late').toEqual([0, 255, 0]);
    expect((await textOf('page.pdf', undefined, p.pdf.data)).text).toContain('Part 20');
    const records: string[] = [];
    for await (const r of new WARCParser((async function* () { yield p.warc.data; })())) {
      const body = Buffer.from(await r.readFully()).toString('latin1');
      records.push(`${r.warcType} ${(r.warcTargetURI ?? '').replace(at, '')}${body.includes('Part 20') ? ' whole' : ''}`);
    }
    expect(records).toEqual(expect.arrayContaining(['request /moved', 'response /moved', 'response /long whole', 'response /style.css', 'response /lazy.png']));
  }, 120_000);

  it('never leaves the public internet, and says when there is no such page', async () => {
    const strict = new ChromePages(async () => ({ executablePath: 'not needed', args: [] }));
    asked.length = 0;
    await expect(strict.open(`${at}/long`)).rejects.toMatchObject({ kind: 'setup' });
    expect(asked).toHaveLength(0);
    await expect(pages!.open('http://127.0.0.1:59999/')).rejects.toMatchObject({ kind: 'network' });
  }, 120_000);

  it('says in plain words that a page goes on to another one by itself all the time', async () => {
    await expect(pages!.open(`${at}/moving`)).rejects.toMatchObject({ kind: 'network', message: `The page ${at}/moving goes on to another page by itself before it can be kept.` });
  }, 120_000);

  it('keeps a page whose parts lead inside, without asking for those parts', async () => {
    turned = false;
    asked.length = 0;
    const p = await strict.open(named('outer.test', '/outer'));
    expect(p).toMatchObject({ status: 200, title: 'Outer' });
    expect(p.text).toContain('Outer page');
    expect(asked.filter((a) => a !== '/favicon.ico')).toEqual(['/outer']);
  }, 120_000);

  it('drops a page whose own name starts to lead inside after its first answer', async () => {
    turned = false;
    asked.length = 0;
    await expect(strict.open(named('turns.test', '/turning'))).rejects.toMatchObject({ kind: 'setup' });
    expect(asked.filter((a) => a !== '/favicon.ico')).toEqual(['/turning']);
    // And when the name leads inside from the start, the browser isn't asked at all.
    asked.length = 0;
    await expect(strict.open(named('inner.test', '/outer'))).rejects.toMatchObject({ kind: 'setup' });
    expect(asked).toEqual([]);
    turned = false;
  }, 120_000);

  it('weighs an answer as it comes, whatever its header says, and leaves out what is too heavy', async () => {
    turned = false;
    const p = await strict.open(named('outer.test', '/heavy'));
    expect(p.text).toContain('Heavy page');
    const kept = await records(p.warc.data);
    expect(kept.get('/heavy')).toContain('Heavy page');
    expect(kept.get('/style.css')).toContain('margin:0');
    // Small on its way and large when opened, and one that tells no length: both are in the list, without their bodies.
    expect(kept.has('/packed.js') && kept.has('/endless.bin')).toBe(true);
    expect(kept.get('/packed.js')!.length).toBeLessThan(2000);
    expect(kept.get('/endless.bin')!.length).toBeLessThan(2000);
    expect(kept.get('/frame')).toContain('inside the frame');
  }, 120_000);

  it('lets no call between two browsers leave by a way of its own, and opens no second window', async () => {
    const udp = createSocket('udp4');
    const got: number[] = [];
    udp.on('message', (m) => got.push(m.length));
    await new Promise<void>((r) => udp.bind(0, '127.0.0.1', r));
    try {
      asked.length = 0;
      const p = await pages!.open(`${at}/calls?udp=${udp.address().port}`);
      expect(p.text).toContain('Calls page');
      await new Promise((r) => setTimeout(r, 1500));
      expect(got).toEqual([]);
      expect(asked.filter((a) => a.startsWith('/popup'))).toEqual([]);
    } finally {
      udp.close();
    }
  }, 120_000);
});
