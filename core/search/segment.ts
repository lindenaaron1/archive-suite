/**
 * One file of the search index: a SQLite database with a row and the searchable words of each item. The index has several
 * such files, so that new items never make the whole index be written again. It can be made new from the archive at any time.
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readPerson, readQuery, type Query } from './query.js';

export interface Doc {
  readonly id: string;
  readonly connector: string;
  readonly service: string;
  readonly connection: string;
  readonly account: string;
  readonly kind: string;
  readonly direction?: string;
  /** When it was sent, or when it was copied if nobody says when it was sent. */
  readonly at: string;
  readonly atKnown: boolean;
  /** Only the day is known. `at` is then noon of it. */
  readonly onDay?: string;
  readonly capturedAt: string;
  readonly title: string;
  readonly people: string;
  readonly body: string;
  readonly conversation?: string;
  readonly source: string;
  readonly version: number;
  readonly byHand: boolean;
  /** Attachments, without the original. */
  readonly files: number;
  readonly unread: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
  /** True: some of the words were read out of a picture. */
  readonly readByComputer: boolean;
  /** True: the item says that its sender may not be the one it shows. */
  readonly doubt?: boolean;
}

/**
 * `fts` has the words by their stem, `whole` has them as they stand, for a search by the beginning of a word. Without the
 * places of the words `whole` made a file of made-up text a fifth larger, and 4 percent when it is packed.
 *
 * `computer` holds two marks in one number: 1 for words read out of a picture, 2 for a sender in doubt. So a file that
 * was made before there was the second one reads as it is.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS docs (
  n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, connector TEXT NOT NULL, service TEXT NOT NULL, connection TEXT NOT NULL, account TEXT NOT NULL,
  kind TEXT NOT NULL, direction TEXT, at TEXT NOT NULL, atknown INTEGER NOT NULL, onday TEXT, captured TEXT NOT NULL, title TEXT NOT NULL, people TEXT NOT NULL, body TEXT NOT NULL,
  conversation TEXT, source TEXT NOT NULL, version INTEGER NOT NULL, byhand INTEGER NOT NULL, files INTEGER NOT NULL, unread TEXT, computer INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS docs_at ON docs(at, id);
CREATE INDEX IF NOT EXISTS docs_group ON docs(connector, account);
CREATE INDEX IF NOT EXISTS docs_conversation ON docs(conversation) WHERE conversation IS NOT NULL;
CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(title, people, body, content='docs', content_rowid='n', tokenize='porter unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS whole USING fts5(title, people, body, content='docs', content_rowid='n', tokenize='unicode61 remove_diacritics 2', detail=column);
CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON docs BEGIN
  INSERT INTO fts(rowid, title, people, body) VALUES (new.n, new.title, new.people, new.body);
  INSERT INTO whole(rowid, title, people, body) VALUES (new.n, new.title, new.people, new.body);
END;
CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON docs BEGIN
  INSERT INTO fts(fts, rowid, title, people, body) VALUES ('delete', old.n, old.title, old.people, old.body);
  INSERT INTO whole(whole, rowid, title, people, body) VALUES ('delete', old.n, old.title, old.people, old.body);
END;
`;

export interface Filters {
  readonly q?: string;
  readonly connectors?: readonly string[];
  readonly connections?: readonly string[];
  readonly accounts?: readonly string[];
  readonly kinds?: readonly string[];
  readonly direction?: string;
  /** Part of a name, address or number of anybody who takes part. */
  readonly person?: string;
  readonly conversation?: string;
  /** Sent at this time or later. */
  readonly from?: string;
  /** Sent before this time. */
  readonly to?: string;
  /** The same as days, "2026-03-02", if days were chosen. An item with only a day is compared by it, whatever the time zone is now. */
  readonly fromDay?: string;
  readonly toDay?: string;
  readonly withFiles?: boolean;
  readonly byHand?: boolean;
  /** Only items with a file the search couldn't read. */
  readonly unread?: boolean;
}

export interface Hit {
  readonly id: string;
  readonly connector: string;
  readonly service: string;
  readonly connection: string;
  readonly account: string;
  readonly kind: string;
  readonly direction?: string;
  readonly sentAt: string;
  /** False: nobody says when it was sent, and `sentAt` is the time of the copy. */
  readonly sentAtKnown: boolean;
  /** Only the day is known: 2026-03-02. `sentAt` is then noon of it. */
  readonly onDay?: string;
  readonly capturedAt: string;
  /** With marks around the words that were found. */
  readonly title: string;
  readonly people: string;
  readonly snippet: string;
  readonly conversation?: string;
  readonly version: number;
  readonly byHand: boolean;
  readonly files: number;
  readonly unread: boolean;
  readonly readByComputer: boolean;
  /** The item says that its sender may not be the one it shows. */
  readonly doubt?: boolean;
}

export interface Place {
  readonly at: string;
  readonly id: string;
}

/** Around found words in `title` and `snippet`. The page turns them into highlights. */
export const MARK_OPEN = '\u0001';
export const MARK_CLOSE = '\u0002';

const literal = (w: string): string => w.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
const marked = (s: string, words: readonly string[], starts: readonly string[]): string => {
  const all = [...words.map(literal), ...starts.map((w) => `(?<![\\p{L}\\p{N}])${literal(w)}[\\p{L}\\p{N}]*`)];
  return all.length ? s.replace(new RegExp(all.join('|'), 'giu'), (w) => MARK_OPEN + w + MARK_CLOSE) : s;
};

/** Of thousands of people in one message a list needs only the first. */
const MOST_PEOPLE = 2000;
const firstPeople = (s: string): string => (s.length < MOST_PEOPLE ? s : s.slice(0, Math.max(s.lastIndexOf(' · ', MOST_PEOPLE), 200)));

interface Where {
  readonly sql: string;
  readonly bind: SQLInputValue[];
  /** The table that is asked with `bind[0]`, if one is. */
  readonly by?: 'fts' | 'whole';
  readonly words: readonly string[];
  readonly starts: readonly string[];
}
/** An item a search finds in this file, before its words and marks are worked out. */
export interface Chosen extends Place {
  readonly n: number;
  readonly rank: number;
}
export class Segment {
  private readonly db: DatabaseSync;
  constructor(readonly file: string, readonly readOnly = false) {
    this.db = new DatabaseSync(file, { readOnly });
    if (readOnly) return;
    const lacks = this.all("SELECT name FROM sqlite_master WHERE name IN ('docs', 'whole')").length === 1;
    this.db.exec(`PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA page_size = 8192; DROP TRIGGER IF EXISTS docs_ai; DROP TRIGGER IF EXISTS docs_ad; ${SCHEMA}`);
    // A file that was made before there were whole words in it.
    if (lacks) this.db.exec("INSERT INTO whole(whole) VALUES ('rebuild')");
  }

  all<T>(sql: string, ...bind: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...bind) as T[];
  }

  put(docs: readonly Doc[]): void {
    this.db.exec('BEGIN');
    try {
      const drop = this.db.prepare('DELETE FROM docs WHERE id = ?');
      const add = this.db.prepare(`INSERT INTO docs (id, connector, service, connection, account, kind, direction, at, atknown, onday, captured, title, people, body, conversation, source, version, byhand, files, unread, computer)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const d of docs) {
        drop.run(d.id);
        add.run(d.id, d.connector, d.service, d.connection, d.account, d.kind, d.direction ?? null, d.at, d.atKnown ? 1 : 0, d.onDay ?? null, d.capturedAt, d.title, d.people, d.body, d.conversation ?? null, d.source, d.version, d.byHand ? 1 : 0, d.files, d.unread.length ? JSON.stringify(d.unread) : null, (d.readByComputer ? 1 : 0) | (d.doubt ? 2 : 0));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  get count(): number {
    return this.all<{ n: number }>('SELECT count(*) AS n FROM docs')[0].n;
  }

  private where(f: Filters): Where {
    const sql: string[] = [];
    const bind: SQLInputValue[] = [];
    const words = readQuery(f.q ?? '');
    const person = readPerson(f.person ?? '');
    const question = (what: 'fts' | 'begins') => [words[what] && `(${words[what]})`, person[what] && `(people : (${person[what]}))`].filter(Boolean).join(' AND ');
    const [stems, whole] = [question('fts'), question('begins')];
    const by = stems ? 'fts' : whole ? 'whole' : undefined;
    if (by) sql.push(`${by} MATCH ?`), bind.push(stems || whole);
    if (stems && whole) sql.push('d.n IN (SELECT rowid FROM whole WHERE whole MATCH ?)'), bind.push(whole);
    const one = (column: string, v: SQLInputValue | undefined) => {
      if (v === undefined) return;
      sql.push(`d.${column} = ?`);
      bind.push(v);
    };
    const many = (column: string, v: readonly string[] | undefined) => {
      if (!v?.length) return;
      sql.push(`d.${column} IN (${v.map(() => '?').join(',')})`);
      bind.push(...v);
    };
    many('connector', f.connectors);
    many('connection', f.connections);
    many('account', f.accounts);
    many('kind', f.kinds);
    one('direction', f.direction);
    one('conversation', f.conversation);
    if (f.from) f.fromDay ? (sql.push('CASE WHEN d.onday IS NULL THEN d.at >= ? ELSE d.onday >= ? END'), bind.push(f.from, f.fromDay)) : (sql.push('d.at >= ?'), bind.push(f.from));
    if (f.to) f.toDay ? (sql.push('CASE WHEN d.onday IS NULL THEN d.at < ? ELSE d.onday <= ? END'), bind.push(f.to, f.toDay)) : (sql.push('d.at < ?'), bind.push(f.to));
    if (f.withFiles) sql.push('d.files > 0');
    if (f.byHand !== undefined) sql.push(`d.byhand = ${f.byHand ? 1 : 0}`);
    if (f.unread) sql.push('d.unread IS NOT NULL');
    // Last, because every text that is still in question has to be read for it.
    const inText = (q: Query, columns: readonly string[], only: string) => {
      for (const a of q.also) {
        const either = a.words.flatMap((w) => columns.map((c) => (bind.push(`%${w.replace(/[\\%_]/g, '\\$&')}%`), `d.${c} LIKE ? ESCAPE '\\'`)));
        if (a.fts) either.push('d.n IN (SELECT rowid FROM fts WHERE fts MATCH ?)'), bind.push(`${only}(${a.fts})`);
        if (a.begins) either.push('d.n IN (SELECT rowid FROM whole WHERE whole MATCH ?)'), bind.push(`${only}(${a.begins})`);
        sql.push(`${a.not ? 'NOT ' : ''}(${either.join(' OR ')})`);
      }
    };
    inText(words, ['title', 'people', 'body'], '');
    inText(person, ['people'], 'people : ');
    return { sql: sql.length ? sql.join(' AND ') : '1', bind, by, words: words.also.filter((a) => !a.not).flatMap((a) => a.words), starts: by === 'fts' ? words.starts : [] };
  }
  private static from = (w: Where): string => (w.by ? `${w.by} JOIN docs d ON d.n = ${w.by}.rowid` : 'docs d');

  total(f: Filters): number {
    const w = this.where(f);
    return this.all<{ n: number }>(`SELECT count(*) AS n FROM ${Segment.from(w)} WHERE ${w.sql}`, ...w.bind)[0].n;
  }

  /** Everything a search finds, in no order, without words and marks: for a ZIP or a check of all of it. */
  places(f: Filters): Place[] {
    const w = this.where(f);
    return this.all<{ at: string; id: string }>(`SELECT d.at, d.id FROM ${Segment.from(w)} WHERE ${w.sql}`, ...w.bind);
  }

  /** The first ones by time, with a place to go on from, or by rank. */
  choose(f: Filters, o: { readonly order: 'newest' | 'oldest' | 'best'; readonly after?: Place; readonly limit: number }): Chosen[] {
    const w = this.where(f);
    const best = o.order === 'best' && w.by;
    let place = '';
    const bind: SQLInputValue[] = [...w.bind];
    if (o.after) {
      place = ` AND (d.at, d.id) ${o.order === 'newest' ? '<' : '>'} (?, ?)`;
      bind.push(o.after.at, o.after.id);
    }
    const way = o.order === 'oldest' ? 'ASC' : 'DESC';
    const by = `ORDER BY ${best ? 'rank, ' : ''}d.at ${way}, d.id ${way}`;
    return this.all<Chosen>(`SELECT d.n, d.at, d.id, ${best ? `bm25(${w.by}, 6.0, 3.0, 1.0)` : '0'} AS rank FROM ${Segment.from(w)} WHERE ${w.sql}${place} ${by} LIMIT ?`, ...bind, o.limit);
  }

  /** Chosen items with their words and marks. These cost far more than the choice, so only a page gets them. */
  show(f: Filters, ns: ReadonlyArray<{ readonly n: number }>): Hit[] {
    if (!ns.length) return [];
    const w = this.where(f);
    // The plus: without it SQLite forgets the rowid when the list has one number, and gives the titles of all that match.
    const rows = this.all<Record<string, string | number | null>>(
      `SELECT d.n, d.id, d.connector, d.service, d.connection, d.account, d.kind, d.direction, d.at, d.atknown, d.onday, d.captured, substr(d.people, 1, ${MOST_PEOPLE + 1}) AS people, d.conversation, d.version, d.byhand, d.files, d.unread IS NOT NULL AS unread, d.computer,
         ${w.by ? `highlight(${w.by}, 0, ?, ?) AS title, snippet(${w.by}, 2, ?, ?, ' … ', 24) AS snippet` : `d.title AS title, substr(d.body, ${w.words.length ? 'max(1, instr(lower(d.body), lower(?)) - 40)' : '1'}, 240) AS snippet`}
       FROM ${Segment.from(w)} WHERE ${w.by ? `${w.by} MATCH ? AND +${w.by}.rowid` : 'd.n'} IN (${ns.map(() => '?').join(',')})`,
      ...(w.by ? [MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, w.bind[0]] : w.words.slice(0, 1)), ...ns.map((r) => r.n),
    );
    const at = new Map(ns.map((r, i) => [r.n, i]));
    return rows.sort((a, b) => at.get(Number(a.n))! - at.get(Number(b.n))!).map((r) => ({
      id: String(r.id), connector: String(r.connector), service: String(r.service), connection: String(r.connection), account: String(r.account), kind: String(r.kind),
      direction: r.direction === null ? undefined : String(r.direction), sentAt: String(r.at), sentAtKnown: r.atknown === 1, onDay: r.onday === null ? undefined : String(r.onday), capturedAt: String(r.captured), title: marked(String(r.title), w.words, w.starts), people: firstPeople(String(r.people)), snippet: marked(String(r.snippet), w.words, w.starts),
      conversation: r.conversation === null ? undefined : String(r.conversation), version: Number(r.version), byHand: r.byhand === 1, files: Number(r.files), unread: r.unread === 1, readByComputer: (Number(r.computer) & 1) === 1, ...(Number(r.computer) & 2 ? { doubt: true } : {}),
    }));
  }

  close(): void {
    this.db.close();
  }
}
