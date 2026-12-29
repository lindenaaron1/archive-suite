/** What the CDK command runs. The choices come from `npm run setup` in the variable ARCHIVE_SUITE_OPTIONS. */
import type { Options } from './lib/options.js';
import { makeSuite } from './lib/suite.js';

const given = process.env.ARCHIVE_SUITE_OPTIONS;
if (!given) throw new Error('Start this with npm run setup.');
makeSuite(JSON.parse(given) as Options);
