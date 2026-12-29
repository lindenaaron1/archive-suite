/** Who does what, and when: the clock that starts the work, and the work itself. The same in AWS and in the local mode. */
import { getConnection, listConnections, signInOpen, type Services } from './connections.js';
import { logError } from './context.js';
import { checkSilentDevices, takeWaitingItems, tellHeldProblems } from './devices.js';
import { hooksDue, waitingHooks } from './hooks.js';
import { clearJobs, listJobs, runJob, type JobTools } from './jobs.js';
import { isLeased, takeLease } from './lease.js';
import { checkQuiet, dueConnections, runConnection } from './run.js';
import { indexNeedsCare, runIndexer } from './search/indexer.js';
import { runPictures } from './search/pictures.js';
import type { Deps, Work } from './store/types.js';
import { checkPageTraffic } from './traffic.js';

/** Connections that are copied at the same time. The others wait for the next minute. */
const AT_ONCE = 5;

/** Runs every minute: starts what is due and tells the owner about silence. A part that fails doesn't stop the others. */
export async function dispatch(deps: Deps, services: Services): Promise<{ started: number; failed: string[] }> {
  const now = deps.now();
  let started = 0;
  /** The parts that failed. The caller in AWS ends with an error then, so that the alarm on the clock sees it. */
  const failed: string[] = [];
  const part = async (name: string, f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (err) {
      failed.push(name);
      deps.log({ event: 'dispatch-error', part: name, ...logError(err) });
    }
  };
  const all = await listConnections(deps);
  const begun = new Set<string>();
  await part('connections', async () => {
    const running = all.filter((c) => c.runningUntil && c.runningUntil > now.toISOString()).length;
    for (const { connection, browser } of dueConnections(all, services, now).slice(0, Math.max(0, AT_ONCE - running))) {
      await deps.starter.start({ do: 'capture', connection: connection.id }, { browser });
      begun.add(connection.id);
      started += 1;
    }
  });
  // Webhook requests that wait. Usually the request itself has started the work; this is for what was left over: after
  // a failure, a pause, or a run that was busy. Every quarter of an hour it also finds a request whose mark got lost.
  await part('hooks', async () => {
    const sweep = now.getUTCMinutes() % 15 === 0;
    for (const c of all) {
      const connector = services.get(c.service)?.connector;
      if (begun.has(c.id) || c.state !== 'on' || !connector?.receive || signInOpen(connector, c)) continue;
      const hooksAt = c.hooksAt ?? (sweep && (await waitingHooks(deps, c.id, 1)).length ? c.createdAt : undefined);
      if (!hooksDue({ ...c, hooksAt }, now)) continue;
      await deps.starter.start({ do: 'capture', connection: c.id, hooksOnly: true }, { browser: connector.needs?.includes('browser') });
      started += 1;
    }
  });
  await part('quiet', async () => {
    for (const c of all) {
      const entry = services.get(c.service);
      if (entry) await checkQuiet(deps, entry, c);
    }
  });
  await part('devices', async () => {
    await checkSilentDevices(deps);
    await tellHeldProblems(deps);
  });
  await part('index', async () => {
    if (((await deps.table.query('INDEXQ', { limit: 1 })).rows.length || (await indexNeedsCare(deps))) && !(await isLeased(deps, 'LEASE'))) await deps.starter.start({ do: 'index' });
  });
  await part('pictures', async () => {
    if ((await deps.table.query('PICQ', { limit: 1 })).rows.length && !(await isLeased(deps, 'PICTURES'))) await deps.starter.start({ do: 'read-text' });
  });
  await part('jobs', async () => {
    const at = now.toISOString();
    for (const j of await listJobs(deps)) {
      // A new job was started by the page a moment ago.
      const old = now.getTime() - Date.parse(j.createdAt) > 60_000;
      if ((j.state === 'working' || (j.state === 'waiting' && old)) && !(j.runningUntil && j.runningUntil > at)) await deps.starter.start({ do: 'job', job: j.id });
    }
    await clearJobs(deps);
  });
  // Once an hour is enough, and AWS charges a little for each question.
  if (now.getUTCMinutes() === 7) await part('page traffic', () => checkPageTraffic(deps));
  return { started, failed };
}

/** Does one piece of work. "more": there is more to do; the clock starts it again. */
export async function runWork(deps: Deps, tools: JobTools, work: Work, budgetMs: number): Promise<'done' | 'more' | 'busy'> {
  switch (work.do) {
    case 'capture': {
      const r = await runConnection(deps, tools.services, work.connection, budgetMs, { hooksOnly: work.hooksOnly });
      return r.state === 'more' ? 'more' : r.state === 'busy' ? 'busy' : 'done';
    }
    case 'index':
      return (await runIndexer(deps, budgetMs)).state;
    case 'read-text': {
      const release = await takeLease(deps, 'PICTURES', budgetMs + 60_000);
      if (!release) return 'busy';
      try {
        return (await runPictures(deps, budgetMs)).more ? 'more' : 'done';
      } finally {
        await release();
      }
    }
    case 'job':
      return runJob(deps, tools, work.job, budgetMs);
    case 'device':
      return (await takeWaitingItems(deps, tools.services, work.device, budgetMs)).more ? 'more' : 'done';
    default:
      return 'done';
  }
}

/**
 * Files arrived in the intake bucket: the connections they belong to are looked at now instead of at the usual time.
 * `busy`: a connection runs at this moment and may have missed the new files; ask again in a few minutes.
 */
export async function filesArrived(deps: Deps, services: Services, keys: readonly string[]): Promise<{ started: number; busy: number }> {
  const ids = new Set(keys.map((k) => /^intake\/([a-z0-9]+)\/./.exec(k)?.[1]).filter((x) => x !== undefined));
  let started = 0;
  let busy = 0;
  for (const id of ids) {
    const c = await getConnection(deps, id);
    if (!c || c.state !== 'on' || !services.get(c.service)?.connector?.pull) continue;
    if (c.runningUntil && c.runningUntil > deps.now().toISOString()) {
      busy += 1;
      continue;
    }
    await deps.starter.start({ do: 'capture', connection: id });
    started += 1;
  }
  return { started, busy };
}
