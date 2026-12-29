import { useMemo, useRef, useState } from 'react';
import { Badge, Button, Card, Checkbox, DatePicker, InlineAlert, Input, RadioGroup, RecordHeader, Section, type IconName } from '../ui';
import type { ConnectionDetail, Group, ServiceDetail, ServiceList, TestResult } from '../../../core/client/types.js';
import { ApiError, post, words } from '../lib/api';
import { missing, startValues } from '../lib/fields';
import { useGet, useTitle, useWork } from '../lib/hooks';
import { go, Link, useQuery } from '../lib/router';
import { byWay, needsApproval, notFor } from '../lib/services';
import { useArchive } from '../lib/session';
import { day } from '../lib/show';
import { Fields } from '../parts/fields';
import { useLeavePage } from '../parts/leave';
import { PictureWays } from '../parts/pictures';
import { Await, Facts, Fault, MarkBadge, Out } from '../parts/states';
import { Steps } from '../parts/steps';
import { NotFound } from './NotFound';

const ICONS: Readonly<Record<Group, IconName>> = { email: 'standard:email', text: 'standard:messaging_session', social: 'standard:social', chat: 'standard:live_chat', voice: 'standard:call', web: 'standard:portal', notes: 'standard:note' };
export const groupIcon = (g: Group): IconName => ICONS[g] ?? 'standard:connected_apps';

export function TestAnswer({ result }: { readonly result: TestResult }) {
  const found = result.found ?? [];
  return (
    <InlineAlert variant={result.ok ? 'success' : 'error'}><div role="status"><p>{result.message}</p>
      {found.length ? <ul className="as-list">{found.slice(0, 20).map((f, i) => <li key={i}>{f}</li>)}{found.length > 20 ? <li>and {found.length - 20} more</li> : null}</ul> : null}
    </div></InlineAlert>
  );
}

export const AboutFacts = ({ s }: { readonly s: Pick<ServiceDetail, 'copies' | 'misses' | 'needs' | 'cost' | 'limits' | 'official' | 'tested' | 'readOn' | 'sure'> & Partial<Pick<ServiceDetail, 'add'>> }) => (
  <Facts of={[
    { label: 'What is copied', value: s.copies }, { label: 'What is missed', value: s.misses }, { label: 'What it needs', value: s.needs },
    s.cost ? { label: 'What the service charges', value: s.cost } : null, s.limits ? { label: 'Limits', value: s.limits } : null,
    s.official.length ? { label: 'The service\'s own pages', value: <ul className="as-plain">{s.official.map((l) => <li key={l.url}><Out href={l.url}>{l.label}</Out></li>)}</ul> } : null,
    // Nothing was tested where nothing can be connected.
    s.add === 'not-possible' ? null : { label: 'Tested', value: s.tested === 'real account' ? 'With a real account.' : `With made-up data only, not yet with a real account.${s.sure === 'A' && s.readOn ? ` The service's pages were read on ${day(s.readOn)}.` : ''}` },
  ]} />
);

function AddForm({ s }: { readonly s: ServiceDetail }) {
  const [query] = useQuery();
  const local = useArchive().settings.mode === 'local';
  const [values, setValues] = useState<Record<string, string>>(() => startValues(s.fields));
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [name, setName] = useState('');
  const [back, setBack] = useState<'all' | 'since'>('all');
  const [since, setSince] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [allowed, setAllowed] = useState(false);
  const [ask, setAsk] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);
  const [fault, setFault] = useState<string | null>(null);
  const { busy, run } = useWork();
  const form = useRef<HTMLDivElement>(null);
  const change = (id: string, v: string): void => { setValues((x) => ({ ...x, [id]: v })); setErrors(({ [id]: _gone, ...rest }) => rest); setTest(null); };

  const toFirst = (): void => { setTimeout(() => form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), 0); };
  const good = (): boolean => {
    const wrong = missing(s.fields, values);
    setErrors(wrong);
    if (Object.keys(wrong).length) toFirst();
    return Object.keys(wrong).length === 0;
  };
  const body = { service: s.id, name: name.trim() || undefined, fields: values, since: back === 'since' && since ? since : null };
  const wrong = (e: unknown): boolean => {
    if (e instanceof ApiError && Object.keys(e.fields).length) { setErrors(e.fields); setFault(e.fields.since ?? null); toFirst(); } else setFault(words(e));
    return true;
  };
  const add = (): void => {
    setAsk(!allowed);
    if (!good() || !allowed) return;
    setFault(null);
    void run('add', async () => {
      const c = await post<ConnectionDetail>('/api/connections', { ...body, allowed: true });
      leaving.free();
      const guide = query.get('guide') ? '&guide=1' : '';
      if (!s.signIn) { go(`/connections/${c.id}?added=1${guide}`); return; }
      // If its sign-in page can't be opened now, the button on the connection opens it later.
      try { window.location.assign((await post<{ url: string }>(`/api/connections/${c.id}/signin`)).url); } catch { go(`/connections/${c.id}?added=1${guide}`); }
    }, wrong);
  };
  const start = startValues(s.fields);
  const leaving = useLeavePage(Boolean(name.trim() || since || Object.entries(values).some(([k, v]) => v !== (start[k] ?? ''))));
  const waits = s.signIn ? 'Save and sign in' : 'Add the connection';
  return (
    <div className="as-form" ref={form}>
      {fault ? <Fault text={fault} /> : null}{leaving.question}
      <Fields fields={s.fields} values={values} onChange={change} errors={errors} />
      <Section title="Name, and how far back" open={more} onToggle={setMore}>
        <div className="as-form">
          <Input label="Name (optional)" value={name} onChange={setName} placeholder={s.service} hint="Helps when you add the same service twice." maxLength={100} />
          <RadioGroup label="How far back" value={back} onChange={setBack} options={[{ value: 'all', label: 'Everything the service still has' }, { value: 'since', label: 'Only from a day on' }]} />
          {back === 'since' ? <DatePicker label="From this day on" value={since} onChange={setSince} error={errors.since ?? null} /> : null}
        </div>
      </Section>
      <Checkbox label="This account is mine, or I have the right to archive it." checked={allowed} onChange={(on) => { setAllowed(on); setAsk(false); }} error={ask ? 'Confirm this first.' : null} />
      {test ? <TestAnswer result={test} /> : null}
      <div className="as-row">
        <Button variant="brand" disabled={busy !== null} onClick={add}>{busy === 'add' ? 'One moment' : waits}</Button>
        {s.signIn ? null : <Button disabled={busy !== null} onClick={() => { if (good()) { setFault(null); void run('test', async () => { setTest(null); setTest(await post<TestResult>('/api/connections/try', body)); }, wrong); } }}>{busy === 'test' ? 'Testing' : 'Test'}</Button>}
      </div>
      {s.signIn ? <p className="as-weak">The page of {s.signInName ?? s.service} opens. After you agree there, you come back here. Then press Test.</p> : <p className="as-weak">Keys are kept in {local ? 'the folder of the local mode' : 'AWS Secrets Manager'} and are never shown again. Test only reads.</p>}
    </div>
  );
}

const ADD_DEVICE = { android: 'Add a phone', iphone: 'Add a computer', browser: 'Add a browser' } as const;

function Main({ s }: { readonly s: ServiceDetail }) {
  if (s.add === 'not-possible') return <Card title="This is not possible"><div className="as-form"><p>{s.reason ?? 'The service gives no way to copy your messages.'}</p>{s.instead ? <p><strong>What you can do:</strong> {s.instead}</p> : null}</div></Card>;
  if (s.add === 'device') return <Card title="How it works"><div className="as-form"><Steps steps={s.setup} /><div><Button variant="brand" onClick={() => go(`/devices?add=${s.device ?? 'android'}`)}>{ADD_DEVICE[s.device ?? 'android']}</Button></div></div></Card>;
  if (s.add === 'upload') return <Card title="How it works"><div className="as-form"><Steps steps={s.setup} /><p>Upload knows these files and offers to read them into single messages.</p><div><Button variant="brand" onClick={() => go('/upload')}>Open Upload</Button></div></div></Card>;
  return (
    <>
      {s.mark === 'by-hand' ? <Card title="The short way"><div className="as-form"><p>Get the files from the service as the steps below say, and put them into Upload. It knows these files and offers to read them into single messages. The connection below is only for files that come again and again.</p><div><Button variant="brand" onClick={() => go('/upload')}>Open Upload</Button></div></div></Card> : null}
      {s.setup.length ? <Card title="Step by step"><Steps steps={s.setup} returnAddress={s.returnAddress} /></Card> : null}
      <Card title={s.fields.length ? 'Fill in' : 'Add it'}><AddForm s={s} /></Card>
    </>
  );
}

function Others({ s }: { readonly s: ServiceDetail }) {
  const list = useGet<ServiceList>('/api/services');
  const others = useMemo(() => (list.data?.services ?? []).filter((x) => x.service === s.service && x.id !== s.id).sort(byWay), [list.data, s]);
  if (!others.length) return null;
  return <Card title={`Other ways for ${s.service}`}><ul className="as-plain as-gap-list">{others.map((o) => <li key={o.id} className="as-row"><Link href={`/connections/add/${o.id}`}>{o.way}</Link><MarkBadge mark={o.mark} possible={o.add !== 'not-possible'} /></li>)}</ul></Card>;
}

export function ServicePage({ id }: { readonly id: string }) {
  const service = useGet<ServiceDetail>(`/api/services/${encodeURIComponent(id)}`);
  useTitle(service.data?.service ?? 'Add a service');
  if (service.status === 404) return <NotFound what="service" back="/connections/add" />;
  return (
    <div className="as-page">
      <Await of={service} what="the service">{(s) => (
        <>
          <RecordHeader icon={groupIcon(s.group)} objectLabel={s.way} title={s.service} afterTitle={<span className="as-row"><MarkBadge mark={s.mark} possible={s.add !== 'not-possible'} />{needsApproval(s) ? <Badge tone="warning">Its maker looks at your app first</Badge> : null}</span>} actions={<Link href="/connections/add" className="slds-button slds-button_neutral">All services</Link>} />
          <div className="as-cols">
            <div className="as-stack">
              {needsApproval(s) && s.add === 'connection' ? <InlineAlert variant="warning">Before this works, the maker of {s.service} has to look at your app and allow it. That can take weeks, and it may say no. Until then use one of the ways beside this.</InlineAlert> : null}
              {notFor(s.service) ? <InlineAlert variant="info">{notFor(s.service)}</InlineAlert> : null}
              {s.group === 'voice' && s.add !== 'not-possible' ? <InlineAlert variant="info">Archive Suite records no calls itself. It copies recordings that another service made. In some states everyone on the call has to agree before it is recorded. Check that your phone or meeting service tells people.</InlineAlert> : null}
              <Main key={s.id} s={s} />
            </div>
            <div className="as-stack">
              {s.review || s.add === 'not-possible' ? <PictureWays title={needsApproval(s) && s.add !== 'not-possible' ? 'Until it is allowed, or instead' : 'Archive it with pictures'} /> : null}
              <Card title="Good to know"><AboutFacts s={s} /></Card>
              <Others s={s} />
            </div>
          </div>
        </>
      )}</Await>
    </div>
  );
}
