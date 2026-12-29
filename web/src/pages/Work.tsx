import { Card, Illustration, ListHeader } from '../ui';
import type { Job } from '../../../core/client/types.js';
import { useGet, useTitle } from '../lib/hooks';
import { Link } from '../lib/router';
import { useArchive } from '../lib/session';
import { when } from '../lib/show';
import { Guard } from '../parts/broken';
import { JobLine, JobState, jobTitle } from '../parts/job';
import { Await } from '../parts/states';

/** ZIPs, checks and other longer work of the last days. */
export function Work() {
  useTitle('ZIPs and checks');
  const { zone } = useArchive();
  const list = useGet<{ jobs: readonly Job[] }>('/api/jobs', (d) => (d?.jobs.some((j) => j.state === 'waiting' || j.state === 'working') ? 3 : 60));
  return (
    <div className="as-page as-narrow">
      <ListHeader icon="standard:record" title="ZIPs and checks" actions={<Link href="/archive" className="slds-button slds-button_neutral">Archive</Link>} />
      <Await of={list} what="the list">{({ jobs }) => (jobs.length ? jobs.map((j) => (
        <Guard key={j.id} at={j.id} small="This entry can't be shown."><Card title={<span className="as-row">{jobTitle(j)}<JobState job={j} /></span>}><p className="as-weak as-small">{when(j.createdAt, zone)}</p><JobLine job={j} listed /></Card></Guard>
      )) : <Card><Illustration title="Nothing here yet">A ZIP or a check that you start in the Archive shows up here.</Illustration></Card>)}</Await>
    </div>
  );
}
