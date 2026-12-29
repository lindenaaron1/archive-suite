/** The whole program over HTTP, the way the web page, a phone and the browser button use it. Nothing here is made up but the service. */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CheckAnswer, ConnectionDetail, ConnectionList, DeviceKey, ItemView, Job, SearchAnswer, ServiceList, UploadLook, UploadPlan } from '../client/types.js';
import { makeSignIn } from '../client/signin.js';
import { signBody, signDevice } from '../webhook.js';
import { openZip } from '../zip.js';
import { startMadeUp } from './made-up.js';
import { LocalSignIn, startLocal, type Local } from './server.js';

const sha = (d: Uint8Array | string) => createHash('sha256').update(d).digest('hex');
const folder = mkdtempSync(path.join(tmpdir(), 'archive-local-'));
const lines: string[] = [];
let local: Local;
let made: Awaited<ReturnType<typeof startMadeUp>>;
let token = '';

const open = (o: { password?: string } = {}) => startLocal({ folder, port: 0, tick: 1, log: (l) => void lines.push(JSON.stringify(l)), ...o });
beforeAll(async () => {
  made = await startMadeUp(0, 'the-key-of-this-test');
  local = await open();
});
afterAll(async () => {
  await local.close();
  await made.close();
  rmSync(folder, { recursive: true, force: true });
});

async function call<T = any>(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T; headers: Headers }> {
  const r = await fetch(local.address + p, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), authorization: `Bearer ${token}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await r.text();
  return { status: r.status, headers: r.headers, body: (text.startsWith('{') ? JSON.parse(text) : text) as T };
}
async function until<T>(what: () => Promise<T | undefined | false>, seconds = 40): Promise<T> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
    const r = await what();
    if (r) return r;
    await new Promise((x) => setTimeout(x, 100));
  }
  throw new Error(`Waited too long. Last lines of the log:\n${lines.slice(-8).join('\n')}`);
}
const job = (id: string) => until(async () => {
  const j = (await call<Job>('GET', `/api/jobs/${id}`)).body;
  return ['done', 'failed'].includes(j.state) && j;
});
const search = async (q: string) => (await call<SearchAnswer>('GET', `/api/items?${q}`)).body;
const demo = () => ({ service: 'example', name: 'Try it', fields: { address: made.address, key: made.service.key }, allowed: true });

describe('the local mode', () => {
  it('lets nobody in without the password', async () => {
    expect((await call('GET', '/api/health')).body).toMatchObject({ ok: true, app: 'archive-suite', mode: 'local' });
    expect((await call('GET', '/config.json')).body).toMatchObject({ mode: 'local' });
    expect((await call('GET', '/api/connections')).status).toBe(401);
    expect((await call('GET', '/api/local/signin')).body).toEqual({ first: true });
    expect((await call('POST', '/api/local/first', { password: 'short' })).status).toBe(400);
    const r = await call('POST', '/api/local/first', { password: 'a made-up password' });
    expect(r.status).toBe(200);
    expect((await call('POST', '/api/local/first', { password: 'another password' })).status).toBe(409);
    expect((await call('POST', '/api/local/signin', { password: 'wrong password!' })).status).toBe(401);
    token = (await call('POST', '/api/local/signin', { password: 'a made-up password' })).body.token;
    expect((await call('GET', '/api/connections')).status).toBe(200);
  });

  it('lets wrong passwords that are sent at the same time wait for each other, and refuses a flood', async () => {
    vi.useFakeTimers();
    try {
      const kept = new Map<string, Readonly<Record<string, string>>>();
      const s = new LocalSignIn({ get: async (n) => kept.get(n), set: async (n, v) => (kept.set(n, v), true) });
      await s.setPassword('a made-up password');
      const answers: number[] = [];
      const count = (status: number) => answers.filter((x) => x === status).length;
      for (let i = 0; i < 25; i++) void s.signIn('wrong password!').then((r) => answers.push(r.status));
      await vi.advanceTimersByTimeAsync(0);
      // The first three have no pause, the next ones have a longer and longer one, each after the one before it.
      expect([count(401), count(429)]).toEqual([3, 5]);
      await vi.advanceTimersByTimeAsync(1500);
      expect(count(401)).toBe(4);
      await vi.advanceTimersByTimeAsync(2000);
      expect(count(401)).toBe(5);
      await vi.advanceTimersByTimeAsync(120_000);
      expect([count(401), count(429)]).toEqual([20, 5]);
      const right = s.signIn('a made-up password');
      await vi.advanceTimersByTimeAsync(5000);
      expect((await right).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is signed in to by the page with the same steps as in AWS', async () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } as unknown as Storage;
    const real = fetch;
    vi.stubGlobal('fetch', (p: string, init?: RequestInit) => real(p.startsWith('/') ? local.address + p : p, init));
    try {
      const s = makeSignIn({ mode: 'local', version: '1.0.0' }, { storage });
      expect(await s.start()).toEqual({ ask: 'password' });
      await expect(s.password({ password: 'not the password' })).rejects.toThrow('The password is wrong.');
      expect(await s.password({ password: 'a made-up password' })).toEqual({ ask: 'nothing' });
      const mine = (await s.token())!;
      expect((await call('GET', '/api/settings', undefined, { authorization: `Bearer ${mine}` })).status).toBe(200);
      await s.signOut();
      expect((await call('GET', '/api/settings', undefined, { authorization: `Bearer ${mine}` })).status).toBe(401);
      expect(await s.token()).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses other pages and other names of this computer', async () => {
    const port = new URL(local.address).port;
    // Another page in the same browser: on the internet, on this computer at another port, or one without an address of its own.
    for (const origin of ['https://elsewhere.example.com', `https://127.0.0.1:${port}`, `http://127.0.0.1:${Number(port) + 1}`, 'http://localhost', `http://127.0.0.1:${port}.example.com`, 'null']) {
      expect((await call('GET', '/api/connections', undefined, { origin })).status, origin).toBe(403);
      expect((await call('POST', '/api/local/signin', { password: 'a made-up password' }, { origin })).status, origin).toBe(403);
    }
    for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]) expect((await call('GET', '/api/connections', undefined, { origin })).status, origin).toBe(200);
    // A name of its own that leads to this computer: the browser would send the page's sign-in along.
    const { request } = await import('node:http');
    const withHost = (host: string | undefined, p = '/') =>
      new Promise((r) => {
        const q = request(local.address + p, { headers: { authorization: `Bearer ${token}` } }, (res) => r(res.statusCode));
        if (host === undefined) q.removeHeader('host');
        else q.setHeader('host', host);
        q.end();
      });
    for (const host of ['elsewhere.example.com', `elsewhere.example.com:${port}`, `127.0.0.1.example.com:${port}`, '127.0.0.1', `[::1]:${port}`, undefined]) {
      for (const p of ['/', '/api/connections', '/config.json', '/files?x=1', '/device/x', '/hook/x']) expect(await withHost(host, p), `${host} ${p}`).toBe(host === undefined ? 400 : 403);
    }
    expect(await withHost(`LOCALHOST:${port}`, '/api/connections')).toBe(200);
  });

  it('is reached from this computer only', async () => {
    const { connect } = await import('node:net');
    const { networkInterfaces } = await import('node:os');
    const port = Number(new URL(local.address).port);
    expect(new URL(local.address).hostname).toBe('127.0.0.1');
    const reached = (host: string) =>
      new Promise<boolean>((r) => {
        const s = connect({ host, port });
        const end = (ok: boolean) => (s.destroy(), r(ok));
        s.once('connect', () => end(true)).once('error', () => end(false)).setTimeout(1500, () => end(false));
      });
    expect(await reached('127.0.0.1')).toBe(true);
    // The addresses this computer has in its networks lead nowhere at this port.
    const others = Object.values(networkInterfaces()).flatMap((list) => list ?? []).filter((a) => !a.internal && a.family === 'IPv4').map((a) => a.address);
    for (const address of others) expect(await reached(address), address).toBe(false);
  });

  it('takes no request larger than a function in AWS would be handed', async () => {
    const big = { name: 'x'.repeat(6 * 1024 * 1024) };
    expect((await call('POST', '/api/connections', big)).status).toBe(413);
    expect((await call('POST', '/api/connections', { name: 'x'.repeat(5 * 1024 * 1024) })).status).not.toBe(413);
  });

  it('lists the services, also those that are not added with fields', async () => {
    const l = (await call<ServiceList>('GET', '/api/services')).body;
    const by = new Map(l.services.map((s) => [s.id, s]));
    expect(by.get('gmail')).toMatchObject({ add: 'connection', signIn: false, tested: 'made-up data' });
    expect(by.get('android-messages')).toMatchObject({ add: 'device', device: 'android' });
    expect(JSON.stringify(l)).not.toContain('"check"');
    // The name on the button "Sign in with ..." is there exactly where a sign-in is.
    expect(l.services.some((s) => s.signIn)).toBe(true);
    expect(l.services.filter((s) => s.signIn !== (typeof s.signInName === 'string')).map((s) => s.id)).toEqual([]);
    const d = (await call('GET', '/api/services/gmail')).body;
    expect(d.fields.map((f: { id: string }) => f.id)).toEqual(['key', 'mailboxes', 'spam']);
    expect(d.returnAddress).toBe(`${local.address}/signin/return`);
  });

  let connection = '';
  it('says what is wrong with a new connection before anything is stored', async () => {
    expect((await call('POST', '/api/connections', { ...demo(), allowed: undefined })).body.error).toMatch(/yours/);
    expect((await call('POST', '/api/connections', { ...demo(), fields: { address: made.address } })).body).toMatchObject({ fields: { key: 'Fill this in.' } });
    expect((await call('POST', '/api/connections/try', { ...demo(), fields: { address: made.address, key: 'not-the-key-0000' } })).body).toMatchObject({ ok: false });
    expect((await call('POST', '/api/connections/try', demo())).body).toMatchObject({ ok: true, found: ['sample'] });
    expect((await call<ConnectionList>('GET', '/api/connections')).body).toMatchObject({ connections: [], sentence: 'Nothing is connected yet.' });
  });

  it('adds a connection, copies everything, finds it, opens it and compares it with its SHA-256', async () => {
    const added = await call<ConnectionDetail>('POST', '/api/connections', demo());
    expect(added.status).toBe(201);
    connection = added.body.id;
    expect(JSON.stringify(added.body)).not.toContain(made.service.key);
    expect((await call('POST', `/api/connections/${connection}/test`)).body).toMatchObject({ ok: true });
    const c = await until(async () => {
      const x = (await call<ConnectionDetail>('GET', `/api/connections/${connection}`)).body;
      return x.complete && !x.running && x;
    });
    expect(c).toMatchObject({ status: 'works', count: 7, pulls: true, filled: ['key'], addresses: { webhook: `${local.address}/hook/${connection}` } });
    expect((await call<ConnectionList>('GET', '/api/connections')).body).toMatchObject({ sentence: '1 of 1 connection is automatic.', counts: { all: 1, automatic: 1, failing: 0 } });

    const r = await until(async () => {
      const x = await search('q=lighthouse');
      return x.total > 0 && !x.waiting && x;
    });
    expect(r.items[0].snippet).toContain('\u0001lighthouse\u0002');
    const view = (await call<ItemView>('GET', `/api/items/${r.items[0].id}`)).body;
    expect(view.item).toMatchObject({ connector: 'example', byHand: false, way: 'connection', text: 'Here is the picture of the lighthouse.' });
    const f = view.item.files.find((x) => x.role === 'attachment')!;
    const link = (await call('GET', `/api/items/${view.item.id}/file?path=${encodeURIComponent(f.path)}`)).body;
    expect(link.download, 'a text file is never shown as a page').toBe(true);
    const got = await fetch(link.url);
    expect(got.headers.get('content-disposition')).toMatch(/^attachment; filename="lighthouse\.txt"/);
    expect(sha(new Uint8Array(await got.arrayBuffer()))).toBe(f.sha256);
    expect((await fetch(`${link.url.slice(0, -1)}${link.url.endsWith('0') ? '1' : '0'}`)).status).toBe(403);
    expect((await call('GET', `/api/items/${view.item.id}/file?path=../../keys.json`)).status).toBe(404);
    expect((await call<CheckAnswer>('POST', `/api/items/${view.item.id}/check`)).body).toMatchObject({ ok: true, files: [{ name: 'item.json', ok: true }, { ok: true }, { ok: true }] });

    // A file that somebody changed on the disk is noticed.
    const file = path.join(folder, 'archive', view.folder, f.path);
    const before = readFileSync(file);
    writeFileSync(file, 'something else');
    const bad = (await call<CheckAnswer>('POST', `/api/items/${view.item.id}/check`)).body;
    expect(bad.ok).toBe(false);
    expect(bad.files.filter((x) => !x.ok).map((x) => x.path)).toEqual([f.path]);
    writeFileSync(file, before);
  });

  it('filters by service, day and person', async () => {
    const all = await search('service=example&limit=3');
    expect(all).toMatchObject({ total: 7 });
    expect(all.items).toHaveLength(3);
    const second = await search(`service=example&limit=3&after=${all.next}`);
    expect(second.items.map((i) => i.id)).not.toContain(all.items[0].id);
    expect((await search('service=gmail')).total).toBe(0);
    const day = all.items[0].sentAt.slice(0, 10);
    expect((await search(`from=${day}&to=${day}`)).total).toBeGreaterThan(0);
    expect((await search('person=robin')).total).toBeGreaterThan(0);
    expect((await call('GET', '/api/items?from=nonsense')).status).toBe(400);
    expect((await call('GET', '/api/items/counts')).body).toMatchObject({ total: 7, services: [{ connector: 'example', count: 7 }] });
  });

  it('shows an edit as a second version and a deletion as a note', async () => {
    made.service.edit('m1', 'The lunch order is late.');
    made.service.delete('m2');
    await call('POST', `/api/connections/${connection}/run`);
    const r = await until(async () => {
      const x = await search('q=late');
      return x.total === 1 && x;
    });
    const view = (await call<ItemView>('GET', `/api/items/${r.items[0].id}`)).body;
    expect(view.versions.map((v) => v.kind)).toEqual(['message', 'edit']);
    const gone = await until(async () => {
      const x = await search('kind=deletion');
      return x.total === 1 && x;
    });
    expect((await call<ItemView>('GET', `/api/items/${gone.items[0].id}`)).body).toMatchObject({ deletedAt: expect.any(String), versions: [{ number: 1 }, { number: 2 }] });
  });

  it('makes a ZIP with a list of SHA-256 values that are right', async () => {
    const start = await call<Job>('POST', '/api/exports', { filters: { service: ['example'] } });
    expect(start.status).toBe(202);
    const j = await job(start.body.id);
    expect(j).toMatchObject({ state: 'done', done: 9, total: 9, files: [{ items: 9 }] });
    const zip = await openZip(new Uint8Array(await (await fetch(j.files![0].url)).arrayBuffer()));
    const files = new Map(zip.map((e) => [e.name, e]));
    const sums = Buffer.from(await files.get('SHA256SUMS.txt')!.bytes()).toString('utf8').trim().split('\n');
    expect(sums.length).toBeGreaterThanOrEqual(19);
    for (const line of sums) {
      const [, hash, name] = /^([0-9a-f]{64}) {2}(.+)$/.exec(line)!;
      expect(sha(await files.get(name)!.bytes())).toBe(hash);
    }
    expect(zip).toHaveLength(sums.length + 3);
    expect(Buffer.from(await files.get('list.csv')!.bytes()).toString('utf8').trim().split('\r\n')).toHaveLength(10);
    expect(await job((await call<Job>('POST', '/api/checks', { filters: {} })).body.id)).toMatchObject({ state: 'done', message: 'All 9 items are exactly as stored.', wrong: [] });
    expect(await job((await call<Job>('POST', '/api/exports', { filters: { q: 'nosuchword' } })).body.id)).toMatchObject({ state: 'failed', message: 'There is nothing to put into a ZIP.' });
  });

  it('takes a signed message at the address of the connection and refuses others', async () => {
    const { key } = (await call('POST', `/api/connections/${connection}/webhook-key`, {})).body;
    const h = made.service.hook(key, new Date(), [made.service.add(new Date(), 'Sent by itself.')]);
    const send = (headers: Record<string, string>) => fetch(`${local.address}/hook/${connection}`, { method: 'POST', headers, body: h.body });
    expect((await send({ ...h.headers, 'x-messages-signature': 'v1=00' })).status).toBe(401);
    expect((await send(h.headers)).status).toBe(200);
    expect((await fetch(`${local.address}/hook/aaaaaaaaaa`, { method: 'POST', body: '{}' })).status).toBe(404);
    const renewed = (await call('POST', `/api/connections/${connection}/webhook-key`, { renew: true })).body.key;
    expect(renewed).not.toBe(key);
    expect((await send(h.headers)).status).toBe(401);
  });

  it('pauses, goes on, and shows a failure in plain words', async () => {
    expect((await call('POST', `/api/connections/${connection}/pause`)).body).toMatchObject({ status: 'paused' });
    expect((await call('POST', `/api/connections/${connection}/run`)).status).toBe(400);
    expect((await call('POST', `/api/connections/${connection}/resume`)).body.status).not.toBe('paused');
    await call('PATCH', `/api/connections/${connection}`, { fields: { key: 'a-wrong-key-0000' }, name: 'Renamed' });
    const c = await until(async () => {
      const x = (await call<ConnectionDetail>('GET', `/api/connections/${connection}`)).body;
      return x.status === 'failing' && x;
    });
    expect(c).toMatchObject({ name: 'Renamed', lastError: { kind: 'key' } });
    expect((await call('GET', `/api/connections/${connection}/errors`)).body.errors[0].message).toMatch(/refused/);
    await call('PATCH', `/api/connections/${connection}`, { fields: { key: made.service.key } });
    await until(async () => (await call<ConnectionDetail>('GET', `/api/connections/${connection}`)).body.status === 'works');
  });

  it('keeps uploads of any kind, large ones in parts, and reads an export', async () => {
    const big = Buffer.alloc(40 * 1024 * 1024, 'a large made-up file ');
    const csv = 'date,from,to,message\n2026-02-01 10:00,Kim,Pat,The violin is ready\n2026-02-02 11:00,Pat,Kim,Thank you\n';
    const files: Array<[string, string | Buffer]> = [['letter.pdf', '%PDF-1.4 made up'], ['big.bin', big], ['chat.csv', csv]];
    const p = (await call<UploadPlan>('POST', '/api/uploads', { form: { what: 'letter', who: 'Kim Example', date: '2026-02-03', note: 'Found in the violin case.' }, files: files.map(([name, d]) => ({ name, size: Buffer.byteLength(d), type: '' })) })).body;
    expect(p.files.map((f) => (f.parts ? 'parts' : 'put'))).toEqual(['put', 'parts', 'put']);
    for (const f of p.files) {
      const data = Buffer.from(files[f.n][1]);
      if (f.put) {
        expect((await fetch(f.put.url, { method: 'PUT', body: Buffer.concat([data, Buffer.from('x')]) })).status).toBe(403);
        expect((await fetch(f.put.url, { method: 'PUT', headers: f.put.headers, body: data })).status).toBe(200);
        expect((await call('POST', `/api/uploads/${p.id}/finish`, { file: f.n })).status).toBe(204);
        continue;
      }
      const { size, count } = f.parts!;
      const { parts } = (await call('POST', `/api/uploads/${p.id}/parts`, { file: f.n, parts: Array.from({ length: count }, (_x, i) => i + 1) })).body;
      const done = [];
      for (const { part, url } of parts) done.push({ part, etag: (await fetch(url, { method: 'PUT', body: data.subarray((part - 1) * size, part * size) })).headers.get('etag') });
      expect((await call('POST', `/api/uploads/${p.id}/finish`, { file: f.n, parts: done.slice(1) })).status).toBe(400);
      expect((await call('POST', `/api/uploads/${p.id}/keep`, {})).body.error).toMatch(/big\.bin/);
      expect((await call('POST', `/api/uploads/${p.id}/finish`, { file: f.n, parts: done })).status).toBe(204);
    }
    const look = (await call<{ files: UploadLook[] }>('GET', `/api/uploads/${p.id}/look`)).body.files;
    expect(look.map((f) => f.reader?.id)).toEqual([undefined, undefined, 'csv']);
    const keep = await call<Job>('POST', `/api/uploads/${p.id}/keep`, { read: [{ n: 2, reader: 'csv', account: 'Pat', own: ['Pat'] }] });
    const j = await job(keep.body.id);
    expect(j, j.message).toMatchObject({ state: 'done', results: [{ name: 'letter.pdf', known: false }, { name: 'big.bin' }, { name: 'chat.csv', messages: 2 }] });
    const view = (await call<ItemView>('GET', `/api/items/${j.results![1].item}`)).body;
    expect(view.item).toMatchObject({ service: 'Uploaded by hand', byHand: true, way: 'upload', kind: 'file', onDay: '2026-02-03', extra: { what: 'Letter', who: 'Kim Example' }, text: 'Found in the violin case.' });
    expect(view.item.files[0]).toMatchObject({ size: big.length, sha256: sha(big) });
    const r = await until(async () => {
      const x = await search('q=violin&byHand=1');
      return x.total === 4 && x;
    });
    expect(r.items.every((i) => i.byHand)).toBe(true);
    expect((await call('GET', `/api/uploads/${p.id}/look`)).status).toBe(404);
    expect((await call('POST', '/api/uploads', { form: {}, files: [{ name: 'a', size: 1 }] })).body.error).toBe('Choose what it is.');
  });

  it('works with a phone: code, items, files, left-out numbers, report, key taken back', async () => {
    const added = (await call<DeviceKey>('POST', '/api/devices', { type: 'android', name: 'My phone', allowed: true })).body;
    expect(added.qr).toMatch(/^<svg/);
    // Nothing is fetched from a phone: it sends by itself.
    expect((await call<ConnectionDetail>('GET', `/api/connections/${added.device.connection}`)).body).toMatchObject({ pulls: false, device: added.device.id });
    const code = JSON.parse(Buffer.from(added.line.slice(4), 'base64url').toString('utf8')) as { a: string; d: string; k: string; t: string };
    expect(code).toMatchObject({ a: local.address, t: 'android', d: added.device.id });
    const phone = async (method: string, p: string, body?: unknown, key = code.k, time = Math.floor(Date.now() / 1000)) => {
      const text = body === undefined ? '' : JSON.stringify(body);
      const r = await fetch(code.a + p, { method, body: text || undefined, headers: { 'x-archive-device': code.d, 'x-archive-time': String(time), 'x-archive-signature': signDevice(key, time, method, p, text) } });
      return { status: r.status, body: (await r.json()) as any };
    };
    expect((await phone('GET', '/device/v1/settings')).body).toMatchObject({ paused: false, leftOut: [] });
    expect((await phone('GET', '/device/v1/settings', undefined, 'another key')).status).toBe(401);
    expect((await phone('GET', '/device/v1/settings', undefined, code.k, 1767225600)).body).toMatchObject({ error: expect.stringContaining('time stamp'), now: expect.any(String) });

    const picture = Buffer.from('a made-up picture');
    const text = (id: string, from: string, more: object = {}) => ({ id, account: '+15555550100', from: { address: from }, to: [{ address: '+15555550100' }], direction: 'in', sentAt: '2026-02-05T10:00:00Z', text: `Text ${id}`, conversation: { id: from }, ...more });
    const mms = text('mms-1', '+15555550111', { files: [{ name: 'photo.jpg', type: 'image/jpeg', sha256: sha(picture) }] });
    expect((await phone('POST', '/device/v1/items', { items: [text('sms-1', '+15555550111'), mms, { nonsense: 1 }] })).body.results).toEqual([
      { id: 'sms-1', result: 'stored' },
      { id: 'mms-1', result: 'files-missing', missing: [sha(picture)] },
      { id: '', result: 'refused', message: expect.any(String) },
    ]);
    const { files } = (await phone('POST', '/device/v1/files', { files: [{ sha256: sha(picture), size: picture.length, type: 'image/jpeg' }] })).body;
    expect((await fetch(files[0].url, { method: 'PUT', headers: files[0].headers, body: picture })).status).toBe(200);
    expect((await phone('POST', '/device/v1/items', { items: [text('sms-1', '+15555550111'), mms] })).body.results).toEqual([{ id: 'sms-1', result: 'known' }, { id: 'mms-1', result: 'stored' }]);

    const report = (await phone('POST', '/device/v1/report', { version: '1.0.0', os: 'Android 16', waiting: 3, problems: ['RCS chats are switched on.'], leftOut: [{ number: '+1 555-555-0122', since: '2026-02-06T08:00:00Z', out: true }] })).body;
    expect(report.leftOut).toEqual([{ number: '+1 555-555-0122', since: '2026-02-06T08:00:00.000Z' }]);
    expect((await phone('POST', '/device/v1/items', { items: [text('sms-2', '+15555550122')] })).body.results).toEqual([{ id: 'sms-2', result: 'left-out' }]);
    const view = (await call('GET', `/api/devices/${code.d}`)).body;
    expect(view).toMatchObject({ state: 'on', report: { waiting: 3, problems: ['RCS chats are switched on.'] }, leftOut: [{ since: '2026-02-06T08:00:00.000Z' }] });
    expect((await call('PUT', `/api/devices/${code.d}/left-out`, { number: '(555) 555-0122', out: false })).status).toBe(200);
    // The page spells the number in another way; it is the same number, and both changes are items of the archive.
    expect((await call('GET', `/api/devices/${code.d}`)).body.leftOut).toEqual([]);
    expect((await phone('GET', '/device/v1/settings')).body.leftOut).toEqual([]);
    const changes = await until(async () => {
      const x = await search('q="left out"&service=android-messages');
      return x.total === 2 && x;
    });
    expect(changes.items.map((i) => i.title.replace(/[\u0001\u0002]/g, '')).sort()).toEqual(['Messages with +1 555-555-0122 are archived again from now on', 'Messages with +1 555-555-0122 are left out from now on']);

    const next = (await call<DeviceKey>('POST', `/api/devices/${code.d}/new-key`)).body;
    expect((await phone('GET', '/device/v1/settings')).status).toBe(401);
    code.k = (JSON.parse(Buffer.from(next.line.slice(4), 'base64url').toString('utf8')) as { k: string }).k;
    expect((await phone('GET', '/device/v1/settings')).status).toBe(200);
    expect((await call('DELETE', `/api/devices/${code.d}`)).status).toBe(204);
    expect((await phone('GET', '/device/v1/settings')).status).toBe(401);
    expect((await search('service=android-messages&kind=message')).total, 'what it sent stays').toBe(2);
  });

  it('takes a page from the browser button and says who put it in', async () => {
    const added = (await call<DeviceKey>('POST', '/api/devices', { type: 'browser', allowed: true })).body;
    const code = JSON.parse(Buffer.from(added.line.slice(4), 'base64url').toString('utf8')) as { d: string; k: string };
    const address = 'https://social.example.com/pat';
    const body = JSON.stringify({ items: [{ id: address, version: '2026-02-07T10:00:00.000Z', kind: 'file', account: 'social.example.com', sentAt: '2026-02-07T10:00:00.000Z', title: 'Pat Example', text: 'My heron picture', extra: { address, pagePicture: true }, files: [{ name: 'page.png', type: 'image/png', data: Buffer.from('made up').toString('base64') }] }] });
    const time = Math.floor(Date.now() / 1000);
    const pre = await fetch(`${local.address}/device/v1/items`, { method: 'OPTIONS', headers: { origin: 'chrome-extension://abc' } });
    expect(pre.headers.get('access-control-allow-origin')).toBe('*');
    const r = await fetch(`${local.address}/device/v1/items`, { method: 'POST', body, headers: { origin: 'chrome-extension://abc', 'x-archive-device': code.d, 'x-archive-time': String(time), 'x-archive-signature': signDevice(code.k, time, 'POST', '/device/v1/items', body) } });
    expect(await r.json()).toMatchObject({ results: [{ id: address, result: 'stored' }] });
    const [found] = (await until(async () => {
      const x = await search('q=heron&service=saved-pages');
      return x.total === 1 && x;
    })).items;
    expect((await call<ItemView>('GET', `/api/items/${found.id}`)).body.item).toMatchObject({ byHand: true, way: 'browser-button', account: 'social.example.com', extra: { address }, sentAt: '2026-02-07T10:00:00.000Z' });
    expect((await call<ConnectionList>('GET', '/api/connections')).body.sentence).toBe('1 of 2 connections is automatic.');
  });

  it('takes own signed messages for automation services', async () => {
    const c = (await call<ConnectionDetail>('POST', '/api/connections', { service: 'signed-webhook', fields: { account: 'Pat' }, allowed: true })).body;
    const { key } = (await call('POST', `/api/connections/${c.id}/webhook-key`)).body;
    const body = JSON.stringify({ id: '1', from: 'kim@example.com', to: 'pat@example.com', date: '2026-02-08T10:00:00Z', text: 'By the automation' });
    const time = Math.floor(Date.now() / 1000);
    const r = await fetch(c.addresses.webhook!, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-archive-time': String(time), 'x-archive-signature': signBody(key, time, body) } });
    // The door keeps the request and answers; the message is read right after.
    expect(await r.json()).toEqual({ ok: true, kept: true });
    const stored = await until(async () => {
      const x = (await call<ConnectionDetail>('GET', `/api/connections/${c.id}`)).body;
      return x.count === 1 && x;
    });
    expect(stored).toMatchObject({ status: 'works' });
    await until(async () => (await search('q=automation')).total === 1);
    // A request that isn't signed with this connection's key is refused and nothing of it is kept.
    const bad = await fetch(c.addresses.webhook!, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-archive-time': String(time), 'x-archive-signature': signBody('another-key-1234', time, body) } });
    expect(bad.status).toBe(401);
  });

  it('answers an address that is none, and doesn\'t take it for a fault of its own', async () => {
    const { request } = await import('node:http');
    const { hostname, port } = new URL(local.address);
    const ask = (at: string) => new Promise<number>((ok, bad) => request({ hostname, port, path: at }, (r) => (r.resume(), ok(r.statusCode!))).on('error', bad).end());
    expect([await ask('/%zz'), await ask('//['), await ask('/%00'), await ask('/connections')]).toEqual([400, 400, 200, 200]);
  });

  it('shows and changes settings, the guide and the readers', async () => {
    expect((await call('GET', '/api/settings')).body).toMatchObject({ timeZone: 'UTC', timeZoneSet: false });
    expect((await call('PUT', '/api/settings', { timeZone: 'Europe/Berlin', everyMinutes: 30 })).body).toMatchObject({ timeZone: 'Europe/Berlin', timeZoneSet: true, everyMinutes: 30, mode: 'local' });
    expect((await call('PUT', '/api/settings', { everyMinutes: 1 })).status).toBe(400);
    expect((await call('PUT', '/api/guide', { answers: { mail: ['gmail'] }, finished: true })).body).toEqual({ answers: { mail: ['gmail'] }, finished: true });
    expect((await call('GET', '/api/readers')).body.readers.find((r: { id: string }) => r.id === 'recordings').targets.length).toBeGreaterThan(3);
    const col = (await call('POST', '/api/readers/csv/columns', { name: 'a.csv', data: Buffer.from('date,from,message\n2026-01-01,Kim,Hi\n').toString('base64') })).body;
    expect(col).toMatchObject({ columns: ['date', 'from', 'message'], sample: [['2026-01-01', 'Kim', 'Hi']] });
    expect((await call('POST', '/api/settings/test-notice')).status).toBe(204);
    expect(readFileSync(path.join(folder, 'notices.jsonl'), 'utf8')).toContain('this is a test');
    expect((await call('GET', '/api/nothing')).status).toBe(404);
    expect((await call('DELETE', '/api/settings')).status).toBe(405);
  });

  it('removes a connection and keeps what it copied; the search can be made new', async () => {
    expect((await call('DELETE', `/api/connections/${connection}`)).status).toBe(204);
    expect((await call('GET', `/api/connections/${connection}`)).status).toBe(404);
    await until(async () => !(await search('')).waiting);
    const before = (await call('GET', '/api/items/counts')).body.total;
    const kept = (readdirSync(path.join(folder, 'archive'), { recursive: true }) as string[]).filter((x) => path.basename(x) === 'item.json');
    expect(before, 'every item in the archive can be found').toBe(kept.length);
    expect((await job((await call<Job>('POST', '/api/index/rebuild')).body.id)).state).toBe('done');
    let last: { total?: number; waiting?: unknown } = {};
    await until(async () => {
      const { total, waiting } = await search('');
      last = { total, waiting };
      return total === before && !waiting;
    }, 20).catch((err: Error) => {
      throw new Error(`${before} items before, now ${JSON.stringify(last)}. ${err.message}`);
    });
    expect(before).toBeGreaterThan(15);
  });

  it('is the same after a new start, and wrote no message and no key into its log', async () => {
    const total = (await search('')).total;
    await local.idle();
    await local.close();
    local = await open();
    expect((await call('GET', '/api/connections')).status).toBe(401);
    token = (await call('POST', '/api/local/signin', { password: 'a made-up password' })).body.token;
    expect((await search('')).total).toBe(total);
    const log = lines.join('\n');
    expect(log.length).toBeGreaterThan(1000);
    for (const secret of [made.service.key, 'a made-up password', 'lighthouse', 'violin', 'heron', 'Kim', '5555550']) expect(log.includes(secret), secret).toBe(false);
    expect(existsSync(path.join(folder, 'work'))).toBe(true);
  });
});

