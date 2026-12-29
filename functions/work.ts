/** Copies one connection, keeps the search index, reads pictures or does a job, whichever it is started with. */
import type { Context } from 'aws-lambda';
import { logError } from '../core/context.js';
import type { Work } from '../core/store/types.js';
import { runWork } from '../core/work.js';
import { awsTools, budget, log } from './_aws.js';

const tools = awsTools();

export async function handler(work: Work, context: Context): Promise<{ state: string }> {
  try {
    // What isn't finished is started again by the clock.
    return { state: await runWork(tools.deps, tools, work, budget(context)) };
  } catch (err) {
    log({ event: 'work-error', work: work.do, ...logError(err) });
    throw new Error('The work stopped. The line before this one says where.');
  }
}
