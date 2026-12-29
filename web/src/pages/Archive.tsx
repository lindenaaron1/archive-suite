import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Badge, Button, Card, Checkbox, CheckboxToggle, Combobox, DatePicker, Icon, Illustration, InlineAlert, Input, ListHeader, RadioGroup, SearchInput, Section, Spinner } from '../ui';
import type { ConnectionList, Counts, Hit, Job, SearchAnswer } from '../../../core/client/types.js';
import { ApiError, get, post, words } from '../lib/api';
import { useAfterSignIn, useGet, useTitle, useWork } from '../lib/hooks';
import { go, Link, useHere } from '../lib/router';
import { accountsOf, addressOf, askFor, backwards, bodyOf, filtersFrom, isEmpty, KINDS, orderFrom, type Filters, type Name, type Order } from '../lib/search';
import { leftAs, rememberSearch, type SearchMemory } from '../lib/search-memory';
import { useArchive } from '../lib/session';
import { peopleOf, withoutTitle, bare, count, day, dayOf, itemsOf, kindName, moreOf, plural, sentWhen, when } from '../lib/show';
import { Guard } from '../parts/broken';
import { JobLine, useJob } from '../parts/job';
import { Fault, Found } from '../parts/states';

const HELP = 'Usual endings make no difference: fees finds fee. Put a phrase in quotes, a * after the beginning of a word (garden*), a minus before a word to leave it out (-news), and OR between two choices. A telephone number is found however it is written.';
const PERSON = 'A name, an address or a number of somebody in the message. Write whole words, or a * after the beginning of one (jos*). Of a number, 4 digits in a row are enough. Nothing can be left out here.';
const one = (f: Filters, n: Name): string => f[n]?.[0] ?? '';

/** A box for the filters. The search runs on Enter, on the button, and when something is chosen from a list. */
function Form({ filters, counts, noCounts, connections, onSearch }: { readonly filters: Filters; readonly counts: Counts | null; readonly noCounts: boolean; readonly connections: ConnectionList | null; readonly onSearch: (f: Filters) => void }) {
  const [q, setQ] = useState(one(filters, 'q'));
  const [person, setPerson] = useState(one(filters, 'person'));
  const hidden = (['connection', 'account', 'kind', 'direction', 'files', 'byHand', 'unread'] as const).some((n) => filters[n]);
  const [more, setMore] = useState(hidden);
  useEffect(() => { setQ(one(filters, 'q')); setPerson(one(filters, 'person')); }, [filters]);
  const search = (change: Partial<Record<Name, readonly string[] | string | null>> = {}): void => {
    const next: Partial<Record<Name, readonly string[]>> = { ...filters, q: [q], person: [person] };
    for (const [k, v] of Object.entries(change)) next[k as Name] = v === null ? [] : typeof v === 'string' ? [v] : v;
    onSearch(Object.fromEntries(Object.entries(next).filter(([, v]) => v?.some((x) => x.trim()))) as Filters);
  };
  const services = (counts?.services ?? []).map((s) => ({ value: s.connector, label: `${s.service} (${count(s.count)})` }));
  const accounts = accountsOf(counts, filters.service).map(([value, n]) => ({ value, label: `${value} (${count(n)})` }));
  const from = one(filters, 'from');
  const to = one(filters, 'to');
  const names = new Map((connections?.connections ?? []).map((c) => [c.id, c.name]));
  for (const id of filters.connection ?? []) if (!names.has(id)) names.set(id, id === 'upload' ? 'Upload' : `Removed connection ${id}`);
  return (
    <Card>
      <form className="as-form" role="search" aria-label="Search the archive" onSubmit={(e) => { e.preventDefault(); search(); }}>
        <div className="as-search">
          <SearchInput label="Words" placeholder={'Words, or a phrase in quotes'} value={q} onChange={(v) => { setQ(v); if (v === '' && one(filters, 'q')) search({ q: null }); }} onSearch={(v) => search({ q: v })} tip={HELP} />
          <Button variant="brand" type="submit">Search</Button>
        </div>
        <div className="as-fields as-fields_pairs">
          <Input label="Person" value={person} onChange={setPerson} onBlur={() => { if (person.trim() !== one(filters, 'person')) search(); }} placeholder="Whole name, or number" helpText={PERSON} />
          <Combobox label="Service" multiple options={services} value={filters.service ?? []} onChange={(v) => search({ service: v })} placeholder={counts ? 'All services' : noCounts ? 'Not known right now' : 'Loading'} searchable={services.length > 8} />
          <DatePicker label="From" value={from || null} onChange={(v) => search({ from: v })} />
          <DatePicker label="To" value={to || null} onChange={(v) => search({ to: v })} error={backwards(filters) ? 'This day is before the one under From.' : null} />
        </div>
        <Section title="More choices" open={more} onToggle={setMore}>
          <div className="as-fields">
            <Combobox label="Connection" multiple options={[...names].map(([value, label]) => ({ value, label }))} value={filters.connection ?? []} onChange={(v) => search({ connection: v })} placeholder="All connections" searchable={names.size > 8} />
            <Combobox label="Account" multiple options={accounts} value={filters.account ?? []} onChange={(v) => search({ account: v })} placeholder="All accounts" searchable={accounts.length > 8} />
            <Combobox label="What it is" multiple options={KINDS} value={filters.kind ?? []} onChange={(v) => search({ kind: v })} placeholder="Everything" />
            <RadioGroup label="Direction" look="button" options={[{ value: 'all', label: 'All' }, { value: 'in', label: 'Received' }, { value: 'out', label: 'Sent' }]} value={one(filters, 'direction') || 'all'} onChange={(v) => search({ direction: v === 'all' ? null : v })} />
          </div>
          <div className="as-switches">
            <CheckboxToggle label="Only with attachments" checked={one(filters, 'files') === '1'} onChange={(on) => search({ files: on ? '1' : null })} onText="Yes" offText="No" />
            <CheckboxToggle label="Only uploaded by hand" checked={one(filters, 'byHand') === '1'} onChange={(on) => search({ byHand: on ? '1' : null })} onText="Yes" offText="No" />
            <CheckboxToggle label="Only with files the search can't read" checked={one(filters, 'unread') === '1'} onChange={(on) => search({ unread: on ? '1' : null })} onText="Yes" offText="No" />
          </div>
        </Section>
      </form>
    </Card>
  );
}

export function Row({ hit, zone, picked, onPick }: { readonly hit: Hit; readonly zone: string; readonly picked: boolean; readonly onPick: (on: boolean) => void }) {
  const title = bare(hit.title).trim();
  const people = peopleOf(hit.people, hit.account);
  const words = withoutTitle(hit.snippet, hit.title);
  return (
    <li className="as-hit">
      <Checkbox label={`Choose ${title || kindName(hit.kind)}`} hideLabel checked={picked} onChange={onPick} />
      <div className="as-hit-main">
        <div className="as-hit-head"><Link href={`/archive/${hit.id}`}>{title ? <Found text={hit.title} /> : people[0] ? `${kindName(hit.kind)}, ${people[0]}` : `${kindName(hit.kind)} without a title`}</Link><span className="as-weak as-small as-nowrap">{hit.sentAtKnown ? sentWhen(hit, zone) : `Copied ${when(hit.capturedAt, zone)}`}</span></div>
        <p className="as-weak as-small as-hit-people">{[hit.service, ...(hit.byHand ? people.filter((x) => x !== 'Upload') : people)].filter(Boolean).join(' · ')}</p>
        {words ? <p className="as-hit-text"><Found text={words} /></p> : null}
        <div className="as-row as-hit-marks">
          {hit.kind !== 'message' ? <Badge>{kindName(hit.kind)}</Badge> : null}{hit.version > 1 && hit.kind !== 'edit' ? <Badge>Version {hit.version}</Badge> : null}{hit.byHand ? <Badge tone="warning">Uploaded by hand</Badge> : null}{hit.doubt ? <Badge tone="warning">Sender in doubt</Badge> : null}
          {hit.files ? <span className="as-weak as-small as-files"><Icon name="utility:attach" size="xx-small" />{plural(hit.files, 'attachment')}</span> : null}
          {hit.readByComputer ? <span className="as-weak as-small">Words read out of a picture, may hold mistakes</span> : null}{hit.unread ? <span className="as-weak as-small">A file in it can't be searched</span> : null}
        </div>
      </div>
    </li>
  );
}

interface State { /** The search these rows belong to. */ readonly of: string | null; readonly items: readonly Hit[]; readonly answer: SearchAnswer | null; readonly error: string | null; /** Its next page is gone for good, so only a new search helps. */ readonly over?: boolean; readonly busy: boolean }
/** The found items, page after page. `stale`: the rows still belong to the search before. */
function useSearch(filters: Filters, order: Order, left: SearchMemory | null): State & { readonly stale: boolean; readonly more: () => void; readonly reload: () => void; readonly again: () => void } {
  const first = askFor(filters, order);
  const [state, setState] = useState<State>(() => (left ? { of: first, items: left.items, answer: left.answer, error: null, busy: false } : { of: null, items: [], answer: null, error: null, busy: true }));
  const [turn, setTurn] = useState(0);
  const now = useRef(first);
  const have = useRef(state.of);
  have.current = state.of;
  useEffect(() => {
    let on = true;
    now.current = first;
    // The rows of this search are there already: the person came back to it.
    if (have.current === first) { setState((s) => (s.busy || s.error ? { ...s, busy: false, error: null } : s)); return; }
    setState((s) => ({ ...s, busy: true, error: null }));
    get<SearchAnswer>(first).then((a) => { if (on) setState({ of: first, items: a.items, answer: a, error: null, busy: false }); }, (e: unknown) => { if (on) setState({ of: null, items: [], answer: null, error: words(e), busy: false }); });
    return () => { on = false; };
  }, [first, turn]);
  const next = state.answer?.next;
  const more = useCallback(() => {
    if (!next) return;
    setState((s) => ({ ...s, busy: true, error: null }));
    get<SearchAnswer>(askFor(filters, order, next)).then(
      (a) => { if (now.current === first) setState((s) => ({ ...s, items: [...s.items, ...a.items.filter((x) => !s.items.some((y) => y.id === x.id))], answer: a, error: null, busy: false })); },
      (e: unknown) => { if (now.current === first) setState((s) => ({ ...s, error: words(e), over: e instanceof ApiError && e.status === 404, busy: false })); },
    );
  }, [next, filters, order, first]);
  const reload = (): void => { setState((s) => ({ ...s, of: null })); setTurn((t) => t + 1); };
  // With an answer on the page only "Show more" or "Look further" failed.
  const again = next && !state.over ? more : reload;
  useAfterSignIn(state.error !== null, again);
  return { ...state, stale: state.of !== first, more, reload, again };
}

/** Instead of the rows, when there are none. A search that isn't through yet never says that nothing is there. */
export function NoRows({ answer, filters, busy, onMore }: { readonly answer: SearchAnswer; readonly filters: Filters; readonly busy: boolean; readonly onMore: () => void }) {
  if (answer.next) return (
    <Illustration picture="none" title="Nothing to show so far" action={<Button variant="brand" disabled={busy} onClick={onMore}>{busy ? 'Looking' : 'Look further'}</Button>}>
      {answer.total ? `${itemsOf(answer)} found. They are shown as soon as everything that stands before them is looked through.` : 'The archive is large, and not all of it was looked through yet.'}
    </Illustration>
  );
  if (answer.part) return <Illustration picture="none" title="Nothing was found so far">The search doesn't hold the whole archive at the moment. What stands above says how far it is.</Illustration>;
  if (isEmpty(filters)) return <Illustration title="The archive is empty" action={<div className="as-row as-row_center"><Button variant="brand" onClick={() => go('/connections')}>Open Connections</Button><Button onClick={() => go('/upload')}>Upload files</Button></div>}>As soon as a connection has copied something, it stands here.</Illustration>;
  return <Illustration picture="none" title="Nothing was found" action={<Button onClick={() => go('/archive')}>Show the whole archive</Button>}>{backwards(filters) ? 'The day under From is after the day under To. Change one of them.' : filters.q || filters.person ? 'Try fewer words, only the beginning of a word with a * after it (garden*), or more days.' : 'Choose fewer filters, or more days.'}</Illustration>;
}

/** Pick some items or take them all: a ZIP, or a check. */
function Take({ filters, picked, answer, off, onClear }: { /** The rows of the search before still stand there. */ readonly off: boolean; readonly filters: Filters; readonly picked: readonly string[]; readonly answer: SearchAnswer; readonly onClear: () => void }) {
  const [started, setStarted] = useState<Job | null>(null);
  const { job, error } = useJob(started);
  const { busy, run } = useWork();
  const body = picked.length ? { ids: picked } : { filters: bodyOf(filters) };
  const what = picked.length ? `the ${count(picked.length)} chosen` : answer.atLeast ? 'everything found' : answer.total === 1 ? 'this item' : `all ${count(answer.total)}`;
  const start = (id: string, path: string): void => { void run(id, async () => { setStarted(null); setStarted(await post<Job>(path, body)); }); };
  return (
    <div className="as-take">
      <div className="as-row"><Button icon="utility:download" disabled={off || busy !== null} onClick={() => start('zip', '/api/exports')}>Download {what} as a ZIP</Button><Button disabled={off || busy !== null} onClick={() => start('check', '/api/checks')}>Check {what}</Button>{picked.length ? <Button variant="base" onClick={onClear}>Choose none</Button> : null}</div>
      {job ? <JobLine job={job} error={error} /> : null}
    </div>
  );
}

/** Where the page stands, counted from the top of the list: what is above it can get higher or lower in the meantime. */
const place = (page: Element | null): number => (page?.getBoundingClientRect().top ?? 0) - (page?.querySelector('.as-hits')?.getBoundingClientRect().top ?? 0);

/** An item with only a day is named by that day, whatever the time zone is now. */
export const fromTo = (c: Pick<Counts, 'earliest' | 'latest' | 'earliestDay' | 'latestDay'>, zone: string): string => {
  const name = (only: string | undefined, at: string | undefined): string => (only ? day(only) : dayOf(at, zone, 'a day that is not known'));
  return `from ${name(c.earliestDay, c.earliest)} to ${name(c.latestDay, c.latest)}`;
};

const NONE: readonly string[] = [];
export function Archive() {
  useTitle('Archive');
  const { zone } = useArchive();
  const { query, href } = useHere();
  // The address is the search: it can be kept as a bookmark, and "Back" works.
  const filters = useMemo(() => filtersFrom(new URLSearchParams(href.split('?')[1] ?? '')), [href]);
  const order = orderFrom(query);
  const counts = useGet<Counts>('/api/items/counts');
  const connections = useGet<ConnectionList>('/api/connections');
  // Back from an item: the same rows, ticks and place on the page as before.
  const [left] = useState(() => leftAs(href));
  const found = useSearch(filters, order, left);
  const { items, answer, error, busy, stale } = found;
  const [ticks, setTicks] = useState<{ readonly href: string; readonly ids: readonly string[] }>({ href, ids: left?.picked ?? [] });
  const picked = ticks.href === href && !stale ? ticks.ids : NONE;
  const setPicked = (ids: readonly string[]): void => setTicks({ href, ids });
  const now = useRef<Omit<SearchMemory, 'place'> | null>(null);
  now.current = answer && !stale ? { href, items, answer, picked } : null;
  useLayoutEffect(() => {
    const page = document.getElementById('sf-main');
    if (left) page?.scrollBy(0, left.place - place(page));
    return () => { if (now.current) rememberSearch({ ...now.current, place: place(page) }); };
  }, [left]);
  const nothing = isEmpty(filters);
  // One "Try again" asks once more for everything that failed.
  const again = (): void => { found.again(); for (const x of [counts, connections]) if (x.error) x.reload(); };
  return (
    <div className="as-page">
      <ListHeader icon="standard:record" title="Archive" status={counts.data?.total ? `${itemsOf(counts.data)}, ${fromTo(counts.data, zone)}` : undefined}
        actions={<Link href="/archive/work" className="slds-button slds-button_neutral">ZIPs and checks</Link>} />
      {counts.error && !counts.data && !found.error ? <Fault text={counts.error} again={counts.reload} /> : null}
      <Form filters={filters} counts={counts.data} noCounts={counts.error !== null} connections={connections.data} onSearch={(f) => go(addressOf(f, order === 'best' && !f.q ? 'newest' : order))} />
      {filters.conversation ? <InlineAlert variant="info">You see one conversation. <Link href="/archive">Show the whole archive</Link></InlineAlert> : null}
      {answer?.notes.map((n) => <InlineAlert key={n} variant="warning">{n}</InlineAlert>)}
      {answer?.waiting ? <InlineAlert variant="info">New items are being added to the search and show up here as soon as they are in it. After a large import that can take hours. <Button variant="base" onClick={() => { found.reload(); counts.reload(); }}>Look again</Button></InlineAlert> : null}
      {error && !items.length ? <Card><Fault text={error} again={again} /></Card> : null}
      {!answer && busy ? <div className="as-wait"><Spinner label="Searching" /></div> : null}
      {answer && !items.length && !error ? <Card><NoRows answer={answer} filters={filters} busy={busy} onMore={found.more} /></Card> : null}
      {answer && items.length ? (
        <Card flush>
          <div className="as-tools">
            <div className="as-row"><Checkbox label="Choose all shown" hideLabel disabled={stale} checked={picked.length === items.length} indeterminate={picked.length > 0 && picked.length < items.length} onChange={(on) => setPicked(on ? items.map((i) => i.id) : [])} /><strong role="status">{itemsOf(answer)}{nothing ? '' : ' found'}</strong></div>
            <Combobox label="Order" hideLabel options={[{ value: 'newest', label: 'Newest first' }, { value: 'oldest', label: 'Oldest first' }, ...(filters.q ? [{ value: 'best', label: 'Best match first' }] : [])]} value={order} onChange={(v) => go(addressOf(filters, (v ?? 'newest') as Order), true)} />
          </div>
          <Take key={href} filters={filters} picked={picked} answer={answer} off={stale} onClear={() => setPicked([])} />
          <ul className={busy ? 'as-hits as-busy' : 'as-hits'} inert={stale}>{items.map((h) => <Guard key={h.id} at={h.id} small="This item can't be shown in the list."><Row hit={h} zone={zone} picked={picked.includes(h.id)} onPick={(on) => setPicked(on ? [...picked, h.id] : picked.filter((x) => x !== h.id))} /></Guard>)}</ul>
          {error ? <div className="as-pad"><Fault text={error} again={again} /></div> : null}
          {answer.next && !stale ? <div className="as-more"><Button disabled={busy} onClick={found.more}>{busy ? 'Loading' : answer.stopped ? 'Look further' : moreOf(items.length, answer)}</Button></div> : null}
        </Card>
      ) : null}
    </div>
  );
}
