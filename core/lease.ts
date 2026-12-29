import type { Deps } from './store/types.js';

/** For work of which only one may run at a time. Gives a function that ends it, or nothing if another is at work. */
export async function takeLease(deps: Pick<Deps, 'table' | 'now'>, name: string, ms: number): Promise<(() => Promise<void>) | undefined> {
  const have = await deps.table.get<{ until?: string }>('INDEX', name);
  if (have?.until && have.until > deps.now().toISOString()) return undefined;
  const until = new Date(deps.now().getTime() + ms).toISOString();
  if (!(await deps.table.change('INDEX', name, { set: { until }, when: { until: have?.until } }))) return undefined;
  return async () => void (await deps.table.change('INDEX', name, { remove: ['until'], when: { until } }));
}

export async function isLeased(deps: Pick<Deps, 'table' | 'now'>, name: string): Promise<boolean> {
  const have = await deps.table.get<{ until?: string }>('INDEX', name);
  return !!have?.until && have.until > deps.now().toISOString();
}
