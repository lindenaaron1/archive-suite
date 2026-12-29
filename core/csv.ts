/** Reads CSV as spreadsheets write it: quotes, line breaks inside quotes, comma, semicolon or tab. */
import { Problem } from './contract.js';

export function csvDelimiter(text: string): string {
  const line = text.slice(0, 20_000).split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
  let best = ',';
  let most = 0;
  for (const d of [',', ';', '\t', '|']) {
    const n = line.replace(/"[^"]*"/g, '').split(d).length - 1;
    if (n > most) [best, most] = [d, n];
  }
  return best;
}

export interface CsvRow {
  readonly values: readonly string[];
  /** The row exactly as it stands in the file. */
  readonly raw: string;
}

/** All rows, the first one too. Give the text piece by piece to `CsvReader` for large files. */
export function parseCsv(text: string, delimiter = csvDelimiter(text)): CsvRow[] {
  const r = new CsvReader(delimiter);
  return [...r.push(text), ...r.end()];
}

/**
 * Takes the text piece by piece. What it knows about the open row stays between the pieces, so every sign is looked at
 * once, also in a file whose quote never closes.
 */
export class CsvReader {
  private first = true;
  /** The last sign of a piece, where only the next piece says what it means: a quote inside quotes, or a carriage return. */
  private held = '';
  private values: string[] = [];
  private cell = '';
  private quoted = false;
  /** The open row as it stands in the file, in the pieces it came in. */
  private raw: string[] = [];
  constructor(private readonly delimiter = ',') {}

  *push(text: string): Generator<CsvRow> {
    yield* this.take(text, false);
  }

  *end(): Generator<CsvRow> {
    yield* this.take('', true);
  }

  private take(text: string, last: boolean): CsvRow[] {
    let s = this.held + text;
    this.held = '';
    if (this.first) {
      s = s.replace(/^\ufeff/, '');
      this.first = s === '';
    }
    const rows: CsvRow[] = [];
    let start = 0;
    const finish = (end: number) => {
      this.raw.push(s.slice(start, end));
      this.values.push(this.cell);
      if (this.values.length > 1 || this.values[0].trim() !== '') rows.push({ values: this.values, raw: this.raw.join('') });
      this.values = [];
      this.cell = '';
      this.raw = [];
    };
    let i = 0;
    for (; i < s.length; i++) {
      const c = s[i];
      if (this.quoted) {
        if (c !== '"') {
          // Up to the next quote in one step, so that one that never closes costs no time either.
          const next = s.indexOf('"', i);
          const to = next < 0 ? s.length : next;
          this.cell += s.slice(i, to);
          i = to - 1;
        } else if (s[i + 1] === '"') (this.cell += '"'), i++;
        else if (i + 1 === s.length && !last) break; // the next piece decides
        else this.quoted = false;
      } else if (c === '"' && this.cell === '') this.quoted = true;
      else if (c === this.delimiter) this.values.push(this.cell), (this.cell = '');
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && i + 1 === s.length && !last) break;
        finish(i);
        if (c === '\r' && s[i + 1] === '\n') i++;
        start = i + 1;
      } else this.cell += c;
    }
    if (last && (this.cell !== '' || this.values.length)) finish(s.length);
    else {
      this.raw.push(s.slice(start, i));
      this.held = s.slice(i);
    }
    return rows;
  }
}

/** The rows of a file of any length. Only the row that is being read is held. The first one holds the names. */
export async function* csvRows(text: AsyncIterable<string>): AsyncGenerator<CsvRow> {
  let start = '';
  let reader: CsvReader | undefined;
  for await (const t of text) {
    if (reader) {
      yield* reader.push(t);
      continue;
    }
    start += t;
    if (start.length < 20_000) continue; // what stands between the values is told from the first line
    reader = new CsvReader(csvDelimiter(start));
    yield* reader.push(start);
  }
  if (!reader) {
    reader = new CsvReader(csvDelimiter(start));
    yield* reader.push(start);
  }
  yield* reader.end();
}

/** The names stand with each row, so a first line without an end would take time with every one of them. */
const MOST_COLUMNS = 2000;
const LONGEST_HEAD = 100_000;
export function columnNames(head: CsvRow): string[] {
  if (head.values.length > MOST_COLUMNS) throw new Problem('format', `A table has more than ${MOST_COLUMNS.toLocaleString('en-US')} columns. That is too much to be read here.`);
  if (head.raw.length > LONGEST_HEAD) throw new Problem('format', 'The first line of a table is too long to hold the names of its columns.');
  return head.values.map((n, i) => n.trim() || `column ${i + 1}`);
}
/** Without the columns that a short row lacks. */
export function recordOf(names: readonly string[], row: CsvRow): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < names.length && i < row.values.length; i++) {
    // A column of this name would otherwise become something else than a value.
    if (names[i] === '__proto__') Object.defineProperty(out, names[i], { value: row.values[i].trim(), enumerable: true, configurable: true, writable: true });
    else out[names[i]] = row.values[i].trim();
  }
  return out;
}

/** Rows as records by the names in the first row. */
export function csvRecords(text: string): Array<{ readonly record: Record<string, string>; readonly raw: string }> {
  const [head, ...rows] = parseCsv(text);
  if (!head) return [];
  const names = columnNames(head);
  return rows.map((r) => ({ record: recordOf(names, r), raw: r.raw }));
}
