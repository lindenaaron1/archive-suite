import { useState } from 'react';
import { Button, Card, Illustration, InlineAlert, ListHeader, SearchInput, type Sort } from '../ui';
import type { ConnectionList, ConnectionView, TestResult } from '../../../core/client/types.js';
import { post } from '../lib/api';
import { useGet, useTitle, useWork } from '../lib/hooks';
import { go, Link, useQuery } from '../lib/router';
import { useArchive } from '../lib/session';
import { ago, count, needsYou, statusOf } from '../lib/show';
import { Await, MarkBadge } from '../parts/states';
import { RemoveConnection } from '../parts/remove';
import { StatusBadge } from '../parts/status';
import { Table, type Col } from '../parts/table';

const text = (c: ConnectionView): string => `${c.name} ${c.serviceName} ${c.way}`.toLowerCase();
const SORTS: Readonly<Record<string, (a: ConnectionView, b: ConnectionView) => number>> = {
  // What needs the person first.
  status: (a, b) => Number(needsYou(b.status)) - Number(needsYou(a.status)) || statusOf(a.status).word.localeCompare(statusOf(b.status).word) || a.name.localeCompare(b.name),
  name: (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }),
  count: (a, b) => (a.count || 0) - (b.count || 0),
  first: (a, b) => (a.firstCopyAt ?? '').localeCompare(b.firstCopyAt ?? ''),
  last: (a, b) => (a.lastCopyAt ?? '').localeCompare(b.lastCopyAt ?? ''),
};

export function Connections() {
  useTitle('Connections');
  const { zone, settings } = useArchive();
  const [query] = useQuery();
  const list = useGet<ConnectionList>('/api/connections', (d) => (d?.connections.some((c) => c.running || c.status === 'copying' || c.status === 'new') ? 5 : 30));
  const { busy, run } = useWork();
  const [find, setFind] = useState('');
  const [sort, setSort] = useState<Sort>({ column: 'status', direction: 'asc' });
  const [removing, setRemoving] = useState<ConnectionView | null>(null);
  const at = (c: ConnectionView): string => `/api/connections/${encodeURIComponent(c.id)}`;

  const columns: Array<Col<ConnectionView>> = [
    { id: 'name', label: 'Connection', sortable: true, minWidth: 130, wrap: true, render: (c) => <div className="as-stacked"><Link href={`/connections/${c.id}`}>{c.name || 'No name'}</Link><span className="as-weak as-small">{c.name === c.serviceName ? c.way : `${c.serviceName}, ${c.way}`}</span></div> },
    { id: 'status', label: 'State', sortable: true, minWidth: 150, wrap: true, render: (c) => <div className="as-stacked"><span><StatusBadge status={c.status} /></span><span className="as-small">{c.statusText}</span></div> },
    { id: 'mark', label: 'How', width: 170, drop: 3, under: true, render: (c) => <MarkBadge mark={c.mark} /> },
    { id: 'count', label: 'Items', width: 90, align: 'right', sortable: true, drop: 1, render: (c) => <Link href={`/archive?connection=${c.id}`} aria-label={`${count(c.count)} items of ${c.name}`}>{count(c.count)}</Link> },
    { id: 'first', label: 'First copy', width: 180, sortable: true, drop: 5, render: (c) => ago(c.firstCopyAt, zone, 'None yet') },
    { id: 'last', label: 'Last copy', width: 180, sortable: true, drop: 2, render: (c) => ago(c.lastCopyAt, zone, 'None yet') },
  ];
  return (
    <div className="as-page">
      <ListHeader icon="standard:connected_apps" title="Connections" status={list.data?.connections.length ? `${list.data.sentence}${list.data.counts.failing ? ` ${list.data.counts.failing} ${list.data.counts.failing === 1 ? 'has' : 'have'} a problem.` : ''}` : undefined}
        actions={<div className="as-row"><Button onClick={() => go('/guide')}>Setup guide</Button><Button variant="brand" onClick={() => go('/connections/add')}>Add a service</Button></div>}
        controls={(list.data?.connections.length ?? 0) > 5 ? <SearchInput label="Find a connection" placeholder="Find a connection" value={find} onChange={setFind} /> : undefined} />
      {query.get('signin') === 'too-late' ? <InlineAlert variant="warning">The sign-in at the service took too long, or its page was opened twice. Open the connection and sign in once more.</InlineAlert> : null}
      {settings.noticesOff ? <InlineAlert variant="warning">{settings.noticesOff}</InlineAlert> : null}
      <Await of={list} what="your connections">{(l) => {
        if (!l.connections.length) return <Card><Illustration title="Nothing is connected yet" action={<div className="as-row as-row_center"><Button variant="brand" onClick={() => go('/connections/add')}>Add a service</Button><Button onClick={() => go('/guide')}>Open the setup guide</Button></div>}>Add your mail, texts, chats, calls, social media and websites. The archive then copies them by itself.</Illustration></Card>;
        const by = SORTS[sort.column] ?? SORTS.status!;
        const typed = find.trim().toLowerCase();
        const rows = l.connections.filter((c) => !typed || text(c).includes(typed)).sort((a, b) => (sort.direction === 'desc' ? -1 : 1) * by(a, b));
        return (
          <Card flush className="as-table-card">
            <Table label="Connections" columns={columns} rows={rows} rowId={(c) => c.id} sort={sort} onSort={setSort} empty="No connection has this name."
              rowActions={(c) => [
                { id: 'open', label: 'Open', onSelect: () => go(`/connections/${c.id}`) },
                { id: 'test', label: 'Test', disabled: busy !== null, onSelect: () => void run(`test ${c.id}`, async () => { const r = await post<TestResult>(`${at(c)}/test`); return r.ok ? `${c.name}: ${r.message}` : { warning: `${c.name}: ${r.message}` }; }) },
                c.status === 'paused'
                  ? { id: 'resume', label: 'Go on', disabled: busy !== null, onSelect: () => void run('resume', async () => { await post(`${at(c)}/resume`); list.reload(); return `${c.name} goes on.`; }) }
                  : { id: 'pause', label: 'Pause', disabled: busy !== null, onSelect: () => void run('pause', async () => { await post(`${at(c)}/pause`); list.reload(); return `${c.name} is paused.`; }) },
                { type: 'divider' },
                { id: 'remove', label: 'Remove', destructive: true, onSelect: () => setRemoving(c) },
              ]} />
          </Card>
        );
      }}</Await>
      {removing ? <RemoveConnection c={removing} onClose={() => setRemoving(null)} onRemoved={() => { setRemoving(null); list.reload(); }} /> : null}
    </div>
  );
}
