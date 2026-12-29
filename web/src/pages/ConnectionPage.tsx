import { useMemo, useState } from 'react';
import { Badge, Button, Card, Combobox, DatePicker, InlineAlert, Input, MenuButton, RadioGroup, RecordHeader } from '../ui';
import type { ConnectionDetail, Mapping, ReaderView, SearchAnswer, TestResult } from '../../../core/client/types.js';
import { ApiError, patch, post, words } from '../lib/api';
import { keptTables, readerFor, tableReaders, takesAnyFile } from '../lib/columns';
import { changed, everyOptions, isSecret, missing, quietOptions, startValues } from '../lib/fields';
import { useGet, useTitle, useWork, type Loaded } from '../lib/hooks';
import { go, Link, useQuery } from '../lib/router';
import { useArchive } from '../lib/session';
import { needsApproval } from '../lib/services';
import { ago, count, needsYou, soon, when } from '../lib/show';
import { ColumnChoice, ColumnFile } from '../parts/columns';
import { Copy } from '../parts/copy';
import { Fields } from '../parts/fields';
import { useLeavePage } from '../parts/leave';
import { PictureWays } from '../parts/pictures';
import { Await, Facts, Fault, MarkBadge } from '../parts/states';
import { RemoveConnection } from '../parts/remove';
import { StatusBadge } from '../parts/status';
import { Steps, WebhookKey } from '../parts/steps';
import { NotFound } from './NotFound';
import { AboutFacts, groupIcon, TestAnswer } from './ServicePage';

type Of = Loaded<ConnectionDetail>;
const path = (c: Pick<ConnectionDetail, 'id'>): string => `/api/connections/${encodeURIComponent(c.id)}`;
/** The sentence the core writes when a table waits for the choice of its columns. */
export const waitsForColumns = (c: Pick<ConnectionDetail, 'lastError' | 'partError'>): boolean => [c.partError?.message, c.lastError?.message].some((m) => /columns?\b/i.test(m ?? ''));

const hasColumns = (c: Pick<ConnectionDetail, 'mapping'>): boolean => Object.keys(c.mapping?.columns ?? {}).length > 0;

/**
 * What Save sends about the fields. While the page asks about journal reports, the fields go along with the number of the
 * question, also when none of them was changed: only both together are the answer.
 */
export const fieldsToSend = (fields: Readonly<Record<string, string>>, outside: boolean, reportsTurn: number | undefined): { fields?: Readonly<Record<string, string>>; reportsTurn?: number } =>
  ({ ...(outside || reportsTurn !== undefined || Object.keys(fields).length ? { fields } : {}), ...(reportsTurn !== undefined ? { reportsTurn } : {}) });

/** The core puts the name of the part in front of some sentences; it is shown once. */
export const withoutName = (message: string, part: string): string => (message.startsWith(`${part}: `) ? message.slice(part.length + 2) : message);

export function State({ c, onSignIn, busy, tables = null }: { readonly c: ConnectionDetail; readonly onSignIn: () => void; readonly busy: boolean; /** Of tables that nobody could read. */ readonly tables?: string | null }) {
  const { zone } = useArchive();
  const part = c.status === 'part' ? c.partError : undefined;
  const signIn = c.hasSignIn && (!c.signedIn || (c.status === 'failing' && c.lastError?.kind === 'key'));
  const calm = !needsYou(c.status) && c.status !== 'paused';
  return (
    <InlineAlert variant={c.status === 'failing' ? 'error' : calm ? (c.status === 'works' ? 'success' : 'info') : 'warning'}>
      <div className="as-form as-form_tight">
        <p>{part ? <>Copied, but one part has a problem. <strong>{part.part}:</strong> {withoutName(part.message, part.part)}</> : c.statusText}</p>
        {c.status === 'failing' && c.lastError ? <p className="as-small">Last tried: {ago(c.lastError.at, zone, 'at a time that is not known')}.{c.failures >= 3 ? ` It failed ${count(c.failures)} times in a row.` : ''} It is tried again by itself.</p> : null}
        {signIn ? <div><Button variant="brand" disabled={busy} onClick={onSignIn}>Sign in with {c.signInName ?? c.serviceName}</Button></div> : null}
        {tables ? <p>{tables} <Link href={`/archive?connection=${c.id}&kind=file`}>Show the files</Link></p> : null}
        {(c.changedOutside && !c.device) || c.reportsTurn !== undefined ? <p><a href="#change" onClick={goTo('change')}>Look at the settings</a></p> : null}
        {waitsForColumns(c) || (tables && !hasColumns(c)) ? <p><a href="#columns" onClick={goTo('columns')}>Choose the columns</a></p> : null}
      </div>
    </InlineAlert>
  );
}

function Columns({ c, of, readers }: { readonly c: ConnectionDetail; readonly of: Of; readonly readers: readonly ReaderView[] }) {
  const [file, setFile] = useState<File | null>(null);
  const [now, setNow] = useState<{ readonly mapping: Mapping; readonly missing: readonly string[] } | null>(null);
  const onChange = useMemo(() => (mapping: Mapping, left: readonly string[]) => setNow({ mapping, missing: left }), []);
  const { busy, run } = useWork();
  const reader = file ? readerFor(readers, file.name) : undefined;
  const saved = hasColumns(c) ? c.mapping : undefined;
  const labels = new Map(readers.flatMap((r) => r.targets.map((t) => [t.id, t.label] as const)));
  const save = (mapping: Mapping | null, said: string): void => { void run('columns', async () => { of.set(await patch<ConnectionDetail>(path(c), { mapping })); setFile(null); setNow(null); if (c.pulls && c.status !== 'paused') await post(`${path(c)}/run`).catch(() => undefined); of.reload(); return said; }); };
  return (
    <div id="columns"><Card title="Columns">
      <div className="as-form">
        <p>{waitsForColumns(c) ? <strong>Files wait here until you have said which column is what. </strong> : null}Choose one table as the service writes it. Only its first lines are looked at, and nothing of it is kept. The choice counts for all tables of this connection.{takesAnyFile(c.about) ? ' A table whose columns the archive doesn\'t know is kept only as a file.' : ''}</p>
        {saved && !file ? <Facts of={Object.entries(saved.columns).map(([id, column]) => ({ label: labels.get(id) ?? id, value: column }))} /> : null}
        <ColumnFile readers={readers} file={file} onFile={(f) => { setNow(null); setFile(f); }} />
        {file && reader ? <ColumnChoice reader={reader} file={file} have={saved} onChange={onChange} /> : null}
        <div className="as-row">
          {file ? <Button variant="brand" disabled={!now || now.missing.length > 0 || busy !== null} onClick={() => { if (now) save(now.mapping, waitsForColumns(c) ? 'The columns are saved. Files that wait are read now.' : 'The columns are saved. They count from the next file on.'); }}>Save the columns</Button> : null}
          {file ? <Button onClick={() => { setFile(null); setNow(null); }}>Cancel</Button> : null}
          {saved && !file ? <Button disabled={busy !== null} onClick={() => save(null, 'The choice is deleted. The archive tells the columns by their names again.')}>Delete the choice</Button> : null}
        </div>
        {now?.missing.length ? <p className="as-weak">Still to choose: {now.missing.join(', ')}.</p> : null}
      </div>
    </Card></div>
  );
}

/** The sentence the core writes when the store holds no keys for a connection any more. */
const keysGone = (c: Pick<ConnectionDetail, 'lastError'>): boolean => /^The keys of this connection are gone/.test(c.lastError?.message ?? '');
const goTo = (id: string) => (e: { preventDefault: () => void }): void => {
  e.preventDefault();
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth' });
  // The keyboard and a screen reader go along.
  el.tabIndex = -1;
  el.focus({ preventScroll: true });
};

export function Change({ c, of }: { readonly c: ConnectionDetail; readonly of: Of }) {
  const start = (): Record<string, string> => startValues(c.fields, c.values);
  const [values, setValues] = useState(start);
  const [dropped, setDropped] = useState<readonly string[]>([]);
  const [name, setName] = useState(c.name);
  const [every, setEvery] = useState(String(c.everyMinutes));
  const [quiet, setQuiet] = useState(String(c.quietDays));
  const [back, setBack] = useState<'all' | 'since'>(c.since ? 'since' : 'all');
  const [since, setSince] = useState<string | null>(c.since?.slice(0, 10) ?? null);
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [fault, setFault] = useState<string | null>(null);
  const { busy, run } = useWork();
  const outside = c.changedOutside === true;
  /** Save answers the question about journal reports, also when nothing else was changed. */
  const asked = c.reportsTurn !== undefined;
  const fields = changed(c.fields, values, startValues(c.fields, c.values), dropped, outside);
  const day = back === 'since' ? since : null;
  const body = {
    ...fieldsToSend(fields, outside, c.reportsTurn), ...(name.trim() !== c.name ? { name } : {}), ...(every !== String(c.everyMinutes) ? { everyMinutes: Number(every) } : {}), ...(quiet !== String(c.quietDays) ? { quietDays: Number(quiet) } : {}),
    ...(day !== (c.since?.slice(0, 10) ?? null) && !(back === 'since' && !since) ? { since: day } : {}),
  };
  const typed = Object.keys(body).length > 0;
  // What waits only for a press on Save wasn't typed.
  const { fields: _all, reportsTurn: _turn, ...rest } = body as Record<string, unknown>;
  const leaving = useLeavePage(Object.keys(rest).length > 0 || Object.keys(changed(c.fields, values, startValues(c.fields, c.values), dropped, false)).length > 0);
  const save = (): void => {
    const wrong = { ...missing(c.fields, values, c.filled.filter((f) => !dropped.includes(f))), ...(back === 'since' && !since ? { since: 'Enter a date.' } : {}) };
    setErrors(wrong);
    if (Object.keys(wrong).length) return;
    setFault(null);
    void run('save', async () => {
      const next = await patch<ConnectionDetail>(path(c), body);
      of.set(next);
      setDropped([]);
      setValues(startValues(next.fields, next.values));
      return 'Saved.';
    }, (e) => { if (e instanceof ApiError && Object.keys(e.fields).length) setErrors(e.fields); setFault(words(e)); of.reload(); return true; });
  };
  return (
    <div id="change"><Card title="Change it">
      <div className="as-form">
        {outside ? <InlineAlert variant="warning">{keysGone(c) ? 'The keys of this connection are gone, so nothing is copied. Look whether everything below is right, fill in what is missing, and press Save.' : 'Someone or something changed this connection outside this page. Until you save it here, its keys are sent nowhere and nothing is copied. Look whether the address and everything else below is right before you press Save.'}</InlineAlert> : null}
        {fault ? <Fault text={fault} /> : null}{leaving.question}
        <Input label="Name" value={name} onChange={setName} maxLength={100} />
        <Fields fields={c.fields} values={values} errors={errors} filled={c.filled} dropped={dropped} onDrop={(id, drop) => setDropped((d) => (drop ? [...d, id] : d.filter((x) => x !== id)))}
          onChange={(id, v) => { setValues((x) => ({ ...x, [id]: v })); setErrors(({ [id]: _gone, ...rest }) => rest); }} />
        {c.reportsRefused ? <p className="as-weak">{c.reportsRefused}</p> : null}
        <div className="as-fields">
          {c.pulls ? <Combobox label="How often to look" options={everyOptions(c.everyMinutes)} value={every} onChange={(v) => setEvery(v ?? every)} error={errors.everyMinutes ?? null} /> : null}
          <Combobox label="Tell me when nothing new comes" options={quietOptions(c.quietDays)} value={quiet} onChange={(v) => setQuiet(v ?? quiet)} error={errors.quietDays ?? null} />
        </div>
        {c.pulls ? <RadioGroup label="How far back" value={back} onChange={setBack} options={[{ value: 'all', label: 'Everything the service still has' }, { value: 'since', label: 'Only from a day on' }]} /> : null}
        {c.pulls && back === 'since' ? <DatePicker label="From this day on" value={since} onChange={setSince} error={errors.since ?? null} /> : null}
        <div className="as-row"><Button variant="brand" disabled={!typed || busy !== null} onClick={save}>{busy ? 'Saving' : 'Save'}</Button>{typed ? <span className="as-weak">{c.fields.some((f) => isSecret(f) && fields[f.id]) ? 'A new key is tried at once.' : asked && !Object.keys(fields).length ? 'Save answers the question about the journal reports.' : 'Not saved yet.'}</span> : null}</div>
      </div>
    </Card></div>
  );
}

interface Told { readonly at: string; readonly kind: string; readonly message: string }
/** One line of what was wrong, or of what the service only lets the person know: that is no problem and has nothing red. */
export function ToldLine({ e, zone }: { readonly e: Told; readonly zone: string }) {
  return <li><span className="as-weak as-small">{when(e.at, zone)}</span><span>{e.kind === 'remark' ? <Badge>Note</Badge> : <Badge tone="error">Problem</Badge>} {e.message}</span></li>;
}

function Problems({ c }: { readonly c: ConnectionDetail }) {
  const { zone } = useArchive();
  const list = useGet<{ errors: readonly Told[] }>(`${path(c)}/errors`);
  const [all, setAll] = useState(false);
  const errors = list.data?.errors ?? [];
  if (!errors.length && !list.error) return null;
  return (
    <Card title="Earlier problems and notes">{list.error ? <Fault text={list.error} again={list.reload} /> : null}
      <ul className="as-log">{(all ? errors : errors.slice(0, 5)).map((e, i) => <ToldLine key={i} e={e} zone={zone} />)}</ul>
      {errors.length > 5 && !all ? <Button variant="base" onClick={() => setAll(true)}>Show all {errors.length}</Button> : null}
    </Card>
  );
}

function Page({ c, of }: { readonly c: ConnectionDetail; readonly of: Of }) {
  const { zone } = useArchive();
  const [query, setQuery] = useQuery();
  const readers = useGet<{ readers: readonly ReaderView[] }>(c.about.type && !c.device ? '/api/readers' : null);
  const { busy, run } = useWork();
  const [test, setTest] = useState<TestResult | null>(null);
  const [removing, setRemoving] = useState(false);
  const signin = query.get('signin');
  const added = query.get('added') === '1';
  const tables = tableReaders(readers.data?.readers ?? [], c.about.readers);
  const asks = c.device === undefined && (tables.length > 0 && ((c.about.readers?.length ?? 0) > 0 || takesAnyFile(c.about) || waitsForColumns(c) || c.mapping !== undefined));
  // A folder for files of any kind works also when nobody could read its tables. The search knows what came out of it.
  const any = c.device === undefined && takesAnyFile(c.about) && c.count > 0;
  const came = `/api/items?connection=${encodeURIComponent(c.id)}`;
  const files = useGet<SearchAnswer>(any ? `${came}&kind=file&limit=200` : null, 60);
  const all = useGet<SearchAnswer>(any ? `${came}&limit=1` : null, 60);
  const unread = keptTables(files.data, all.data?.total, tables.flatMap((r) => r.endings), hasColumns(c));
  const signIn = (): void => { void run('signin', async () => { window.location.assign((await post<{ url: string }>(`${path(c)}/signin`)).url); }); };
  const act = (what: 'pause' | 'resume' | 'run', said: string): void => { void run(what, async () => { await post(`${path(c)}/${what}`); of.reload(); return said; }); };
  const doTest = (): void => { void run('test', async () => { setTest(null); setTest(await post<TestResult>(`${path(c)}/test`)); of.reload(); }, (e) => { setTest({ ok: false, message: words(e) }); return true; }); };
  return (
    <>
      <RecordHeader icon={groupIcon(c.group)} objectLabel={c.name === c.serviceName ? c.way : `${c.serviceName}, ${c.way}`} title={c.name || c.serviceName} afterTitle={<span className="as-row"><StatusBadge status={c.status} /><MarkBadge mark={c.mark} /></span>}
        actions={<div className="as-row">
          <Button variant="brand" disabled={busy !== null} onClick={doTest}>{busy === 'test' ? 'Testing' : 'Test'}</Button>
          {c.status === 'paused' ? <Button disabled={busy !== null} onClick={() => act('resume', 'It goes on within a minute.')}>Go on</Button> : <Button disabled={busy !== null} onClick={() => act('pause', 'Paused. Nothing is copied until you press Go on.')}>Pause</Button>}
          {c.pulls && c.status !== 'paused' && !(c.hasSignIn && !c.signedIn) ? <Button disabled={busy !== null || c.running} onClick={() => act('run', 'The archive looks for new messages now.')}>{c.running ? 'Copying' : 'Look now'}</Button> : null}
          <MenuButton icon="utility:down" label="Show more actions" items={[
            ...(c.hasSignIn && c.signedIn ? [{ id: 'signin', label: `Sign in with ${c.signInName ?? c.serviceName} again`, onSelect: signIn }] : []),
            { id: 'items', label: 'Show its items', onSelect: () => go(`/archive?connection=${c.id}`) }, { id: 'remove', label: 'Remove', destructive: true, onSelect: () => setRemoving(true) }]} />
        </div>}
        fields={[
          { id: 'count', label: 'Items', value: <Link href={`/archive?connection=${c.id}`}>{count(c.count)}</Link> },
          { id: 'first', label: 'First copy', value: ago(c.firstCopyAt, zone, 'None yet') },
          { id: 'last', label: 'Last copy', value: ago(c.lastCopyAt, zone, 'None yet') },
          { id: 'look', label: 'Last look', value: ago(c.lastRunAt, zone, 'None yet') },
          ...(c.pulls ? [{ id: 'next', label: 'Next look', value: c.running ? 'Now' : c.status === 'paused' ? 'Paused' : soon(c.nextRunAt, zone) ?? 'Not planned' }] : []),
        ]} />
      {query.get('guide') ? <InlineAlert variant="info"><Link href="/guide?step=list">Back to the setup guide</Link></InlineAlert> : null}
      {added && !signin ? <InlineAlert variant="success">Added. {c.hasSignIn && !c.signedIn ? 'Now sign in at the service.' : c.pulls ? 'The first copy starts within a minute, the older messages after the new ones.' : 'Now give the service the values under "Step by step".'} <Button variant="base" onClick={() => setQuery({ added: null })}>Close</Button></InlineAlert> : null}
      {signin === 'done' ? <InlineAlert variant="success">You are signed in at the service. The first copy starts now. <Button variant="base" onClick={doTest}>Test</Button></InlineAlert> : null}
      {signin === 'refused' ? <InlineAlert variant="warning">The service sent you back without a yes. Sign in once more and agree to what it asks.</InlineAlert> : null}
      {signin === 'failed' ? <InlineAlert variant="error">The service refused the sign-in. The reason stands below. Check the id and the secret of your app, then sign in once more.</InlineAlert> : null}
      <State c={c} onSignIn={signIn} busy={busy !== null} tables={unread} />
      {test ? <TestAnswer result={test} /> : null}
      <div className="as-cols">
        <div className="as-stack">
          {asks ? <Columns c={c} of={of} readers={tables} /> : null}
          {readers.error && !readers.data && (waitsForColumns(c) || takesAnyFile(c.about)) ? <div id="columns"><Card title="Columns"><Fault text={readers.error} again={readers.reload} /></Card></div> : null}
          {c.device ? (
            <Card title="Its device"><div className="as-form"><p>The messages come from a phone, a computer or a browser of yours. Its state, its key and the numbers it leaves out stand under Devices.</p><div><Button onClick={() => go(`/devices?open=${c.device}`)}>Open it under Devices</Button></div></div></Card>
          ) : (
            <>
              {c.setup.length ? <Card title="Step by step"><Steps steps={c.setup} connection={c} /></Card> : null}
              {c.addresses.webhook && !c.setup.some((s) => s.copy === 'webhook-address') ? <Card title="Webhook"><div className="as-form"><Copy value={c.addresses.webhook} label="Webhook address" /><WebhookKey connection={c.id} /></div></Card> : null}
              <Change key={c.id} c={c} of={of} />
            </>
          )}
        </div>
        <div className="as-stack">
          {c.about.review ? <PictureWays title={needsApproval(c.about) ? 'Until it is allowed, or instead' : 'Archive it with pictures'} /> : null}
          <Problems c={c} />
          <Card title="Good to know"><AboutFacts s={c.about} /></Card>
        </div>
      </div>
      {removing ? <RemoveConnection c={c} onClose={() => setRemoving(false)} onRemoved={() => go('/connections', true)} /> : null}
    </>
  );
}

export function ConnectionPage({ id }: { readonly id: string }) {
  const of = useGet<ConnectionDetail>(`/api/connections/${encodeURIComponent(id)}`, (c) => (c && (c.running || c.status === 'new' || c.status === 'copying') ? 4 : 30));
  useTitle(of.data?.name ?? 'Connection');
  if (of.status === 404) return <NotFound what="connection" />;
  return <div className="as-page"><Await of={of} what="the connection">{(c) => <Page c={c} of={of} />}</Await></div>;
}
