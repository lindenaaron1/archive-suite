import { App, Tags, type AppProps } from 'aws-cdk-lib';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ApiStack } from './api.js';
import { CaptureStack } from './capture.js';
import { CoreStack } from './core.js';
import type { Shared } from './function.js';
import { IntakeStack } from './intake.js';
import { names, wrongOptions, type Options } from './options.js';
import { StorageStack } from './storage.js';
import { WebStack } from './web.js';

export const BUILT = path.join(import.meta.dirname, '../../dist/functions');

/** The six stacks of one archive. The account isn't named: AWS puts in the one that is signed in. */
export function makeSuite(options: Options, more: { readonly app?: AppProps; readonly functions?: string } = {}) {
  const wrong = wrongOptions(options);
  if (wrong.length) throw new Error(wrong.join('\n'));
  const app = new App({ analyticsReporting: false, ...more.app, context: { ...(JSON.parse(readFileSync(path.join(import.meta.dirname, '../../cdk.json'), 'utf8')) as { context: object }).context, ...more.app?.context } });
  const n = names(options);
  const base = { env: { region: options.region }, options };
  const about = (part: string, description: string) => ({ ...base, stackName: n.stack(part), description: `Archive Suite: ${description}` });

  const storage = new StorageStack(app, n.stack('Storage'), about('Storage', 'the archive, the intake, the search index and the catalogue'));
  const core = new CoreStack(app, n.stack('Core'), about('Core', 'the sign-in and the notices of the owner'));
  const shared: Shared = { options, storage, core, functions: more.functions ?? BUILT };
  const capture = new CaptureStack(app, n.stack('Capture'), { ...about('Capture', 'copies the connections and keeps the search index'), shared });
  const intake = new IntakeStack(app, n.stack('Intake'), { ...about('Intake', 'files and mail that arrive by themselves'), shared });
  const api = new ApiStack(app, n.stack('Api'), { ...about('Api', 'the API of the page, the phones and the services'), shared });
  const web = new WebStack(app, n.stack('Web'), { ...about('Web', 'the page'), shared, api });
  Tags.of(app).add('Project', 'ArchiveSuite');
  Tags.of(app).add('Archive', options.name);
  return { app, storage, core, capture, intake, api, web };
}
