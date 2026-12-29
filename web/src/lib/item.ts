// What an item says about itself beside its text.
import type { ItemView } from '../../../core/client/types.js';

type Value = string | number | boolean;
export interface Remarks {
  /** Why nothing vouches for the sender. */
  readonly doubt?: string;
  /** Why it is kept whole; empty when no reason was written down. */
  readonly unread?: string;
  /** The other extra values, for the details. */
  readonly facts: ReadonlyArray<readonly [string, Value]>;
}
/** The remarks a person has to see at once, apart from the rest. */
export function remarksOf(extra: Readonly<Record<string, Value>> | null | undefined): Remarks {
  const e = extra ?? {};
  const unread = e.unread === true;
  const doubt = typeof e.senderDoubt === 'string' ? e.senderDoubt.trim() : '';
  const own = new Set(['senderDoubt', ...(unread ? ['unread', 'reason'] : []), ...(e.fileCameLater === true ? ['fileCameLater'] : [])]);
  return { ...(doubt ? { doubt } : {}), ...(unread ? { unread: typeof e.reason === 'string' ? e.reason.trim() : '' } : {}), facts: Object.entries(e).filter(([k]) => !own.has(k)) };
}

/** What each version is. A file that came later, a message that is there again, and a file uploaded once more are no edits. */
export function versionName(versions: ReadonlyArray<Pick<ItemView['versions'][number], 'kind' | 'completes'>>, i: number, byHand = false): string {
  const v = versions[i]!;
  if (v.kind === 'deletion') return 'Deleted at the service';
  if (v.completes) return 'Complete now: a missing file came later';
  if (i === 0) return 'First copy';
  if (versions[i - 1]!.kind === 'deletion' && v.kind !== 'edit') return 'There again';
  // The file is the same; what the person wrote about it is not.
  return byHand && v.kind === 'file' ? 'Uploaded again with other details' : 'Edited';
}
