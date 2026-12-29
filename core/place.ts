/**
 * The room of the saved place of a connection. The place is one row of the table, which holds no more than 400 KB. The
 * walk of a connector and the list of things that are tried again share it, each with a part of its own, so that
 * together they always fit and a place can always be saved.
 */

/** The whole saved place, in bytes of its JSON. */
export const PLACE_BYTES = 380_000;
/** For the walk of a connector: its streams, pages and lists of what was seen. */
export const WALK_BYTES = 300_000;
/** For the list of things that are tried again (core/careful/care.ts). */
export const CARE_BYTES = 60_000;

export const bytesOf = (x: unknown): number => Buffer.byteLength(JSON.stringify(x ?? null));

/** Said when a walk asks for more room than there is. */
export const TOO_MUCH = 'This is too much for one connection. Add a second connection and put half of the people or folders there.';
