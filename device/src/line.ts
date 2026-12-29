/** The line that the archive's web page shows for a new computer: "AS1." and letters. It holds the address, the name of this device and its key. */

export interface Connection {
  /** Where the archive is, without a stroke at the end. */
  readonly address: string;
  readonly device: string;
  readonly key: string;
}

/** Something the person can put right. The words are shown as they are. */
export class Sorry extends Error {}

export function readLine(pasted: string): Connection {
  const line = pasted.replace(/\s+/g, '');
  if (!line) throw new Sorry('Paste the line from the web page of your archive first.');
  if (!line.startsWith('AS1.')) throw new Sorry('This is not a line of Archive Suite. It starts with "AS1." On the web page of your archive open Devices, press Add a computer, and copy the whole line.');
  let o: { a?: unknown; d?: unknown; k?: unknown; t?: unknown };
  try {
    o = JSON.parse(Buffer.from(line.slice(4), 'base64url').toString('utf8')) as typeof o;
  } catch {
    throw new Sorry('The line is cut off. Copy the whole line once more.');
  }
  if (o.t === 'android') throw new Sorry('This line is for an Android phone. On the web page of your archive open Devices and press Add a computer.');
  if (o.t === 'browser') throw new Sorry('This line is for the browser button. On the web page of your archive open Devices and press Add a computer.');
  if (o.t !== 'iphone' || typeof o.a !== 'string' || typeof o.d !== 'string' || typeof o.k !== 'string' || !/^[a-z0-9]{12}$/.test(o.d) || !/^[A-Za-z0-9_-]{16,200}$/.test(o.k)) throw new Sorry('The line is cut off. Copy the whole line once more.');
  let url: URL;
  try {
    url = new URL(o.a);
  } catch {
    throw new Sorry('The line holds no address of an archive. Make a new one on the web page.');
  }
  const here = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  // A key must never travel in the open. Only an archive that is tried out on this same computer may do without TLS.
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && here)) throw new Sorry('The address in this line is not a safe one (https). Make a new line on the web page.');
  if (url.username || url.password || url.search || url.hash) throw new Sorry('The address in this line has a form the helper doesn\'t take. Make a new line on the web page.');
  return { address: `${url.origin}${url.pathname.replace(/\/+$/, '')}`, device: o.d, key: o.k };
}
