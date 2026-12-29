/** Addresses a person types in. The key of a connection only ever goes to the service itself. */
import { Problem } from '../contract.js';

export interface OwnAddress {
  /** ".example.com": the end of every address of the service. */
  readonly end: string | readonly string[];
  /** Made up, for the message. */
  readonly example: string;
}

/** The host name out of "https://garden.example.com/start" or "garden.example.com". Throws in plain words. */
export function ownHost(value: string, o: OwnAddress): string {
  const wrong = new Problem('setup', `This is not an address of the service. It looks like ${o.example}`);
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim()) ? value.trim() : `https://${value.trim()}`);
  } catch {
    throw wrong;
  }
  const ends = typeof o.end === 'string' ? [o.end] : o.end;
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !ends.some((e) => u.hostname.endsWith(e) && u.hostname.length > e.length)) throw wrong;
  return u.hostname;
}

/** For `check` of a field. */
export const checkHost =
  (o: OwnAddress) =>
  (value: string): string | undefined => {
    try {
      ownHost(value, o);
      return undefined;
    } catch (err) {
      return (err as Error).message;
    }
  };
