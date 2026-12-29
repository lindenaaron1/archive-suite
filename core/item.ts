/** How an item lies in the archive. */
import type { Captured, Kind, Person } from './contract.js';
import { sha256 } from './ids.js';

export interface ItemFile {
  /** Path inside the item's folder. */
  readonly path: string;
  readonly name: string;
  readonly role: 'original' | 'attachment';
  readonly type: string;
  /** What the sender wrote as the type, if it was no media type and the type was taken from the name. */
  readonly typeAsSent?: string;
  readonly size: number;
  readonly sha256: string;
}

/** How it came in. */
export type Way = 'connection' | 'webhook' | 'mail' | 'folder' | 'sftp' | 'upload' | 'phone' | 'computer' | 'browser-button';

/** item.json */
export interface Item {
  readonly format: 1;
  readonly id: string;
  readonly connector: string;
  readonly service: string;
  readonly connection: { readonly id: string; readonly name: string };
  readonly way: Way;
  /** True: a person put it in. It is never an automatic copy. */
  readonly byHand: boolean;
  readonly account: string;
  readonly sourceId: string;
  readonly version: string;
  /** In the order of arrival. */
  readonly versionNumber: number;
  /** The service's own time of this version, if it gave one. Versions are shown in this order. */
  readonly versionAt?: string;
  /** The version before this one, as far as it was there when this one was stored. */
  readonly previousVersion?: string;
  /** This copy is the same as that one, with a file that couldn't be had then. It is no edit. */
  readonly completes?: string;
  readonly kind: Kind;
  readonly sender?: Person;
  readonly recipients?: readonly Person[];
  readonly sentAt: string;
  /** False: the service gave no time, so `sentAt` is the time of the copy. */
  readonly sentAtKnown: boolean;
  /** Only the day is known: 2026-03-02. `sentAt` is then noon of it, for the order. */
  readonly onDay?: string;
  readonly capturedAt: string;
  readonly conversation?: Captured['conversation'];
  readonly direction?: Captured['direction'];
  readonly title?: string;
  readonly text?: string;
  /** True: `text` was cut for item.json; the original has all of it. */
  readonly textCut?: boolean;
  readonly extra?: Captured['extra'];
  readonly files: readonly ItemFile[];
  /** Files the service no longer had. */
  readonly missing?: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
  /** Of a phone: the fingerprint of the message's row in the phone's own store (core/same-phone.ts). */
  readonly storeRow?: string;
  /** Of an iPhone: a mark of the phone whose backup the message came from. It names nobody; two phones never have the same one. */
  readonly phone?: string;
}

/** The number of one message at one service, whatever its version. */
export const sourceKey = (connector: string, account: string, sourceId: string): string => sha256(JSON.stringify([connector, account, sourceId]));

/** The item's own number: SHA-256 of connector, account, number at the service, and version. */
export const itemId = (connector: string, account: string, sourceId: string, version: string): string => sha256(JSON.stringify([connector, account, sourceId, version]));

/**
 * Where the words lie that the computer read in the pictures of an item, in the bucket of the search. Whoever deletes an
 * item for good takes this file away too, so the program and `npm run delete-item` take the name from here.
 */
export const pictureTextKey = (id: string): string => `text/${id}.json`;

export function itemFolder(connector: string, sentAt: string, id: string): string {
  const [y, m, d] = sentAt.slice(0, 10).split('-');
  return `items/${connector}/${y}/${m}/${d}/${id}/`;
}

/** Row of the catalogue: ITEM#<id> / META. Holds no words of a message. */
export interface ItemRow {
  readonly pk: string;
  readonly sk: 'META';
  readonly id: string;
  readonly folder: string;
  readonly connector: string;
  readonly connection: string;
  readonly kind: Kind;
  readonly sentAt: string;
  readonly capturedAt: string;
  readonly source: string;
  readonly versionNumber: number;
  readonly files: number;
  readonly size: number;
  /** SHA-256 of item.json. */
  readonly jsonSha256: string;
}
