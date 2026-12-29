/** A small SFTP server on this computer, for tests. Files are read from a map: "/out/2026/a.csv" -> bytes. */
import type { AddressInfo } from 'node:net';
import ssh2 from 'ssh2';

export interface FakeSftp {
  readonly port: number;
  readonly files: Map<string, { data: Buffer; modified: Date }>;
  /** Files that this user sees, but may not read. */
  readonly refused: Set<string>;
  close(): Promise<void>;
}

/** ssh2 makes a key that nobody can read about once in 200 times; such a one is thrown away. */
export function newKeyPair(): { private: string; public: string } {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error)) return pair;
  }
}
export const newHostKey = (): string => newKeyPair().private;

export async function startFakeSftp(login: { user: string; password?: string; publicKey?: string }, hostKey = newHostKey(), port = 0): Promise<FakeSftp> {
  const files: FakeSftp['files'] = new Map();
  const refused: FakeSftp['refused'] = new Set();
  const { STATUS_CODE } = ssh2.utils.sftp;
  const clients = new Set<ssh2.Connection>();
  const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    clients.add(client);
    client.on('error', () => undefined);
    client.on('close', () => clients.delete(client));
    client.on('authentication', (a) => {
      if (a.username !== login.user) return a.reject();
      if (a.method === 'password' && login.password !== undefined && a.password === login.password) return a.accept();
      if (a.method === 'publickey' && login.publicKey) {
        const key = ssh2.utils.parseKey(login.publicKey);
        if (!(key instanceof Error) && a.key.data.equals(key.getPublicSSH()) && (!a.signature || key.verify(a.blob!, a.signature, a.hashAlgo) === true)) return a.accept();
      }
      return a.reject(['password', 'publickey']);
    });
    client.on('session', (accept) => {
      const session = accept();
      session.on('sftp', (acceptSftp) => {
        const s = acceptSftp();
        // The programs sftp and scp wait until the server has ended it too.
        session.on('end', () => s.end());
        const open = new Map<number, { path: string; listed?: boolean }>();
        let n = 0;
        const handle = (path: string) => {
          const h = Buffer.alloc(4);
          h.writeUInt32BE(++n);
          open.set(n, { path });
          return h;
        };
        const attrs = (path: string) => {
          const f = files.get(path);
          return f ? { mode: 0o100644, uid: 0, gid: 0, size: f.data.length, atime: f.modified.getTime() / 1000, mtime: f.modified.getTime() / 1000 } : { mode: 0o040755, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 };
        };
        const clean = (p: string) => (p === '.' ? '' : p.replace(/^\.(?=\/)/, '').replace(/\/$/, ''));
        s.on('OPENDIR', (id, p) => ([...files.keys()].some((k) => k.startsWith(`${clean(p)}/`)) ? s.handle(id, handle(clean(p))) : s.status(id, STATUS_CODE.NO_SUCH_FILE)));
        s.on('READDIR', (id, h) => {
          const o = open.get(h.readUInt32BE())!;
          if (o.listed) return s.status(id, STATUS_CODE.EOF);
          o.listed = true;
          const names = new Set([...files.keys()].filter((k) => k.startsWith(`${o.path}/`)).map((k) => k.slice(o.path.length + 1).split('/')[0]));
          return s.name(id, [...names].map((filename) => ({ filename, longname: filename, attrs: attrs(`${o.path}/${filename}`) })));
        });
        s.on('OPEN', (id, p) => refused.has(clean(p)) ? s.status(id, STATUS_CODE.PERMISSION_DENIED) : (files.has(clean(p)) ? s.handle(id, handle(clean(p))) : s.status(id, STATUS_CODE.NO_SUCH_FILE)));
        s.on('READ', (id, h, offset, length) => {
          const f = files.get(open.get(h.readUInt32BE())!.path)!;
          return offset >= f.data.length ? s.status(id, STATUS_CODE.EOF) : s.data(id, f.data.subarray(offset, offset + length));
        });
        // Programs that sign in, unlike the archive itself, first ask where they are.
        s.on('REALPATH', (id, p) => s.name(id, [{ filename: clean(p) || '/', longname: clean(p) || '/', attrs: attrs(clean(p)) }]));
        const stat = (id: number, p: string) => s.attrs(id, attrs(clean(p)));
        s.on('STAT', stat);
        s.on('LSTAT', stat);
        s.on('FSTAT', (id, h) => s.attrs(id, attrs(open.get(h.readUInt32BE())!.path)));
        s.on('CLOSE', (id) => s.status(id, STATUS_CODE.OK));
      });
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    files,
    refused,
    close: () =>
      new Promise((r) => {
        for (const c of clients) c.end();
        server.close(() => r());
      }),
  };
}
