import { useMemo } from 'react';
import { Button, Card, Combobox, Illustration, ListHeader, SearchInput } from '../ui';
import type { Group, Mark, ServiceCard, ServiceList } from '../../../core/client/types.js';
import { useGet, useTitle } from '../lib/hooks';
import { Link, useQuery } from '../lib/router';
import { findServices, foundWords, needsApproval } from '../lib/services';
import { PictureWays } from '../parts/pictures';
import { Await, MarkBadge } from '../parts/states';

const Way = ({ c }: { readonly c: ServiceCard }) => (
  <li>
    <Link href={`/connections/add/${c.id}`} className="as-way">
      <span className="as-way-head"><span className="as-way-name">{c.way}</span><MarkBadge mark={c.mark} possible={c.add !== 'not-possible'} />{needsApproval(c) ? <span className="as-weak as-small">Its maker looks at your app first</span> : null}</span>
      <span className="as-way-text">{c.add === 'not-possible' ? c.reason : c.copies}</span>
    </Link>
  </li>
);

function Services({ list }: { readonly list: ServiceList }) {
  const [query, setQuery] = useQuery();
  const text = query.get('q') ?? '';
  const group = (query.get('group') as Group | null) ?? null;
  const mark = (query.get('mark') as Mark | 'not-possible' | null) ?? null;
  const found = useMemo(() => findServices(list.services, { text, group, mark }, list.groups), [list, text, group, mark]);
  return (
    <>
      <Card>
        <div className="as-find">
          <SearchInput label="Search the services" placeholder="Name, such as Outlook or SMS" value={text} onChange={(q) => setQuery({ q })} autoFocus />
          <Combobox label="Kind" options={Object.entries(list.groups).map(([value, label]) => ({ value, label }))} value={group} placeholder="All kinds" noneOption="All kinds" onChange={(g) => setQuery({ group: g })} />
          <Combobox label="How" options={[...Object.entries(list.marks).map(([value, label]) => ({ value, label })), { value: 'not-possible', label: 'Not possible' }]} value={mark} placeholder="All ways" noneOption="All ways" onChange={(m) => setQuery({ mark: m })} />
        </div>
        <p className="as-weak as-gap-top" role="status">{foundWords(found)}</p>
      </Card>
      {found.length ? (
        <Card flush><ul className="as-services">{found.map((s) => <li key={s.name}><h2>{s.name}<span className="as-weak as-small">{list.groups[s.group]}</span></h2><ul>{s.ways.map((c) => <Way key={c.id} c={c} />)}</ul></li>)}</ul></Card>
      ) : (
        <Card><Illustration picture="none" title="No service fits this" action={text || group || mark ? <Button onClick={() => setQuery({ q: null, group: null, mark: null })}>Show all services</Button> : undefined}>Try another word. A service that isn't in the list can still be archived in one of the ways below.</Illustration></Card>
      )}
      {found.length < 4 ? <PictureWays title="This always works" /> : null}
    </>
  );
}

export function AddService() {
  useTitle('Add a service');
  const list = useGet<ServiceList>('/api/services');
  return (
    <div className="as-page">
      <ListHeader icon="standard:connected_apps" objectLabel="Connections" title="Add a service" actions={<Link href="/connections" className="slds-button slds-button_neutral">Back to Connections</Link>} />
      <Await of={list} what="the list of services">{(l) => <Services list={l} />}</Await>
    </div>
  );
}
