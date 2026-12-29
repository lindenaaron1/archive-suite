/** A table of messages: CSV from any service. The person says which column is which; the usual names are known. */
import { columnNames, csvRows, parseCsv, recordOf, type CsvRow } from '../csv.js';
import { Problem } from '../contract.js';
import { nothingLost, textOf, textPieces } from '../encoding.js';
import type { DateOrder } from '../time.js';
import { guessColumns, numberer } from './_mapping.js';
import { defineReader, type InFile, type Mapping, type ReadCtx } from './_reader.js';
import { mappingFor, MESSAGE_TARGETS, messagesOf, orderFrom, short } from './_records.js';

/** So many rows are read at a time. The first ones tell whether the day or the month comes first. */
const FIRST = 2000;

/** The first rows of a table, without the last one if it may be cut off. */
async function firstRows(file: InFile): Promise<CsvRow[]> {
  const start = await file.random.read(0, Math.min(file.size, 256 * 1024));
  const rows = parseCsv(textOf(start));
  return file.size > start.length ? rows.slice(0, -1) : rows;
}

export default defineReader({
  id: 'csv',
  name: 'Table (.csv)',
  endings: ['.csv', '.tsv'],
  targets: MESSAGE_TARGETS.map(({ id, label, needed }) => ({ id, label, needed })),
  look(file, start) {
    if (!/\.(csv|tsv)$/i.test(file.name)) return { sure: 0 };
    const rows = parseCsv(textOf(start));
    if (!rows.length || rows[0].values.length < 2) return { sure: 0 };
    const g = guessColumns(columnNames(rows[0]), MESSAGE_TARGETS);
    return g.sentAt && g.text ? { sure: 60, what: 'A table of messages' } : { sure: 20, what: 'A table' };
  },
  async columns(file) {
    const rows = await firstRows(file);
    if (!rows.length) throw new Problem('format', `"${short(file.name)}" is empty.`);
    const columns = columnNames(rows[0]);
    return { columns, guess: { columns: guessColumns(columns, MESSAGE_TARGETS) }, sample: rows.slice(1, 6).map((r) => r.values.map((v) => v.slice(0, 200))) };
  },
  async *read(ctx, files) {
    for (const file of files) {
      const signs = { lost: 0 };
      const rows = csvRows(textPieces(await file.stream(), signs));
      const head = await rows.next();
      if (head.done || head.value.values.length < 2) throw new Problem('format', `"${short(file.name)}" is not a table with columns.`);
      const table = new Table(ctx, head.value, file.name);
      let some: CsvRow[] = [];
      for await (const r of rows) {
        if (some.push(r) < FIRST) continue;
        yield* table.messages(some);
        some = [];
      }
      yield* table.messages(some);
      nothingLost(short(file.name), signs);
    }
  },
});

class Table {
  private readonly columns: readonly string[];
  private readonly mapping: Mapping;
  private order: DateOrder | undefined;
  /** One for the whole file, so that equal rows in it are told apart. */
  private readonly number = numberer();

  constructor(private readonly ctx: ReadCtx, private readonly head: CsvRow, file: string) {
    this.columns = columnNames(head);
    this.mapping = mappingFor(ctx, this.columns, MESSAGE_TARGETS, file, { must: 'all' });
  }

  /** The order of day and month is told from the first rows that come in. */
  messages(rows: readonly CsvRow[]): ReturnType<typeof messagesOf> {
    const records = rows.map((r) => ({ record: recordOf(this.columns, r), original: { name: 'row.csv', type: 'text/csv', data: `${this.head.raw}\r\n${r.raw}\r\n` } }));
    this.order ??= orderFrom(this.mapping, records.map((r) => r.record[this.mapping.columns.sentAt] ?? ''));
    return messagesOf(this.ctx, records, this.mapping, this.order, this.number);
  }
}
