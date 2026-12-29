/** Fetches files from a service's SFTP server. Reads only; the files there stay as they are. */
import { createHash } from 'node:crypto';
import ssh2 from 'ssh2';
import { Problem } from './contract.js';

export interface SftpLogin {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password?: string;
  readonly privateKey?: string;
  readonly passphrase?: string;
  /** SHA-256 of the server's own key from the first visit. A server that shows another one is refused. */
  readonly serverKey?: string;
  /** Told the key of a server that was refused. */
  readonly onOtherServer?: (serverKey: string) => void;
}

export interface RemoteFile {
  /** Path from the folder that was asked for: "2026/03/a.xml". */
  readonly name: string;
  readonly path: string;
  readonly size: number;
  readonly modified?: string;
}

export interface RemoteFolder {
  readonly serverKey: string;
  list(folder: string, deep?: number): Promise<RemoteFile[]>;
  stream(path: string, range?: { readonly from: number; readonly to: number }): AsyncIterable<Uint8Array>;
  close(): void;
}

const MOST_FILES = 20_000;

export async function openSftp(login: SftpLogin, timeoutMs = 20_000): Promise<RemoteFolder> {
  const client = new ssh2.Client();
  let serverKey = '';
  let otherServer = false;
  const sftp = await new Promise<ssh2.SFTPWrapper>((resolve, reject) => {
    client.on('ready', () => client.sftp((err, s) => (err ? reject(new Problem('permission', 'The server doesn\'t allow file transfer (SFTP) for this user.')) : resolve(s))));
    client.on('error', (err) => {
      if (otherServer) return reject(new Problem('key', `The server shows another key than on the first visit, so nothing was sent to it. Ask the service whether its key is now SHA256:${Buffer.from(serverKey, 'hex').toString('base64').replace(/=+$/, '')}. If so, type the password or the SSH key of this connection in once more and save.`));
      const level = (err as { level?: string }).level;
      if (level === 'client-authentication') return reject(new Problem('key', 'The SFTP server refused the user name, password or key.'));
      if (level === 'client-timeout') return reject(new Problem('network', 'The SFTP server took too long to answer.'));
      if (/private key|passphrase|parse/i.test(err.message)) return reject(new Problem('setup', 'The SSH key can\'t be read. Paste the whole private key and check its passphrase.'));
      return reject(new Problem('network', `The SFTP server can't be reached (${login.host}).`));
    });
    client.on('close', () => reject(new Problem('network', `The SFTP server ended the connection (${login.host}).`)));
    try {
      client.connect({
        host: login.host,
        port: login.port,
        username: login.user,
        password: login.password || undefined,
        privateKey: login.privateKey ? login.privateKey.replace(/\\n/g, '\n').trim() + '\n' : undefined,
        passphrase: login.passphrase || undefined,
        readyTimeout: timeoutMs,
        keepaliveInterval: 10_000,
        hostVerifier: (key: Buffer) => {
          serverKey = createHash('sha256').update(key).digest('hex');
          otherServer = !!login.serverKey && login.serverKey !== serverKey;
          if (otherServer) login.onOtherServer?.(serverKey);
          return !otherServer;
        },
      });
    } catch {
      reject(new Problem('setup', 'The SSH key can\'t be read. Paste the whole private key and check its passphrase.'));
    }
  }).catch((err: unknown) => {
    client.end();
    throw err;
  });
  // Answers that are still on their way when the connection ends must not bring the program down.
  client.on('error', () => undefined);
  sftp.on('error', () => undefined);

  const readdir = (p: string) =>
    new Promise<ssh2.FileEntryWithStats[]>((resolve, reject) => sftp.readdir(p, (err, l) => (err ? reject(new Problem('setup', `The folder "${p}" can't be opened on the SFTP server.`)) : resolve(l))));

  return {
    serverKey,
    async list(folder, deep = 3) {
      const out: RemoteFile[] = [];
      const root = folder === '' ? '.' : folder.replace(/\/+$/, '') || '/';
      const walk = async (dir: string, name: string, left: number): Promise<void> => {
        for (const e of await readdir(dir)) {
          if (e.filename === '.' || e.filename === '..' || e.filename.includes('/')) continue;
          const at = `${dir === '/' ? '' : dir}/${e.filename}`;
          if (e.attrs.isDirectory()) {
            if (left > 0) await walk(at, `${name}${e.filename}/`, left - 1);
          } else if (e.attrs.isFile()) out.push({ name: name + e.filename, path: at, size: e.attrs.size, modified: e.attrs.mtime ? new Date(e.attrs.mtime * 1000).toISOString() : undefined });
          if (out.length > MOST_FILES) throw new Problem('setup', `The folder on the SFTP server holds more than ${MOST_FILES} files. Choose a smaller folder.`);
        }
      };
      await walk(root, '', deep);
      return out.sort((a, b) => (a.name < b.name ? -1 : 1));
    },
    async *stream(path, range) {
      const s = sftp.createReadStream(path, range ? { start: range.from, end: Math.max(range.from, range.to - 1) } : {});
      s.on('error', () => undefined);
      try {
        yield* s as AsyncIterable<Uint8Array>;
      } catch (err) {
        const name = (path.split('/').pop() ?? path).slice(0, 80);
        if ((err as { code?: unknown }).code === ssh2.utils.sftp.STATUS_CODE.PERMISSION_DENIED) throw new Problem('permission', `"${name}" may not be read: the SFTP server refuses it to this user. Ask the service for the right to read it, or let it take the file away. It is tried again by itself.`);
        throw new Problem('network', `The SFTP server broke off while "${name}" was read. It is tried again by itself.`);
      }
    },
    close: () => client.end(),
  };
}
