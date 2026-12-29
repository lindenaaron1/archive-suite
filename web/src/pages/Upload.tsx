import { useCallback, useEffect, useRef } from 'react';
import { Button, ButtonIcon, Card, Checkbox, Combobox, DatePicker, FileDrop, Icon, InlineAlert, Input, ListHeader, ProgressBar, RadioGroup, Spinner, Textarea, fileIcon, fileSize } from '../ui';
import type { Job, Mapping, ReaderView, UploadKind } from '../../../core/client/types.js';
import { UPLOAD_KIND_NAMES, UPLOAD_KINDS } from '../../../core/client/types.js';
import { useGet, useTitle } from '../lib/hooks';
import { plainName } from '../lib/names';
import { go, Link, useQuery } from '../lib/router';
import { count, plural } from '../lib/show';
import { asksForDay, bothDays, dropShared, filesOf, otherAccounts, startReading, takeShared, type Chosen, type Known, type Reading } from '../lib/upload';
import { ColumnChoice } from '../parts/columns';
import { JobLine } from '../parts/job';
import { Fault } from '../parts/states';
import { useUploading, type Sent } from '../parts/uploading';


function FileRow({ chosen, sent, onRemove, onReplace }: { readonly chosen: Chosen; readonly sent?: Sent; readonly onRemove?: () => void; /** Another file in its place. */ readonly onReplace?: (file: File) => void }) {
  const { file } = chosen;
  const name = plainName(file.name);
  const percent = sent ? Math.min(100, Math.floor((100 * sent.bytes) / file.size)) : 0;
  return (
    <li>
      <Icon name={fileIcon(name)} />
      <div className="as-file-text">
        <strong>{name}</strong><span className="as-weak as-small">{fileSize(file.size)}{sent ? `, ${{ waits: 'waits', sends: `${percent} % sent`, there: 'arrived', failed: 'not sent' }[sent.state]}` : ''}</span>
        {sent?.state === 'sends' ? <ProgressBar thin value={percent} label={`${name} is being sent`} /> : null}
        {sent?.error ? <span className="as-error as-small" role="alert">{sent.error}</span> : null}
        {onReplace && sent?.gone ? <FileDrop label="Choose the file again" onFiles={(f) => { if (f[0]) onReplace(f[0]); }} /> : null}
      </div>
      {onRemove ? <ButtonIcon icon="utility:close" label={`Remove ${name}`} onClick={onRemove} /> : null}
    </li>
  );
}

/** Asks what the numbers of a date mean. Nothing is chosen beforehand: a guess would give messages a wrong day. */
function DayFirst({ date, others, value, onChange, onDay }: { readonly date: string; /** Other files that don't show it either. */ readonly others: number; readonly value: Reading; readonly onChange: (change: Partial<Reading>) => void; readonly onDay: (first: boolean) => void }) {
  const days = bothDays(date);
  const now = !value.on ? 'file' : value.dayFirst === undefined ? '' : value.dayFirst ? 'dmy' : 'mdy';
  return (
    <RadioGroup<string> label={days ? `Is ${date} ${days.dayFirst} or ${days.monthFirst}?` : `In "${date}", does the day or the month come first?`} required value={now}
      hint={`The dates in this file don't show it.${others ? ` Your answer also counts for the ${others === 1 ? 'other file' : `${count(others)} other files`} of this upload that ${others === 1 ? 'doesn\'t' : 'don\'t'} show it.` : ''}`}
      options={[{ value: 'dmy', label: days?.dayFirst ?? 'The day' }, { value: 'mdy', label: days?.monthFirst ?? 'The month' }, { value: 'file', label: 'I don\'t know. Keep the file as it is.' }]}
      onChange={(v) => { onChange({ on: v !== 'file' }); if (v !== 'file') onDay(v === 'dmy'); }} />
  );
}

/** What came with a file and belongs to it. */
function Beside({ n, calls, shared }: { readonly n: number; readonly calls: boolean; /** Other files here are read by the same reader. */ readonly shared: boolean }) {
  const to = shared ? 'the files of this kind' : 'it';
  if (calls) return <p>{plural(n, 'recording')} came with {to}. {n === 1 ? 'It is' : 'They are'} put to {n === 1 ? 'its call' : 'their calls'} if you say yes.</p>;
  return <p>{plural(n, 'picture or other file', 'pictures or other files')} came with {to}. What belongs to a message is put to it if you say yes.</p>;
}

/** One file that can be read: into single messages, or kept only as a file. */
function Offer({ look, beside, shared, unclear, file, reader, value, onChange, onDay, onAccountForAll }: { readonly look: Known; /** How many recordings or pictures came with it. */ readonly beside: number; readonly shared: boolean; /** Files of this upload whose dates don't show what stands first. */ readonly unclear: number; readonly file: File; readonly reader: ReaderView | undefined; readonly value: Reading; readonly onChange: (change: Partial<Reading>) => void; readonly onDay: (first: boolean) => void; /** Set when files of the same service stand under another account. */ readonly onAccountForAll?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const change = useRef(onChange);
  change.current = onChange;
  const columns = useCallback((mapping: Mapping, missing: readonly string[]) => change.current({ mapping, missing }), []);
  const r = look.reader;
  const calls = r.id === 'recordings';
  return (
    <Card title={look.name}>
      <div className="as-form">
        <p>{r.unsure ? `This is a table, but its headings don't say what is in it. Does it hold ${calls ? 'calls' : 'messages'}?` : `This looks like: ${r.what}.`}</p>
        <Checkbox label={r.unsure ? `Yes, read it into single ${calls ? 'calls' : 'messages'}` : 'Read it into single messages'} checked={value.on} onChange={(on) => onChange({ on })} />
        <p className="as-weak as-small">Each {r.unsure && calls ? 'call' : 'message'} can then be searched and opened alone. The file itself is kept too, in any case.</p>
        {beside ? <Beside n={beside} calls={calls} shared={shared} /> : null}
        {r.unclearDate ? <DayFirst date={r.unclearDate} others={unclear - 1} value={value} onChange={onChange} onDay={onDay} /> : null}
        {value.on ? (
          <>
            <div className="as-fields" ref={box}>
              <Input label="Account" value={value.account} onChange={(account) => onChange({ account })} hint="Your number or address in it, if the file doesn't name it. Use one account name for each person, because the chats of two people under one name are mixed, and the same one for all parts of one export." />
              <Input label="Your names in it" value={value.own} onChange={(own) => onChange({ own })} hint="Names, numbers or addresses that are you, with commas between them. They tell sent from received." />
            </div>
            {onAccountForAll ? <div><Button variant="base" onClick={() => { box.current?.querySelector('input')?.focus(); onAccountForAll(); }}>Use this account for {filesOf(r)}</Button></div> : null}
            {r.needsColumns && reader?.targets.length ? <><h3>Which column is what?</h3><ColumnChoice reader={reader} file={file} have={value.mapping} onChange={columns} /></> : null}
          </>
        ) : null}
      </div>
    </Card>
  );
}

function Results({ job, onNew }: { readonly job: Job; readonly onNew: () => void }) {
  const results = job.results ?? [];
  return (
    <Card title={job.state === 'failed' ? 'Not everything could be kept' : 'Kept in the archive'} footer={<div className="as-row"><Button variant="brand" onClick={onNew}>Upload more</Button><Button onClick={() => go('/archive?byHand=1')}>Show what was uploaded</Button></div>}>
      <ul className="as-file-list">
        {results.map((r) => (
          <li key={r.n}><Icon name={fileIcon(r.name)} /><div className="as-file-text">
            {r.item ? <Link href={`/archive/${r.item}`}>{r.name}</Link> : <strong>{r.name}</strong>}
            <span className="as-weak as-small">{[r.known ? 'was in the archive already' : r.item ? 'kept' : 'not kept', r.messages === undefined ? null : `${plural(r.messages, 'message')} read out of it`].filter(Boolean).join(', ')}</span>
            {r.problem ? <span className="as-error as-small">{r.problem}</span> : null}
          </div></li>
        ))}
      </ul>
      <p className="as-weak as-small as-gap-top">New items show up in the search as soon as the search has read them. With many items this takes a while.</p>
    </Card>
  );
}

/** The archive doesn't know the upload any more. When Keep was pressed before, its files may well be kept. */
function Lost({ tried, onBack }: { readonly tried: boolean; readonly onBack: () => void }) {
  return (
    <Card title="This upload is no longer there" footer={<div className="as-row">{tried ? <Button variant="brand" onClick={() => go('/archive?byHand=1')}>Show what was uploaded</Button> : null}<Button variant={tried ? 'neutral' : 'brand'} onClick={onBack}>Back to the files</Button></div>}>
      {tried
        ? <InlineAlert variant="warning">Its files may be in the archive already: the connection broke when they were to be kept. Before you send them again, look at what was uploaded, or under <Link href="/archive/work">ZIPs and checks</Link>. New items show up in the search as soon as the search has read them.</InlineAlert>
        : <InlineAlert variant="warning">It wasn't kept, and the archive has thrown it away. Go back to the files and upload them once more.</InlineAlert>}
    </Card>
  );
}

export function Upload() {
  useTitle('Upload');
  const [query, setQuery] = useQuery();
  const readers = useGet<{ readers: readonly ReaderView[] }>('/api/readers');
  const u = useUploading();
  const { phase, form, setForm, what, files, sent, failed, error, setError, looks, reading, job, add, again } = u;
  const shared = query.get('shared');
  const free = phase === 'choose';
  const over = phase === 'keep' && (job?.state === 'done' || job?.state === 'failed');
  useEffect(() => {
    if (!shared) return;
    // What the phone shared begins a new upload. While another one is on its way, it waits.
    if (!free) { if (over) again(); return; }
    let on = true;
    (async () => {
      if (shared === 'failed' || !('caches' in window)) throw new Error('failed');
      const taken: Request[] = [];
      const got = await takeShared(window.caches, taken);
      if (!on) return;
      if (!got.length) throw new Error('failed');
      add(got, true);
      await dropShared(window.caches, taken);
      setQuery({ shared: null });
    })().catch(() => { if (on) { setError('What you shared didn\'t arrive here. Share it once more, or choose the files below.'); setQuery({ shared: null }); } });
    return () => { on = false; };
    // `again` only empties the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shared, free, over, add, setQuery]);

  const bytes = files.reduce((s, c) => s + c.file.size, 0);
  const done = Object.values(sent).reduce((s, x) => s + x.bytes, 0);
  const cards = looks.filter((l) => !l.reader.beside);
  const besideOf = (l: Known): number => looks.filter((x) => x.reader.beside && x.reader.id === l.reader.id).length;
  const unclear = cards.filter((l) => l.reader.unclearDate).length;
  const undated = cards.filter((l) => asksForDay(l, reading[l.n]));
  const open = cards.filter((l) => reading[l.n]?.on && (reading[l.n]!.missing.length > 0 || (l.reader.needsColumns && readers.data?.readers.some((r) => r.id === l.reader.id && r.targets.length > 0) && !reading[l.n]!.mapping)));
  const left = files.length - looks.length;

  return (
    <div className="as-page as-narrow">
      <ListHeader icon="standard:file" title="Upload" status="Any file, up to 5 GB each. It is kept unchanged." />
      {phase === 'choose' ? (
        <>
          {error ? <Fault text={error} /> : null}
          <Card title="Files">
            <div className="as-form">
              <FileDrop label="Choose files" multiple onFiles={(f) => add(f)} />
              {files.some((c) => c.handed) ? <InlineAlert variant="info">Another app or web page handed these over. Take out what isn't yours.</InlineAlert> : null}
              {u.asked && !files.length ? <p className="as-error" role="alert">Choose at least one file.</p> : null}
              {u.refused.length ? <InlineAlert variant="warning"><ul className="as-plain">{u.refused.map((r) => <li key={r}>{r}</li>)}</ul></InlineAlert> : null}
              {files.length ? <><ul className="as-file-list">{files.map((c) => <FileRow key={c.id} chosen={c} onRemove={() => u.remove(c.id)} />)}</ul><p className="as-weak as-small">{plural(files.length, 'file')}, {fileSize(bytes)}</p></> : null}
            </div>
          </Card>
          <Card title="What it is">
            <div className="as-form">
              <Combobox label="What it is" placeholder="Choose" required options={UPLOAD_KINDS.map((k) => ({ value: k, label: UPLOAD_KIND_NAMES[k] }))} value={what} onChange={(v) => u.setWhat(v as UploadKind | null)} error={u.asked && !what ? 'Choose what it is.' : null} />
              <div className="as-fields">
                <Input label="With whom" value={form.who ?? ''} onChange={(who) => setForm({ who })} hint="Name, address or number." maxLength={300} />
                <DatePicker label="Day it happened" value={form.date || null} onChange={(d) => setForm({ date: d ?? undefined })} />
              </div>
              <Textarea label="Note" value={form.note ?? ''} onChange={(note) => setForm({ note })} rows={3} maxLength={5000} />
              <p className="as-weak as-small">This holds for all files above. They are marked "Uploaded by hand".</p>
              <div><Button variant="brand" disabled={u.busy} onClick={u.start}>{u.busy ? 'One moment' : 'Upload'}</Button></div>
            </div>
          </Card>
          <Card title="What can be read into single messages">
            <p>Exports of WhatsApp, Telegram, Google Takeout and other programs as a ZIP, mail files (.eml, .mbox), and lists of calls or messages as a table. After sending, this page looks at each file and offers it. Journal reports of Microsoft 365 and Exchange in such files stay closed, with the e-mail as an attachment, because nothing shows who sent them.</p>
          </Card>
        </>
      ) : null}
      {u.lost ? <Lost tried={u.tried} onBack={u.cancel} /> : null}
      {!u.lost && (phase === 'send' || (phase === 'look' && !looks.length)) ? (
        <Card title={phase === 'look' ? 'Everything arrived' : 'Sending'} footer={<div className="as-row">{failed.some((n) => !sent[n]?.gone) ? <Button variant="brand" disabled={u.busy} onClick={u.tryAgain}>Try again</Button> : null}<Button disabled={u.keeping} onClick={u.askToStop}>Cancel</Button></div>}>
          <div className="as-form">
            {phase === 'send' ? <><ProgressBar value={bytes ? Math.min(100, Math.floor((100 * done) / bytes)) : 0} label="All files" /><p role="status">{fileSize(done)} of {fileSize(bytes)}. Leave this window open until everything is sent. You can go on with other pages of the archive in the meantime.</p></> : null}
            {phase === 'send' && u.note ? <InlineAlert variant="info">{u.note}</InlineAlert> : null}
            {phase === 'look' ? (error ? <Fault text={error} again={u.lookAgain} /> : <div className="as-wait as-wait_small"><Spinner size="small" label="Looking at the files" /></div>) : null}
            {failed.length ? <InlineAlert variant="error">{failed.length === 1 ? 'One file wasn\'t sent.' : `${count(failed.length)} files weren't sent.`} Nothing is kept until all of them are there.</InlineAlert> : null}
            <ul className="as-file-list">{files.map((c, n) => <FileRow key={c.id} chosen={c} sent={sent[n] ?? { bytes: 0, state: 'waits' }} onReplace={failed.length && !u.busy ? (f) => u.replace(n, f) : undefined} />)}</ul>
          </div>
        </Card>
      ) : null}
      {!u.lost && phase === 'offer' ? (
        <>
          <InlineAlert variant="info">Everything arrived. {cards.length === 1 ? 'One file' : `${count(cards.length)} files`} can be read into single messages. Press Keep to finish.</InlineAlert>
          {readers.error ? <Fault text={readers.error} again={readers.reload} /> : null}
          {cards.map((l) => <Offer key={l.n} look={l} beside={besideOf(l)} shared={cards.some((x) => x !== l && x.reader.id === l.reader.id)} unclear={unclear} file={files[l.n]!.file} reader={readers.data?.readers.find((r) => r.id === l.reader.id)} value={reading[l.n] ?? startReading(l)} onChange={(c) => u.setReading(l.n, c)} onDay={u.setDayFirst} onAccountForAll={otherAccounts(cards, reading, l.n).length ? () => u.setAccountForAll(l.n) : undefined} />)}
          {left ? <p className="as-weak">{plural(left, 'other file')} {left === 1 ? 'is' : 'are'} kept as {left === 1 ? 'it is' : 'they are'}.</p> : null}
          <div className="as-row"><Button variant="brand" disabled={u.busy || open.length > 0 || undated.length > 0} onClick={u.keep}>Keep</Button><Button disabled={u.keeping} onClick={u.askToStop}>Cancel</Button></div>
          {undated.length ? <p className="as-weak">First say what the dates in {undated.map((l) => l.name).join(', ')} mean, or choose to keep {undated.length === 1 ? 'the file as it is' : 'the files as they are'}.</p> : null}
          {open.length ? <p className="as-weak">First choose the columns of {open.map((l) => l.name).join(', ')}{open.some((l) => reading[l.n]!.missing.length) ? `: ${[...new Set(open.flatMap((l) => reading[l.n]!.missing))].join(', ')}` : ''}.</p> : null}
        </>
      ) : null}
      {phase === 'keep' && job ? (job.state === 'waiting' || job.state === 'working' ? <Card title="Keeping the files"><JobLine job={job} error={u.jobError} /></Card> : <>{job.state === 'failed' ? <Fault text={job.message} /> : null}<Results job={job} onNew={again} /></>) : null}
    </div>
  );
}
