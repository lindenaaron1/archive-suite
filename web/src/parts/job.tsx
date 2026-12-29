import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Badge, InlineAlert, ProgressBar, fileSize } from '../ui';
import type { Job, WrongItem } from '../../../core/client/types.js';
import { get, words } from '../lib/api';
import { Link } from '../lib/router';
import { useArchive } from '../lib/session';
import { count, kindName, plural, sentWhen, when } from '../lib/show';

const going = (j: Job): boolean => j.state === 'waiting' || j.state === 'working';

/** Follows longer work until it is through. A lost connection is told, and asking goes on. */
export function useJob(first: Job | null): { readonly job: Job | null; readonly error: string | null } {
  const [job, setJob] = useState(first);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setJob(first); setError(null); }, [first]);
  const id = job && going(job) ? job.id : null;
  const ask = useCallback(async (at: string, on: () => boolean) => {
    try { const j = await get<Job>(`/api/jobs/${encodeURIComponent(at)}`); if (on()) { setJob(j); setError(null); } } catch (e) { if (on()) setError(words(e)); }
  }, []);
  useEffect(() => {
    if (!id) return;
    let on = true;
    let t: ReturnType<typeof setTimeout>;
    const next = (): void => { t = setTimeout(() => void ask(id, () => on).then(() => { if (on) next(); }), 1500); };
    next();
    return () => { on = false; clearTimeout(t); };
  }, [id, ask]);
  return { job, error };
}

const TITLES: Readonly<Record<Job['kind'], string>> = { zip: 'Download as a ZIP', check: 'Check', upload: 'Upload', rebuild: 'Make the search new' };
export const jobTitle = (j: Job): string => TITLES[j.kind] ?? 'Work';
export const JobState = ({ job }: { readonly job: Job }) => <Badge tone={job.state === 'done' ? (job.wrong?.length ? 'error' : 'success') : job.state === 'failed' ? 'error' : 'default'}>{{ waiting: 'Waiting', working: 'Working', done: 'Done', failed: 'Failed' }[job.state] ?? 'Not known'}</Badge>;

/** An item with a fault, by its title and day. Of one that can't be read any more only the kind and the day of the copy are known. */
function WrongLine({ id, item }: { readonly id: string; readonly item: WrongItem | undefined }) {
  const { zone } = useArchive();
  const day = item?.onDay || item?.sentAt ? sentWhen({ sentAt: item.sentAt ?? '', ...(item.onDay ? { onDay: item.onDay } : {}) }, zone) : item?.capturedAt ? `copied ${when(item.capturedAt, zone)}` : null;
  return <li><Link href={`/archive/${id}`}>{item?.title || (item?.kind ? `${kindName(item.kind)} without a title` : `Item ${id.slice(0, 16)}`)}</Link>{item?.service || day ? <span className="as-weak as-small"> {[item?.service, day].filter(Boolean).join(', ')}</span> : null}</li>;
}

/** How far work is, and what came of it. */
export function JobLine({ job, error, listed, children }: { readonly job: Job; readonly error?: string | null; /** It stands on the page "ZIPs and checks" itself. */ readonly listed?: boolean; readonly children?: ReactNode }) {
  const wrong = job.wrong ?? [];
  return (
    <div className="as-form" role="status">
      {going(job) ? (
        <><p>{job.message}{job.total ? ` ${count(job.done)} of ${count(job.total)}.` : ''}</p>{job.total ? <ProgressBar value={Math.min(100, Math.round((100 * job.done) / job.total))} label={jobTitle(job)} /> : null}<p className="as-weak as-small">It goes on when you close this page.</p></>
      ) : <InlineAlert variant={job.state === 'failed' || wrong.length ? 'error' : job.notAll ? 'warning' : 'success'}>{job.message}</InlineAlert>}
      {error ? <p className="as-weak">{error}</p> : null}
      {job.files?.length ? (
        <ul className="as-plain as-gap-list">{job.files.map((f) => <li key={f.name} className="as-row"><a className="slds-button slds-button_brand" href={f.url} download={f.name}>Download {f.name}</a> <span className="as-weak">{plural(f.items, 'item')}, {fileSize(f.size)}</span></li>)}
          <li className="as-weak as-small">The ZIP holds SHA256SUMS.txt with the fingerprint (SHA-256 value) of every file, and list.csv with all items. The link works for an hour. {listed ? 'Load this page again for a new one.' : <><Link href="/archive/work">ZIPs and checks</Link> gives a new one.</>}</li></ul>
      ) : null}
      {wrong.length ? <ul className="as-list">{wrong.slice(0, 50).map((id) => <WrongLine key={id} id={id} item={job.wrongItems?.find((x) => x.id === id)} />)}{wrong.length > 50 ? <li>and {count(wrong.length - 50)} more</li> : null}</ul> : null}
      {children}
    </div>
  );
}
