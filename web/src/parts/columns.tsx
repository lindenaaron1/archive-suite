import { useEffect, useState } from 'react';
import { Combobox, FileDrop, Input, RadioGroup, Section, Spinner } from '../ui';
import type { ColumnsAnswer, Mapping, ReaderView } from '../../../core/client/types.js';
import { post, words } from '../lib/api';
import { useAfterSignIn } from '../lib/hooks';
import { plainName } from '../lib/names';
import { base64, examples, isMain, mappingOf, missingTargets, sampleOf, startChoice, type Choice, type DateOrder } from '../lib/columns';
import { Fault } from './states';

interface Props {
  readonly reader: ReaderView;
  readonly file: File;
  readonly have?: Mapping;
  /** The choice so far, and what still has to be chosen. */
  readonly onChange: (mapping: Mapping, missing: readonly string[]) => void;
}

/** Asks which column of a table holds what, with a first guess and a few lines to look at. */
export function ColumnChoice({ reader, file, have, onChange }: Props) {
  const [answer, setAnswer] = useState<ColumnsAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<Choice>({});
  const [order, setOrder] = useState<DateOrder>((have?.options?.dateOrder as DateOrder | undefined) ?? 'auto');
  const [zone, setZone] = useState(have?.timeZone ?? '');
  // What was chosen in there is seen.
  const [more, setMore] = useState(Boolean(have?.timeZone || have?.options?.dateOrder));
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let on = true;
    setAnswer(null);
    setError(null);
    (async () => {
      const sample = await sampleOf(file);
      if (!sample) throw new Error('This file is too large to look at here. Choose a smaller one of the same kind, or its first lines.');
      const a = await post<ColumnsAnswer>(`/api/readers/${encodeURIComponent(reader.id)}/columns`, { name: plainName(file.name), data: base64(sample) });
      if (!a.columns.length) throw new Error('No columns were found in this file.');
      if (!on) return;
      setAnswer(a);
      setChoice(startChoice(reader, a, have));
    })().catch((e: unknown) => { if (on) setError(words(e)); });
    return () => { on = false; };
    // The choice that is saved already only gives the first values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reader, file, turn]);
  const again = (): void => setTurn((t) => t + 1);
  useAfterSignIn(error !== null, again);
  useEffect(() => { if (answer) onChange(mappingOf(choice, order, zone), missingTargets(reader, choice)); }, [answer, choice, order, zone, reader, onChange]);

  if (error) return <Fault text={error} again={again} />;
  if (!answer) return <div className="as-wait as-wait_small"><Spinner label="Looking at the file" size="small" /></div>;
  const options = answer.columns.map((c) => ({ value: c, label: c }));
  const main = reader.targets.filter((t) => isMain(t, answer.guess.columns, have?.columns));
  const rest = reader.targets.filter((t) => !main.includes(t));
  const box = (t: ReaderView['targets'][number]) => (
    <Combobox key={t.id} label={t.label} required={t.needed} options={options} value={choice[t.id] || null} placeholder="Not in this table" noneOption="Not in this table" searchable={options.length > 8} onChange={(v) => setChoice((c) => ({ ...c, [t.id]: v ?? '' }))}
      error={t.needed && !choice[t.id] ? 'Choose the column.' : null} hint={examples(answer, choice[t.id] ?? '') || (t.id === 'text' ? 'Without it the messages are kept without their words.' : undefined)} />
  );
  return (
    <div className="as-form">
      <div className="as-sample" tabIndex={0} role="region" aria-label="First lines of the table">
        <table><thead><tr>{answer.columns.map((c) => <th key={c} scope="col">{c}</th>)}</tr></thead><tbody>{answer.sample.map((r, i) => <tr key={i}>{answer.columns.map((c, n) => <td key={c}>{r[n] ?? ''}</td>)}</tr>)}</tbody></table>
      </div>
      <div className="as-fields">{main.map(box)}</div>
      <Section title="More columns, dates and time zone" open={more} onToggle={setMore}>
        <div className="as-fields">{rest.map(box)}
          <RadioGroup label="How is 3/4 meant?" value={order} onChange={setOrder} options={[{ value: 'auto', label: 'Find out from the table' }, { value: 'mdy', label: 'March 4' }, { value: 'dmy', label: '3 April' }]} />
          <Input label="Time zone of the times" value={zone} onChange={setZone} placeholder="Example: America/New_York" hint="Only if the table doesn't name one. Empty: yours." />
        </div>
      </Section>
    </div>
  );
}

/** First the file, then the choice. */
export function ColumnFile({ readers, onFile, file }: { readonly readers: readonly ReaderView[]; readonly file: File | null; readonly onFile: (f: File) => void }) {
  return <div className="as-row"><FileDrop label={file ? 'Choose another table' : 'Choose a table'} accept={[...new Set(readers.flatMap((r) => r.endings))].join(',')} onFiles={(f) => { if (f[0]) onFile(f[0]); }} />{file ? <span className="as-fault">{plainName(file.name)}</span> : null}</div>;
}
