/** The line that the archive's web page shows for a new browser: "AS1." and letters. It holds the address, the name of this browser and its key. */

export interface Line {
  /** Where the archive is, without a stroke at the end. */
  readonly address: string;
  readonly device: string;
  readonly key: string;
}

/** Something the person can put right. The words are shown as they are. */
export class Sorry extends Error {}

const CUT = 'The line is cut off. Copy the whole line once more.';

function decode(letters: string): unknown {
  const bytes = Uint8Array.from(atob(letters.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export const isHere = (host: string): boolean => host === '127.0.0.1' || host === 'localhost';

export function readLine(pasted: string): Line {
  const line = pasted.replace(/\s+/g, '');
  if (!line) throw new Sorry('Paste the line from the web page of your archive first.');
  if (!line.startsWith('AS1.')) throw new Sorry('This is not a line of Archive Suite. It starts with "AS1." On the web page of your archive press Add a browser, and copy the whole line.');
  let o: { a?: unknown; d?: unknown; k?: unknown; t?: unknown };
  try {
    o = Object(decode(line.slice(4))) as typeof o;
  } catch {
    throw new Sorry(CUT);
  }
  if (o.t === 'android') throw new Sorry('This line is for an Android phone. On the web page of your archive press Add a browser.');
  if (o.t === 'iphone') throw new Sorry('This line is for the computer helper. On the web page of your archive press Add a browser.');
  if (o.t !== 'browser' || typeof o.a !== 'string' || typeof o.d !== 'string' || typeof o.k !== 'string' || !/^[a-z0-9]{12}$/.test(o.d) || !/^[A-Za-z0-9_-]{16,200}$/.test(o.k)) throw new Sorry(CUT);
  let url: URL;
  try {
    url = new URL(o.a);
  } catch {
    throw new Sorry('The line holds no address of an archive. Make a new one on the web page.');
  }
  // A key must never travel in the open. Only an archive that is tried out on this same computer may do without TLS.
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isHere(url.hostname))) throw new Sorry('The address in this line is not a safe one (https). Make a new line on the web page.');
  if (url.username || url.password || url.search || url.hash) throw new Sorry('The address in this line has a form the button doesn\'t take. Make a new line on the web page.');
  return { address: `${url.origin}${url.pathname.replace(/\/+$/, '')}`, device: o.d, key: o.k };
}

/** The right to talk to this one address, as the browser wants it written. Its patterns know no port. */
export function originOf(address: string): string {
  const u = new URL(address);
  return `${u.protocol}//${u.hostname}/*`;
}
