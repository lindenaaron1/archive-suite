/** Sending, against the repository's own local mode over HTTP, as the archive in AWS answers it. */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DeviceKey, DeviceView, Item } from '../../core/client/types.js';
import { startLocal, type Local } from '../../core/local/server.js';
import { Archive, NoConnection, Refused } from '../src/archive.js';
import { readLine } from '../src/line.js';
import { KEY_TAKEN, NO_LINE, PAUSED, sendAll, UNREADABLE } from '../src/queue.js';
import { signingKey } from '../src/sign.js';
import { Memory } from './memory.js';

const PASSWORD = 'a made-up password';
let folder: string;
let local: Local;
let token: string;
let device: DeviceKey;

async function owner<T>(method: string, p: string, body?: unknown): Promise<T> {
  const r = await fetch(local.address + p, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

const archiveOf = async (d: DeviceKey, o: ConstructorParameters<typeof Archive>[1] = {}) => {
  const l = readLine(d.line);
  return new Archive({ address: l.address, device: l.device, key: await signingKey(l.key) }, o);
};

beforeAll(async () => {
  folder = mkdtempSync(path.join(tmpdir(), 'archive-button-'));
  local = await startLocal({ folder, port: 0, tick: 1, password: PASSWORD, log: () => undefined });
  token = ((await (await fetch(`${local.address}/api/local/signin`, { method: 'POST', body: JSON.stringify({ password: PASSWORD }) })).json()) as { token: string }).token;
});
beforeEach(async () => {
  device = await owner<DeviceKey>('POST', '/api/devices', { type: 'browser', name: 'My browser', allowed: true });
});
afterAll(async () => {
  await local.idle();
  await local.close();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** Reads what the archive holds from its folder. */
async function kept(url: string): Promise<Item[]> {
  const { readdirSync, readFileSync } = await import('node:fs');
  const all = readdirSync(path.join(folder, 'archive', 'items'), { recursive: true, withFileTypes: true }).filter((e) => e.name === 'item.json');
  return all.map((e) => JSON.parse(readFileSync(path.join(e.parentPath, e.name), 'utf8')) as Item).filter((i) => i.sourceId === url);
}

describe('sending what waits', () => {
  it('asks first, uploads what is missing, and forgets the page when the archive has it', async () => {
    const store = new Memory();
    const url = 'https://social.example.com/pat';
    const pictures = [randomBytes(50_000), randomBytes(20_000)];
    const id = store.page(url, '2026-02-07T10:00:00.000Z', pictures, 'My heron picture');
    const sent = await sendAll(await archiveOf(device), store);
    expect(sent.outcomes.get(id)).toEqual({ state: 'kept' });
    expect(store.list.size).toBe(0);
    const [item, ...more] = await kept(url);
    expect(more).toEqual([]);
    expect(item).toMatchObject({ connector: 'saved-pages', way: 'browser-button', byHand: true, account: 'social.example.com', kind: 'file', sentAt: '2026-02-07T10:00:00.000Z', extra: { address: url } });
    expect(item.files.filter((f) => f.role === 'attachment').map((f) => f.sha256)).toEqual(pictures.map((p) => createHash('sha256').update(p).digest('hex')));
  });

  it('is believed about long addresses, which are numbered by their sum', async () => {
    const store = new Memory();
    for (const length of [300, 301, 1999, 2000, 2001, 5000]) {
      const url = `https://social.example.com/${length}/`.padEnd(length, 'x');
      const id = store.page(url, '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
      const x = store.list.get(id)!;
      store.list.set(id, { ...x, facts: { ...x.facts, extra: { ...x.facts.extra, address: url.slice(0, 2000) } } });
      expect((await sendAll(await archiveOf(device), store)).outcomes.get(id), String(length)).toEqual({ state: 'kept' });
    }
  });

  it('makes no second copy when the answer got lost, and uploads nothing again', async () => {
    const store = new Memory();
    const url = 'https://social.example.com/lost-answer';
    const picture = [randomBytes(9000)];
    store.page(url, '2026-02-07T10:00:00.000Z', picture);
    const asked: string[] = [];
    const archive = await archiveOf(device, { fetch: ((u: string, i: RequestInit) => (asked.push(`${i.method} ${new URL(u).pathname}`), fetch(u, i))) as typeof fetch });
    await sendAll(archive, store);
    asked.length = 0;
    const again = store.page(url, '2026-02-07T10:00:00.000Z', picture);
    expect((await sendAll(archive, store)).outcomes.get(again)).toEqual({ state: 'kept' });
    expect(asked).toEqual(['GET /device/v1/settings', 'POST /device/v1/items']);
    expect(await kept(url)).toHaveLength(1);
  });

  it('keeps a second click as a later state of the page', async () => {
    const store = new Memory();
    const url = 'https://social.example.com/twice';
    store.page(url, '2026-02-07T10:00:00.000Z', [randomBytes(500)]);
    store.page(url, '2026-02-07T10:05:00.000Z', [randomBytes(500)]);
    await sendAll(await archiveOf(device), store);
    expect((await kept(url)).map((i) => i.sentAt).sort()).toEqual(['2026-02-07T10:00:00.000Z', '2026-02-07T10:05:00.000Z']);
  });

  it('waits while the archive puts large pictures away, and then learns that they are kept', async () => {
    const store = new Memory();
    const url = 'https://social.example.com/large';
    const id = store.page(url, '2026-02-07T10:00:00.000Z', [randomBytes(5_000_000), randomBytes(5_000_000)]);
    const archive = await archiveOf(device);
    expect((await sendAll(archive, store)).outcomes.get(id)).toMatchObject({ state: 'waits', soon: true });
    expect(store.list.get(id)!.w.there).toBe(true);
    await expect.poll(async () => (await sendAll(archive, store)).outcomes.get(id), { timeout: 25_000, interval: 300 }).toEqual({ state: 'kept' });
    expect(await kept(url)).toHaveLength(1);
  });

  it('sends a damaged upload once more', async () => {
    const store = new Memory();
    const url = 'https://social.example.com/damaged';
    const picture = randomBytes(3000);
    const id = store.page(url, '2026-02-07T10:00:00.000Z', [picture]);
    let puts = 0;
    const archive = await archiveOf(device, { fetch: ((u: string, i: RequestInit) => fetch(u, i.method === 'PUT' && ++puts === 1 ? { ...i, body: randomBytes(3000) } : i)) as typeof fetch });
    expect((await sendAll(archive, store)).outcomes.get(id)).toEqual({ state: 'kept' });
    expect(puts).toBe(2);
  });

  it('loses nothing without a connection, and asks only once for all of them', async () => {
    const store = new Memory();
    store.page('https://a.example.com/', '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
    store.page('https://b.example.com/', '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
    let asked = 0;
    const off = await archiveOf(device, { fetch: (async () => (asked++, Promise.reject(new TypeError('Failed to fetch')))) as typeof fetch });
    const sent = await sendAll(off, store);
    expect([...sent.outcomes.values()].map((o) => o.state === 'waits' && o.why)).toEqual([NO_LINE, NO_LINE]);
    expect(asked).toBe(1);
    expect([...store.list.values()].map((x) => x.w.tries)).toEqual([1, 1]);
    await sendAll(await archiveOf(device), store);
    expect(store.list.size).toBe(0);
  });

  it('goes on after a fault in the middle, and each page arrives once', async () => {
    const store = new Memory();
    const url = 'https://social.example.com/fault';
    const id = store.page(url, '2026-02-07T10:00:00.000Z', [randomBytes(700), randomBytes(700)]);
    for (let bad = 1; store.list.size; bad++) {
      let n = 0;
      const archive = await archiveOf(device, { fetch: ((u: string, i: RequestInit) => (++n === bad ? Promise.resolve(new Response('no', { status: 503 })) : fetch(u, i))) as typeof fetch });
      const o = (await sendAll(archive, store)).outcomes.get(id)!;
      if (o.state === 'waits') expect(o.why).toMatch(/fault at the moment \(503\)/);
      expect(bad).toBeLessThan(12);
    }
    expect(await kept(url)).toHaveLength(1);
  });

  it('says so when the key was taken back, keeps the pages, and sends them with a new line', async () => {
    const store = new Memory();
    const id = store.page('https://social.example.com/key', '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
    const old = await archiveOf(device);
    await owner('DELETE', `/api/devices/${device.device.id}`);
    const sent = await sendAll(old, store);
    expect(sent.key).toBe(true);
    expect(sent.outcomes.get(id)).toMatchObject({ state: 'waits', why: KEY_TAKEN });
    device = await owner<DeviceKey>('POST', '/api/devices', { type: 'browser', allowed: true });
    expect((await sendAll(await archiveOf(device), store)).outcomes.get(id)).toEqual({ state: 'kept' });
  });

  it('waits while the owner has paused it', async () => {
    const store = new Memory();
    const id = store.page('https://social.example.com/paused', '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
    const { connection } = await owner<DeviceView>('GET', `/api/devices/${device.device.id}`);
    await owner('POST', `/api/connections/${connection}/pause`);
    expect(await sendAll(await archiveOf(device), store)).toMatchObject({ paused: true });
    expect(store.list.get(id)!.w.why).toBe(PAUSED);
    await owner('POST', `/api/connections/${connection}/resume`);
    expect((await sendAll(await archiveOf(device), store)).outcomes.get(id)).toEqual({ state: 'kept' });
  });

  it('gets past a wrong clock of this computer, and leaves a note of it beside the page', async () => {
    const store = new Memory();
    // Hours off, and minutes off, which the archive lets pass.
    for (const [name, off] of [['hours', -5 * 3600], ['minutes', 4 * 60], ['seconds', 20]] as const) {
      const url = `https://social.example.com/clock-${name}`;
      const id = store.page(url, '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
      const o = (await sendAll(await archiveOf(device, { now: () => Date.now() + off * 1000 }), store)).outcomes.get(id);
      const said = Number((await kept(url))[0].extra?.clockWrongBySeconds ?? 0);
      if (name === 'seconds') expect([o, said]).toEqual([{ state: 'kept' }, 0]);
      else {
        expect(Math.abs(said - off)).toBeLessThan(10);
        expect(o).toEqual({ state: 'kept', clock: said });
      }
    }
  });

  it('leaves a note if the clock was ahead when the page was taken and was set right before it was sent', async () => {
    const store = new Memory();
    const url = 'https://social.example.com/clock-set-right';
    const id = store.page(url, new Date(Date.now() + 5 * 86_400_000).toISOString(), [randomBytes(10)]);
    const fine = store.page('https://social.example.com/clock-fine', new Date(Date.now() + 20_000).toISOString(), [randomBytes(10)]);
    // The first answer gets lost. The archive hears the same number again.
    const said: number[] = [];
    let lost = false;
    const archive = await archiveOf(device, {
      fetch: (async (u: string, i: RequestInit) => {
        const r = await fetch(u, i);
        const item = u.endsWith('/items') ? (JSON.parse(String(i.body)) as { items: Array<{ id: string; extra: { clockWrongBySeconds: number } }> }).items[0] : undefined;
        if (item?.id !== url) return r;
        said.push(item.extra.clockWrongBySeconds);
        if (lost || !((await r.clone().json()) as { results: Array<{ result: string }> }).results.some((x) => x.result === 'stored')) return r;
        lost = true;
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
    });
    expect((await sendAll(archive, store)).outcomes.get(id)).toMatchObject({ state: 'waits' });
    await new Promise((r) => setTimeout(r, 1100));
    const { outcomes } = await sendAll(archive, store);
    expect(outcomes.get(fine)).toEqual({ state: 'kept' });
    expect(outcomes.get(id)).toEqual({ state: 'kept', clock: said[0] });
    expect(Math.abs(said[0] - 5 * 86_400)).toBeLessThan(10);
    expect(new Set(said).size).toBe(1);
    const items = await kept(url);
    expect(items.map((i) => i.extra?.clockWrongBySeconds)).toEqual([said[0]]);
  });

  it('forgets no page because of an answer that is no yes', async () => {
    const store = new Memory();
    const url = 'https://social.example.com/no-yes';
    const id = store.page(url, '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
    const answer = (status: number, body: object) => archiveOf(device, { fetch: (async (u: string, i: RequestInit) => (u.endsWith('/items') ? new Response(JSON.stringify(body), { status }) : fetch(u, i))) as typeof fetch });
    const said = async (status: number, body: object) => (await sendAll(await answer(status, body), store)).outcomes.get(id);
    expect(await said(200, { results: [{ id: url, result: 'failed' }] })).toMatchObject({ state: 'waits' });
    for (const status of [400, 403, 404]) expect(await said(status, { error: 'No.' })).toEqual({ state: 'waits', why: 'The archive refused it: No.' });
    // Come back later: nothing else is tried now either.
    for (const status of [408, 429, 500]) expect(await said(status, {})).toMatchObject({ state: 'waits', stop: true });
    expect(store.list.get(id)!.w).toMatchObject({ tries: 7, refused: false });
  });

  it('keeps a page that the archive will never take, marked, and does not send it again', async () => {
    const store = new Memory();
    const id = store.page('https://social.example.com/never', '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
    const next = store.page('https://social.example.com/after-it', '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
    let asked = 0;
    const archive = await archiveOf(device, { fetch: (async (u: string, i: RequestInit) => (u.endsWith('/items') && String(i.body).includes('/never') ? (asked++, new Response(JSON.stringify({ results: [{ id: 'x', result: 'refused', message: 'Not this one.' }] }))) : fetch(u, i))) as typeof fetch });
    const sent = await sendAll(archive, store);
    expect([sent.outcomes.get(id), sent.outcomes.get(next)]).toEqual([{ state: 'refused', why: 'Not this one.' }, { state: 'kept' }]);
    expect(store.list.get(id)!.w).toMatchObject({ refused: true, why: 'Not this one.' });
    expect((await sendAll(archive, store)).outcomes.size).toBe(0);
    expect(asked).toBe(1);
  });

  it('gives no page up because it could not be read once', async () => {
    const store = new Memory();
    const id = store.page('https://social.example.com/unread', '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
    const { facts } = store;
    store.facts = () => Promise.reject(new Error('The operation failed for an operation-specific reason'));
    expect((await sendAll(await archiveOf(device), store)).outcomes.get(id)).toEqual({ state: 'waits', why: UNREADABLE });
    store.facts = facts;
    expect((await sendAll(await archiveOf(device), store)).outcomes.get(id)).toEqual({ state: 'kept' });
  });

  it('goes on with the next page when the computer can\'t write down a reason', async () => {
    const store = new Memory();
    const first = store.page('https://social.example.com/no-note', '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
    const next = store.page('https://social.example.com/behind-no-note', '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
    const { facts } = store;
    store.facts = (id) => (id === first ? Promise.reject(new Error('unread')) : facts(id));
    store.note = () => Promise.reject(new Error('The disk is full'));
    const { outcomes } = await sendAll(await archiveOf(device), store);
    expect([outcomes.get(first), outcomes.get(next)]).toEqual([{ state: 'waits', why: UNREADABLE }, { state: 'kept' }]);
    expect([...store.list.keys()]).toEqual([first]);
  });

  it('marks a page that is too large for a request, and goes on with the next one', async () => {
    const store = new Memory();
    const large = store.page('https://social.example.com/too-large', '2026-02-07T10:00:00.000Z', [randomBytes(10)], '\u0001'.repeat(1_000_000));
    const next = store.page('https://social.example.com/behind-it', '2026-02-07T10:00:00.000Z', [randomBytes(10)]);
    const { outcomes } = await sendAll(await archiveOf(device), store);
    expect(outcomes.get(large)).toMatchObject({ state: 'refused', why: expect.stringMatching(/more words than fit/) });
    expect(outcomes.get(next)).toEqual({ state: 'kept' });
  });

  it('sends pictures only to a safe address', async () => {
    let sent = 0;
    const to = async (archive: string, url: string) => new Archive({ address: archive, device: 'abcdefghij12', key: await signingKey('aMadeUpKeyForTheTests1234567890') }, { fetch: (async () => (sent++, new Response(''))) as typeof fetch }).upload({ sha256: '', have: false, url }, new ArrayBuffer(1));
    await expect(to('https://archive.example.com', 'http://bucket.example.com/x')).rejects.toThrow(Refused);
    await expect(to('https://archive.example.com', 'http://127.0.0.1/x')).rejects.toThrow(Refused);
    await expect(to('http://127.0.0.1:4630', 'http://bucket.example.com/x')).rejects.toThrow(Refused);
    expect(sent).toBe(0);
    await to('https://archive.example.com', 'https://bucket.example.com/x');
    await to('http://127.0.0.1:4630', 'http://127.0.0.1:4630/files/x');
    expect(sent).toBe(2);
  });

  it('follows nobody to another address, neither with a request nor with a picture', async () => {
    const asked: string[] = [];
    const elsewhere = createServer((req, res) => {
      asked.push(`${req.method} ${req.url}`);
      if (req.url === '/caught') res.end('{}');
      else res.writeHead(307, { location: '/caught' }).end();
    });
    await new Promise<void>((r) => elsewhere.listen(0, '127.0.0.1', r));
    try {
      const address = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
      const archive = new Archive({ address, device: 'abcdefghij12', key: await signingKey('aMadeUpKeyForTheTests1234567890') });
      await expect(archive.settings()).rejects.toThrow(NoConnection);
      await expect(archive.upload({ sha256: '', have: false, url: `${address}/files/x` }, new ArrayBuffer(1))).rejects.toThrow(NoConnection);
      expect(asked).toEqual(['GET /device/v1/settings', 'PUT /files/x']);
    } finally {
      elsewhere.closeAllConnections();
      await new Promise((r) => elsewhere.close(r));
    }
  });

  it('reports itself, so that the web page shows it as connected', async () => {
    await (await archiveOf(device)).report({ version: '1.0.0', os: 'Windows', waiting: 0, problems: [] });
    expect(await owner<DeviceView>('GET', `/api/devices/${device.device.id}`)).toMatchObject({ state: 'on', report: { version: '1.0.0', os: 'Windows', waiting: 0 } });
  });
});
