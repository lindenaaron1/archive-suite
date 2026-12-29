/** What every function in AWS has in common: the store in the owner's account, made once for each running copy. */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { S3Client } from '@aws-sdk/client-s3';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SNSClient } from '@aws-sdk/client-sns';
import { SSMClient } from '@aws-sdk/client-ssm';
import type { Context } from 'aws-lambda';
import type { BrowserPages } from '../core/browser-page.js';
import { logError } from '../core/context.js';
import { allReaders, allServices } from '../core/services.js';
import { Searcher } from '../core/search/search.js';
import { DynamoTable, LambdaStarter, ManagedSecrets, parameter, S3Files, SnsNotifier } from '../core/store/aws.js';
import type { Deps, Log } from '../core/store/types.js';

export const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`The setting ${name} is missing.`);
  return v;
};

/** One JSON line for each event. Never a message, never a secret. */
export const log: Log = (line) => void process.stdout.write(`${JSON.stringify(line)}\n`);

/** What single functions have beside the others, or don't have. */
export interface More {
  readonly browser?: BrowserPages;
  /** False: this function has no right to list the files of the archive. */
  readonly listArchive?: boolean;
  readonly pageTraffic?: Deps['pageTraffic'];
}

export function awsDeps(more: More = {}): Deps {
  // Checksums only where the program asks for them: otherwise the addresses for uploads would hold one of an empty file.
  const s3 = new S3Client({ requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
  const work = env('WORK_PREFIX');
  return {
    archive: new S3Files(s3, env('ARCHIVE_BUCKET'), { mayList: more.listArchive }),
    intake: new S3Files(s3, env('INTAKE_BUCKET')),
    index: new S3Files(s3, env('INDEX_BUCKET')),
    table: new DynamoTable(new DynamoDBClient({}), env('TABLE')),
    secrets: new ManagedSecrets(new SecretsManagerClient({}), env('SECRETS_PREFIX')),
    starter: new LambdaStarter(new LambdaClient({}), { capture: `${work}capture`, browser: `${work}capture-browser`, index: `${work}index`, readText: `${work}read-text`, work: `${work}work` }),
    notifier: new SnsNotifier(new SNSClient({}), env('TOPIC')),
    now: () => new Date(),
    log,
    address: parameter(new SSMClient({}), env('ADDRESS_PARAM')),
    mailDomain: process.env.MAIL_DOMAIN || undefined,
    mode: 'aws',
    intakePlace: env('INTAKE_BUCKET'),
    browser: more.browser,
    pageTraffic: more.pageTraffic,
  };
}

/** For functions that do pieces of work: the store, the services and the readers. */
export function awsTools(more: More = {}) {
  const deps = awsDeps(more);
  return { deps, services: allServices(), readers: allReaders, searcher: new Searcher(deps) };
}

/**
 * Runs what a function was started for. AWS writes an error that ends a function into its log with all its words, and these
 * may hold a name or an address. So the log gets the kind of error and its place in the program, and AWS a sentence without either.
 */
export async function guarded<T>(event: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (err) {
    log({ event, ...logError(err) });
    throw new Error('The work stopped. The line before this one says where.');
  }
}

/** Time for the work itself; the rest is for writing down how far it came. */
export const budget = (context: Pick<Context, 'getRemainingTimeInMillis'>): number => Math.max(1000, context.getRemainingTimeInMillis() - 20_000);
