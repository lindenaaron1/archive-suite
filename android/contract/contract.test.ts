/**
 * The Android app and the archive have to mean the same. The app's own test writes down every request it makes
 * (ContractTest.kt); here the archive's real code answers them.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { App } from '../../core/api/app.js';
import { addDevice, viewDevice, getDevice, removeDevice, takeItems, type Device } from '../../core/devices.js';
import type { Item } from '../../core/item.js';
import { sameAddress } from '../../core/readers/_mapping.js';
import type { Searcher } from '../../core/search/search.js';
import { allServices } from '../../core/services.js';
import { MemoryFiles, MemorySecrets, MemoryTable } from '../../core/store/memory.js';
import type { Deps, Row } from '../../core/store/types.js';
import { contract, DEVICE, KEY, PAIRS, RESOURCES } from './make.js';

interface Sent { readonly method: string; readonly path: string; readonly headers: Record<string, string>; readonly body: string }
const sent = JSON.parse(readFileSync(path.join(RESOURCES, 'app-requests.json'), 'utf8')) as Sent[];

describe('the contract with the Android app', () => {
  it('the app is tested with what the archive says today', async () => {
    expect(readFileSync(path.join(RESOURCES, 'contract.json'), 'utf8')).toBe(await contract());
  });

  it('the archive takes the same numbers for the same as the app', () => {
    // Whichever of the two stands first.
    const wrong = PAIRS.flatMap(([a, b, same]) => [[a, b], [b, a]].filter(([x, y]) => sameAddress(x, y) !== same).map(([x, y]) => `"${x}" and "${y}" are ${same ? '' : 'not '}the same`));
    expect(wrong).toEqual([]);
  });

  it('the archive understands every request of the app', async () => {
    let now = 0;
    const logs: string[] = [];
    const archive = new MemoryFiles();
    const intake = new MemoryFiles();
    const table = new MemoryTable();
    const secrets = new MemorySecrets();
    const deps = {
      archive, intake, index: new MemoryFiles(), table, secrets,
      starter: { start: async () => undefined }, notifier: { tell: async () => undefined },
      now: () => new Date(now), log: (l: unknown) => void logs.push(JSON.stringify(l)), address: async () => 'https://archive.example.com', mode: 'local', intakePlace: 'intake',
    } as unknown as Deps;
    const services = allServices();
    now = Number(sent[0].headers['x-archive-time']) * 1000;
    // The device of the contract instead of one with a number by chance.
    const { device } = await addDevice(deps, services, { type: 'android', name: 'Made-up phone' });
    await table.remove('DEVICES', device.id);
    await table.put({ ...device, sk: DEVICE, id: DEVICE } as unknown as Row);
    await secrets.set(`device/${DEVICE}`, { key: KEY });
    const app = new App({ deps, services, readers: [], searcher: {} as Searcher });

    const results: string[] = [];
    for (const r of sent) {
      const body = Buffer.from(r.body, 'base64');
      if (r.path.startsWith('/upload/')) {
        // The place that the archive gave in the answer to /files; the made-up archive of the app's test names it by its SHA-256.
        const key = `device/${DEVICE}/${r.path.split('/').pop()}`;
        await intake.put(key, body, { type: r.headers['content-type'] });
        continue;
      }
      now = Number(r.headers['x-archive-time']) * 1000;
      const a = await app.open({ method: r.method, path: r.path, query: new URLSearchParams(), headers: r.headers, body });
      expect(a?.status, `${r.method} ${r.path}: ${String(a?.body)}`).toBe(200);
      const answer = JSON.parse(String(a!.body)) as { results?: Array<{ result: string }>; files?: Array<{ url?: string }> };
      results.push(...(answer.results ?? []).map((x) => x.result));
      if (r.path.endsWith('/files')) expect(answer.files!.every((f) => f.url)).toBe(true);
    }
    // The app asks first: the archive names the large file as missing before the app uploads it.
    expect(results.filter((x) => x !== 'stored')).toEqual(['files-missing']);
    expect(results.filter((x) => x === 'stored')).toHaveLength(5);

    const items = [...archive.all.entries()].filter(([k]) => k.endsWith('/item.json')).map(([, f]) => JSON.parse(Buffer.from(f.data).toString('utf8')) as Item);
    const messages = items.filter((i) => i.kind === 'message');
    const by = (words: string) => messages.find((i) => i.text === words)!;
    expect(messages).toHaveLength(5);
    expect(by('Older text, grüße 👋')).toMatchObject({ direction: 'in', sender: { address: '+15555550101' } });
    expect(by('A small picture')).toMatchObject({ title: 'Subject', account: '+15555550199', sender: { address: '+15555550102' } });
    expect(by('A small picture').files.map((f) => f.name)).toContain('small.jpg');
    expect(by('To both of you')).toMatchObject({ direction: 'out', recipients: [{ address: '+15555550101' }, { address: '+15555550102' }] });
    expect(by('To both of you').files.find((f) => f.name === 'large.jpg')?.size).toBe(250_000);
    // A group with somebody else in it is kept, though one of them is left out.
    expect(by('A left-out person in a group')).toBeDefined();
    expect(by('New, and sent')).toMatchObject({ direction: 'out' });
    // The archive notes that the number was left out, and later that it no longer is, without its messages.
    expect(items.filter((i) => i.kind === 'file').map((i) => i.title).sort()).toEqual(['Messages with +15555550103 are archived again from now on', 'Messages with +15555550103 are left out from now on']);
    const everything = [...archive.all.values()].map((f) => Buffer.from(f.data).toString('latin1')).join('\n') + logs.join('\n');
    expect(everything).not.toContain('This must not leave the phone');

    const view = await viewDevice(deps, (await getDevice(deps, DEVICE)) as Device);
    expect(view).toMatchObject({ state: 'on', leftOut: [], report: { version: '1.0.0', waiting: 0 } });
    expect(view.report?.os).toMatch(/^Android 16/);
  });

  it('a phone that is connected again as a new one sends nothing twice if its number is typed in, though its store counts anew', async () => {
    const sms = sent.filter((r) => r.path.endsWith('/items')).flatMap((r) => (JSON.parse(Buffer.from(r.body, 'base64').toString('utf8')) as { items: Array<{ id: string; original: string }> }).items).find((i) => i.id.startsWith('sms-'))!;
    const from = (row: number, account: string) => ({ ...sms, account, original: JSON.stringify({ sms: { ...(JSON.parse(sms.original) as { sms: object }).sms, _id: row } }) });
    const archive = new MemoryFiles();
    const deps = {
      archive, intake: new MemoryFiles(), index: new MemoryFiles(), table: new MemoryTable(), secrets: new MemorySecrets(),
      starter: { start: async () => undefined }, notifier: { tell: async () => undefined },
      now: () => new Date(Number(sent[0].headers['x-archive-time']) * 1000), log: () => undefined, address: async () => 'https://archive.example.com', mode: 'local', intakePlace: 'intake',
    } as unknown as Deps;
    const services = allServices();
    const send = async (row: number, account: string) => {
      const { device } = await addDevice(deps, services, { type: 'android', name: 'Made-up phone' });
      const [r] = await takeItems(deps, services, device, [from(row, account)]);
      await removeDevice(deps, device);
      return r.result;
    };
    expect([await send(7, '+15555550199'), await send(8, '+15555550199'), await send(9, '(555) 555-0199')]).toEqual(['stored', 'known', 'known']);
    expect([...archive.all.keys()].filter((k) => k.endsWith('/item.json'))).toHaveLength(1);
  });

  it('a request that was changed on the way is refused', async () => {
    const r = sent.find((x) => x.path.endsWith('/items'))!;
    const table = new MemoryTable();
    const secrets = new MemorySecrets();
    const deps = { table, secrets, now: () => new Date(Number(r.headers['x-archive-time']) * 1000), log: () => undefined } as unknown as Deps;
    await table.put({ pk: 'DEVICES', sk: DEVICE, id: DEVICE, type: 'android', name: 'x', connection: 'x', createdAt: 'x' });
    await secrets.set(`device/${DEVICE}`, { key: KEY });
    const app = new App({ deps, services: allServices(), readers: [], searcher: {} as Searcher });
    const body = Buffer.concat([Buffer.from(r.body, 'base64'), Buffer.from(' ')]);
    expect((await app.open({ method: 'POST', path: r.path, query: new URLSearchParams(), headers: r.headers, body }))?.status).toBe(401);
  });
});
