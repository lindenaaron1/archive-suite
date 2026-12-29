/**
 * The archive for the tests: the repository's own local mode, started on a free port in a folder of its own. The helper
 * talks to it over HTTP exactly as it talks to an archive in AWS. What the archive kept is read from its folder.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeviceKey, DeviceView, Item } from '../../core/client/types.js';
import { startLocal, type Local } from '../../core/local/server.js';

export interface TryArchive {
  readonly local: Local;
  readonly address: string;
  readonly folder: string;
  /** A request of the signed-in owner, as the web page sends it. */
  owner<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }>;
  /** "Add a computer" on the web page: gives the line to paste. */
  addComputer(name?: string): Promise<{ line: string; id: string; connection: string }>;
  view(id: string): Promise<DeviceView>;
  /** Every item.json the archive holds, in the order they were kept. */
  kept(): Item[];
  /** The versions of one message, by its number at Apple, oldest first. */
  versions(guid: string): Item[];
  /** A file of an item, as the archive keeps it. */
  fileOf(item: Item, name: string): Buffer;
  /** The record of an item as the device sent it. */
  originalOf(item: Item): string;
  close(): Promise<void>;
}

const PASSWORD = 'a made-up password';

/**
 * A pause before a request of a test, so short that only the timers that are due run in it. A test may work for seconds
 * without one. The server has then closed a connection that was kept open, and this program has not yet run the timer
 * that drops it on its side: the request would go out on the closed connection and fail.
 */
export const breathe = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

export async function tryArchive(): Promise<TryArchive> {
  const folder = mkdtempSync(path.join(tmpdir(), 'archive-helper-archive-'));
  const local = await startLocal({ folder, port: 0, tick: 1, password: PASSWORD, log: () => undefined });
  const signedIn = (await (await fetch(`${local.address}/api/local/signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) })).json()) as { token: string };
  const owner: TryArchive['owner'] = async (method, p, body) => {
    // A test may work so long between two requests that the server closes a connection that was kept. The request
    // then fails before the server has seen it, and is sent once more.
    const ask = () => fetch(local.address + p, { method, headers: { connection: 'close', ...(body === undefined ? {} : { 'content-type': 'application/json' }), authorization: `Bearer ${signedIn.token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    await breathe();
    const r = await ask().catch((err: unknown) => {
      if (((err as Error).cause as { code?: string } | undefined)?.code !== 'ECONNRESET') throw err;
      return ask();
    });
    const text = await r.text();
    return { status: r.status, body: (text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text) as never };
  };
  const folders = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(dir, e.name));
        else if (e.name === 'item.json') out.push(dir);
      }
    };
    walk(path.join(folder, 'archive', 'items'));
    return out;
  };
  const read = (dir: string): Item => JSON.parse(readFileSync(path.join(dir, 'item.json'), 'utf8')) as Item;
  const kept = (): Item[] => folders().map(read).sort((a, b) => a.capturedAt.localeCompare(b.capturedAt) || a.versionNumber - b.versionNumber);
  return {
    local,
    address: local.address,
    folder,
    owner,
    async addComputer(name = 'My computer') {
      const r = await owner<DeviceKey>('POST', '/api/devices', { type: 'iphone', name, allowed: true });
      if (r.status !== 200 && r.status !== 201) throw new Error(`The archive didn't add a computer (${r.status}).`);
      return { line: r.body.line, id: r.body.device.id, connection: r.body.device.connection };
    },
    view: async (id) => (await owner<DeviceView>('GET', `/api/devices/${id}`)).body,
    kept,
    versions: (guid) => kept().filter((i) => i.sourceId === guid).sort((a, b) => a.versionNumber - b.versionNumber),
    fileOf(item, name) {
      const dir = folders().find((d) => read(d).id === item.id)!;
      const f = item.files.find((x) => x.name === name && x.role === 'attachment');
      if (!f) throw new Error(`The item has no file "${name}".`);
      return readFileSync(path.join(dir, ...f.path.split('/')));
    },
    originalOf(item) {
      const dir = folders().find((d) => read(d).id === item.id)!;
      return readFileSync(path.join(dir, ...item.files.find((x) => x.role === 'original')!.path.split('/')), 'utf8');
    },
    async close() {
      await local.idle().catch(() => undefined);
      await local.close();
      rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
