/** Sends what waits, the oldest first. A page is deleted here only after the archive has said that it holds it. Everything else is up to the person. */
import { type Archive, type DeviceItem, NoConnection, NotConnected, Refused, Unwell } from './archive.js';
import { sha256 } from './sign.js';
import type { PageFacts, Store, Waiting } from './store.js';

export type Outcome =
  /** `clock`: seconds the clock of this computer was ahead, if it was wrong. */
  | { readonly state: 'kept'; readonly clock?: number }
  /** `stop`: nothing else can be sent now either. */
  | { readonly state: 'waits'; readonly why: string; readonly soon?: boolean; readonly stop?: boolean; readonly key?: boolean }
  /** The archive will never take it as it is. It stays here, marked, and isn't sent again by itself. */
  | { readonly state: 'refused'; readonly why: string };

type Kept = Pick<Store, 'waiting' | 'facts' | 'file' | 'note' | 'remove'>;
type Door = Pick<Archive, 'settings' | 'item' | 'askForFiles' | 'upload' | 'clockAhead'>;

/** The number of a page in the archive: its address. The archive takes 300 letters; a longer one is told apart by its SHA-256. */
export async function pageId(url: string): Promise<string> {
  return url.length <= 300 ? url : `${url.slice(0, 230)}#${await sha256(url)}`;
}

/** `clock`: seconds this computer's clock was ahead. The time stays as it was taken, and the archive learns how wrong it is. */
export async function itemOf(f: PageFacts, clock = 0): Promise<DeviceItem> {
  return {
    id: await pageId(f.url),
    // Each click is a state of the page of its own.
    version: f.takenAt,
    kind: 'file',
    account: new URL(f.url).hostname,
    sentAt: f.takenAt,
    title: f.title,
    ...(f.text ? { text: f.text } : {}),
    files: f.files,
    extra: { ...f.extra, ...(clock ? { clockWrongBySeconds: clock } : {}) },
  };
}

export const NO_LINE = 'The archive can\'t be reached now.';
export const PAUSED = 'This browser is paused on the web page of your archive.';
export const UNREADABLE = 'The browser could not read this page from the computer. It is tried again.';
export const KEY_TAKEN = 'The archive doesn\'t take the key of this browser any more. On the web page of your archive press Add a browser, and paste the new line into the settings of the button.';

/** Sends one page. Never throws for something the archive or the connection did. */
export async function sendOne(archive: Door, store: Kept, w: Waiting): Promise<Outcome> {
  let facts: PageFacts;
  try {
    facts = await store.facts(w.id);
  } catch {
    // One failed read proves nothing, so the page is never given up for that.
    return { state: 'waits', why: UNREADABLE };
  }
  try {
    const item = await itemOf(facts, w.clock);
    // The archive is asked first. Only what it doesn't have is uploaded.
    for (let round = 0; round < 3; round++) {
      const r = await archive.item(item);
      if (r.result === 'stored' || r.result === 'known') return { state: 'kept', ...(w.clock ? { clock: w.clock } : {}) };
      if (r.result === 'refused' || r.result === 'left-out') return { state: 'refused', why: r.message ?? 'The archive did not take this page.' };
      if (r.result === 'later') return { state: 'waits', why: 'The archive has the pictures and is putting them away.', soon: true };
      if (r.result === 'failed') return { state: 'waits', why: 'The archive could not take the page now.' };
      const missing = facts.files.map((f, n) => ({ f, n })).filter(({ f }, i, all) => r.missing?.includes(f.sha256) && all.findIndex((o) => o.f.sha256 === f.sha256) === i);
      if (!missing.length) break;
      const places = await archive.askForFiles(missing.map(({ f }) => ({ sha256: f.sha256, size: f.size, type: f.type })));
      for (const { f, n } of missing) {
        const to = places.find((p) => p.sha256 === f.sha256);
        if (to && !to.have) await archive.upload(to, await store.file(w.id, n));
      }
    }
    return { state: 'waits', why: 'A picture did not arrive whole.' };
  } catch (err) {
    if (err instanceof NoConnection) return { state: 'waits', why: NO_LINE, stop: true };
    if (err instanceof Unwell) return { state: 'waits', why: err.message, stop: true };
    if (err instanceof NotConnected) return { state: 'waits', why: KEY_TAKEN, stop: true, key: true };
    // Too large stays too large. Any other refusal may be a fault of the moment.
    if (err instanceof Refused) return { state: err.status === 413 ? 'refused' : 'waits', why: err.message };
    return { state: 'waits', why: 'Something went wrong while the page was sent.' };
  }
}

export interface Sent {
  readonly outcomes: ReadonlyMap<string, Outcome>;
  /** The archive was asked for something. If nothing waited, `key` and `paused` say nothing. */
  readonly asked: boolean;
  /** The key was taken back. */
  readonly key: boolean;
  readonly paused: boolean;
}

/** Seconds by which a page was taken later than now: its clock was ahead then and was set right since. A clock that was behind can't be seen any more. */
async function takenAhead(store: Kept, id: string): Promise<number> {
  const ahead = await store.facts(id).then((f) => Date.parse(f.takenAt) - Date.now(), () => 0);
  return ahead > 60_000 ? Math.round(ahead / 1000) : 0;
}

/** `told` hears of each page before it is deleted or marked here, so that no outcome is lost if the browser ends the work in between. */
export async function sendAll(archive: Door, store: Kept, told: (w: Waiting, o: Outcome) => void | Promise<void> = () => undefined): Promise<Sent> {
  const outcomes = new Map<string, Outcome>();
  let all: Outcome | undefined;
  const list = (await store.waiting()).filter((w) => !w.refused);
  let clock = 0;
  if (list.length) {
    try {
      if ((await archive.settings()).paused) all = { state: 'waits', why: PAUSED, stop: true };
      clock = archive.clockAhead;
    } catch (err) {
      all = err instanceof NotConnected ? { state: 'waits', why: KEY_TAKEN, stop: true, key: true } : { state: 'waits', why: err instanceof Unwell || err instanceof Refused ? err.message : NO_LINE, stop: true };
    }
  }
  for (const was of list) {
    // What was found out at the first try stays with the page, so that the archive gets the same item each time.
    const wrong = was.clock !== undefined ? 0 : clock || (all ? 0 : await takenAhead(store, was.id));
    const w = wrong ? { ...was, clock: wrong } : was;
    const o = all ?? (await sendOne(archive, store, w));
    outcomes.set(w.id, o);
    try {
      await told(w, o);
      if (o.state === 'kept') await store.remove(w.id);
      else await store.note(w.id, { why: o.why, tries: w.tries + 1, there: o.state === 'waits' && o.soon === true, refused: o.state === 'refused', ...(w.clock ? { clock: w.clock } : {}) });
    } catch {
      // The computer's disk may be full. The page is still there and is sent again; if the archive has it, it says so then.
    }
    if (o.state === 'waits' && o.stop) all = o;
  }
  return { outcomes, asked: list.length > 0, key: all?.state === 'waits' && all.key === true, paused: all?.state === 'waits' && all.why === PAUSED };
}

/** Minutes until the next try: soon at first, then twice an hour for as long as it takes. */
export const pauseAfter = (tries: number): number => Math.min(30, 2 ** Math.min(Math.max(tries - 1, 0), 5));
