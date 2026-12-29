/** Puts made-up deliveries through the doors of a row, the way they come in for real, and gives the archive to look at. */
import archiver from 'archiver';
import * as openpgp from 'openpgp';
import { changeConnection } from '../../core/connections.js';
import { startFakeSftp } from '../../core/fake-sftp.js';
import { receiveMail } from '../../core/mail-door.js';
import { collect } from '../../core/store/memory.js';
import { allServices } from '../../core/services.js';
import { Bench } from '../../core/testkit.js';
import { signBody, SIGNATURE_HEADER, TIME_HEADER } from '../../core/webhook.js';
import type { World } from '../../core/fake.js';
import type { Item } from '../../core/item.js';
import type { Mapping } from '../../core/readers/_reader.js';

const services = allServices({ demo: true });
type Data = Uint8Array | string;
export type Feed = Bench<World> & { readonly id: string };

/** One connection for the row `service`, with these fields filled in. */
export async function feed(service: string, fields: Readonly<Record<string, string>> = {}): Promise<Feed> {
  const entry = services.get(service);
  if (!entry?.connector) throw new Error(`There is no feed "${service}".`);
  const b = new Bench({ connector: entry.connector, fields }, { answer: () => undefined } as World, entry.about);
  const c = await b.connect();
  return Object.assign(b, { id: c.id });
}

/** The person says which column is what. */
export async function columnsAre(f: Feed, mapping: Mapping): Promise<void> {
  await changeConnection(f.deps, f.entry, await f.connection(f.id), { mapping });
}

/** Files that the service, or a program of the firm, wrote into the connection's folder in S3. `hours`: how old they are. */
export async function intoFolder(f: Feed, files: Readonly<Record<string, Data>>, hours = 1): Promise<void> {
  for (const [name, data] of Object.entries(files)) {
    const key = `intake/${f.id}/${name}`;
    await f.intake.put(key, Buffer.from(data as never), { type: 'application/octet-stream' });
    f.intake.all.get(key)!.modified = new Date(f.deps.now().getTime() - hours * 3_600_000).toISOString();
  }
}

/** An e-mail that arrives at the connection's own address. */
export async function byMail(f: Feed, mail: string): Promise<void> {
  const { mailbox } = await f.connection(f.id);
  await receiveMail(f.deps, f.services, Buffer.from(mail.replace(/\r?\n/g, '\r\n')), [`${mailbox}@archive.example.com`]);
}

/** A request to the connection's signed webhook, and the run after it that reads the request. Gives the status of the door's answer. */
export async function byHook(f: Feed, body: Data, headers: Readonly<Record<string, string>> = {}): Promise<number> {
  const data = Buffer.from(body as never);
  const time = Math.floor(f.deps.now().getTime() / 1000);
  const key = f.secrets.all.get(`connection/${f.id}`)!.webhookKey;
  const { status, run } = await f.hookAndWork(f.id, { method: 'POST', path: '', query: {}, headers: { 'content-type': 'application/json', [TIME_HEADER]: String(time), [SIGNATURE_HEADER]: signBody(key, time, data), ...headers }, body: data });
  if (status < 300 && run.state !== 'done') throw new Error(`The request was taken, but not read: ${(await f.connection(f.id)).lastError?.message ?? run.state}`);
  return status;
}

/** A connection that fetches these files from a made-up SFTP server. Close the server at the end. */
export async function fromServer(service: string, files: Readonly<Record<string, Data>>, more: Readonly<Record<string, string>> = {}, publicKey?: string): Promise<{ readonly feed: Feed; readonly put: (name: string, data: Data) => void; readonly refused: Set<string>; readonly close: () => Promise<void> }> {
  const server = await startFakeSftp({ user: 'sample', ...(publicKey ? { publicKey } : { password: 'made-up-password' }) });
  const put = (name: string, data: Data) => void server.files.set(`/out/${name}`, { data: Buffer.from(data as never), modified: new Date('2026-03-02T08:00:00Z') });
  for (const [name, data] of Object.entries(files)) put(name, data);
  const f = await feed(service, { door: 'sftp', host: '127.0.0.1', port: String(server.port), user: 'sample', password: publicKey ? '' : 'made-up-password', path: '/out', ...more });
  return { feed: f, put, refused: server.refused, close: () => server.close() };
}

/** A real .tar.gz. */
export async function makeTarGz(files: Readonly<Record<string, Data>>): Promise<Buffer> {
  const t = archiver('tar', { gzip: true });
  for (const [name, data] of Object.entries(files)) t.append(Buffer.from(data as never), { name, date: new Date('2026-03-01T14:02:00Z') });
  void t.finalize();
  return Buffer.from(await collect(t as unknown as AsyncIterable<Uint8Array>));
}

/** A PGP key pair made for one test, and files locked with it. */
export async function pgpPair(): Promise<{ readonly privateKey: string; readonly lock: (data: Data) => Promise<Buffer> }> {
  const pair = await openpgp.generateKey({ userIDs: [{ name: 'Pat Sample', email: 'pat@example.com' }], passphrase: 'made-up-pass', format: 'armored' });
  const encryptionKeys = await openpgp.readKey({ armoredKey: pair.publicKey });
  return { privateKey: pair.privateKey, lock: async (data) => Buffer.from((await openpgp.encrypt({ message: await openpgp.createMessage({ binary: Buffer.from(data as never) }), encryptionKeys, format: 'binary' })) as Uint8Array) };
}

export const byTime = (items: readonly Item[]): Item[] => [...items].sort((a, b) => (a.sentAt ?? '').localeCompare(b.sentAt ?? '') || a.sourceId.localeCompare(b.sourceId));
/** The items that aren't just a file kept as it came. */
export const single = (f: Feed): Item[] => byTime(f.items().filter((i) => i.kind !== 'file'));
