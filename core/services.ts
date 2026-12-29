/** All services: connectors, feeds, files a person exports, and those that aren't possible. */
import { connectors, readers, rows } from '../connectors/generated.js';
import { makeServices, type Entry, type Services } from './connections.js';
import { feedConnector } from './feeds.js';
import type { Reader } from './readers/_reader.js';

export function allServices(options: { readonly demo?: boolean } = {}): Services {
  return makeServices(
    [
      ...connectors.map(({ connector, about }): Entry => ({ about, connector })),
      ...rows.map((about): Entry => ({ about, connector: feedConnector(about) })),
    ],
    options,
  );
}

export const allReaders: readonly Reader[] = readers;
export const readerById = (id: string): Reader | undefined => readers.find((r) => r.id === id);
