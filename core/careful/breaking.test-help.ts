/** Files whose connection breaks off in the middle, for tests. */
import type { Deps } from '../store/types.js';

export interface Breaking {
  /** Whether the file at this path breaks off now. */
  when: (path: string) => boolean;
  /** So often one did. */
  times: number;
}

/** The made-up service sends the beginning of these files, and then the connection is gone. */
export function breaking(b: { readonly deps: Deps }, when: (path: string) => boolean): Breaking {
  const state: Breaking = { when, times: 0 };
  const deps = b.deps as { fetch: NonNullable<Deps['fetch']> };
  const own = deps.fetch;
  deps.fetch = async (address, init) => {
    const r = await own(address, init);
    if (r.status !== 200 || !state.when(decodeURIComponent(new URL(address).pathname))) return r;
    state.times += 1;
    const pieces = new ReadableStream({
      start: (c) => c.enqueue(Buffer.from('begin')),
      pull: (c) => c.error(new Error('socket')),
    });
    return new Response(pieces, { status: 200, headers: r.headers });
  };
  return state;
}
