import { logError } from '../context.js';
import type { JobTools } from '../jobs.js';
import type { Deps, Starter, Work } from '../store/types.js';
import { runWork } from '../work.js';

/** Does the work in this process. The same work never runs twice at a time; asked for again meanwhile, it runs once more. */
export class LocalStarter implements Starter {
  private readonly running = new Map<string, { again: boolean; end: Promise<void> }>();
  private stopped = false;
  constructor(private readonly deps: () => Deps, private readonly tools: () => JobTools) {}

  async start(work: Work): Promise<void> {
    if (this.stopped) return;
    const name = JSON.stringify(work);
    const have = this.running.get(name);
    if (have) {
      have.again = true;
      return;
    }
    const entry = { again: false, end: Promise.resolve() };
    this.running.set(name, entry);
    entry.end = (async () => {
      try {
        do {
          entry.again = false;
          if ((await runWork(this.deps(), this.tools(), work, 14 * 60_000)) === 'more') entry.again = true;
        } while (entry.again && !this.stopped);
      } catch (err) {
        this.deps().log({ event: 'work-error', work: work.do, ...logError(err) });
      } finally {
        this.running.delete(name);
      }
    })();
  }

  /** Waits until nothing runs any more. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()].map((r) => r.end));
  }
  async stop(): Promise<void> {
    this.stopped = true;
    await this.idle();
  }
}
