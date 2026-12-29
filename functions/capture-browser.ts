/** Like work.ts, with a real browser for connections that take pictures of public pages. */
import chromium from '@sparticuz/chromium';
import type { Context } from 'aws-lambda';
import path from 'node:path';
import { ChromePages, type BrowserStart } from '../core/capture-page.js';
import { logError } from '../core/context.js';
import type { Work } from '../core/store/types.js';
import { runWork } from '../core/work.js';
import { awsTools, budget, log } from './_aws.js';

chromium.setGraphicsMode = false;
/** How Chromium starts in Lambda. This and `pages` are exported for scripts/test-lambda.mjs, which opens pages in Lambda's own image. */
export const start = async (): Promise<BrowserStart> => ({ executablePath: await chromium.executablePath(path.join(import.meta.dirname, 'chromium')), args: chromium.args });
export const pages = new ChromePages(start);
const tools = awsTools({ browser: pages, listArchive: false });

export async function handler(work: Work, context: Context): Promise<{ state: string }> {
  try {
    return { state: await runWork(tools.deps, tools, work, budget(context)) };
  } catch (err) {
    log({ event: 'work-error', work: work.do, ...logError(err) });
    throw new Error('The work stopped. The line before this one says where.');
  } finally {
    await pages.close();
  }
}
