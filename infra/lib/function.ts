import { ArnFormat, Duration, RemovalPolicy, Size, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { CoreStack } from './core.js';
import { names, type Options } from './options.js';
import type { StorageStack } from './storage.js';

/** What the stacks with functions share. */
export interface Shared {
  readonly options: Options;
  readonly storage: StorageStack;
  readonly core: CoreStack;
  /** Holds one folder for each built function. */
  readonly functions: string;
}

/** The functions that are started by others, by name. */
export const WORKERS = ['capture', 'capture-browser', 'index', 'read-text', 'work'] as const;

/** Files a function may touch: by the start of their names, "items" or "items/website". */
export interface FileRights {
  readonly read?: readonly string[];
  readonly write?: readonly string[];
  readonly remove?: readonly string[];
  /** False: can't ask which files there are. S3 then answers "forbidden" for a file that isn't there. */
  readonly list?: false;
}
export interface Rights {
  /** Takes single rows out of the table and changes none. Every other function reads, lists and writes there. */
  readonly table?: 'read';
  readonly archive?: Pick<FileRights, 'read' | 'write' | 'list'>;
  readonly intake?: FileRights;
  readonly index?: FileRights;
  /** "connection" or "device". write: in the place of keys that are there. make: where there are none. */
  readonly secrets?: { readonly read?: readonly string[]; readonly write?: readonly string[]; readonly make?: readonly string[]; readonly remove?: readonly string[] };
  readonly start?: readonly (typeof WORKERS)[number][];
  readonly notify?: boolean;
  /** Knows whose the archive is, and whether the notices reach them. */
  readonly owner?: boolean;
  /** Knows how much the address of the page sends out. */
  readonly traffic?: boolean;
}

export interface FunctionSettings {
  readonly memory: number;
  readonly timeout: Duration;
  /** Room for temporary files, in MB. */
  readonly storage?: number;
  readonly x86?: boolean;
  readonly rights: Rights;
}

const files = (b: IBucket, starts: readonly string[]) => starts.map((p) => b.arnForObjects(`${p}/*`));

/** One function with a role of its own that holds exactly the rights written down for it. */
export function makeFunction(scope: Construct, name: string, shared: Shared, s: FunctionSettings): lambda.Function {
  const { options, storage, core } = shared;
  const stack = Stack.of(scope);
  const n = names(options);
  const folder = path.join(shared.functions, name);
  if (!existsSync(folder)) throw new Error(`The function "${name}" isn't built. Run npm run build first.`);
  const functionName = n.functions + name;
  const id = name.replace(/(^|-)(\w)/g, (_m, _h, c: string) => c.toUpperCase());

  const logGroup = new logs.LogGroup(scope, `${id}Log`, { logGroupName: `/aws/lambda/${functionName}`, retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: RemovalPolicy.DESTROY });
  const role = new iam.Role(scope, `${id}Role`, { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'), description: `Archive Suite: rights of ${name}` });
  const may = (sid: string, actions: string[], resources: string[], conditions?: Record<string, unknown>) => resources.length && role.addToPolicy(new iam.PolicyStatement({ sid, actions, resources, conditions }));

  may('Log', ['logs:CreateLogStream', 'logs:PutLogEvents'], [logGroup.logGroupArn]);
  const r = s.rights;
  may('Table', ['dynamodb:GetItem', ...(r.table === 'read' ? [] : ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:Query'])], [storage.table.tableArn]);
  may('Address', ['ssm:GetParameter'], [n.address, ...(r.owner ? [n.owner] : []), ...(r.traffic ? [n.site] : [])].map((p) => stack.formatArn({ service: 'ssm', resource: 'parameter', resourceName: p.slice(1) })));
  for (const [label, bucket, f] of [['Archive', storage.archive, r.archive], ['Intake', storage.intake, r.intake], ['Index', storage.index, r.index]] as Array<[string, IBucket, FileRights | undefined]>) {
    if (!f) continue;
    // Without this S3 answers "forbidden" in the place of "there is no such file".
    if (f.list !== false) may(`${label}List`, ['s3:ListBucket'], [bucket.bucketArn]);
    may(`${label}Read`, ['s3:GetObject'], files(bucket, f.read ?? []));
    may(`${label}Write`, ['s3:PutObject', 's3:AbortMultipartUpload'], files(bucket, f.write ?? []));
    may(`${label}Remove`, ['s3:DeleteObject'], files(bucket, f.remove ?? []));
  }
  // AWS adds six letters to the name of every secret, and connections are made while the program runs.
  const secrets = (kinds: readonly string[] = []) => kinds.map((k) => stack.formatArn({ service: 'secretsmanager', resource: 'secret', resourceName: `${n.secrets}${k}/*`, arnFormat: ArnFormat.COLON_RESOURCE_NAME }));
  may('SecretsRead', ['secretsmanager:GetSecretValue'], secrets(r.secrets?.read));
  may('SecretsWrite', ['secretsmanager:PutSecretValue'], secrets(r.secrets?.write));
  may('SecretsMake', ['secretsmanager:CreateSecret', 'secretsmanager:TagResource'], secrets(r.secrets?.make));
  may('SecretsRemove', ['secretsmanager:DeleteSecret'], secrets(r.secrets?.remove));
  may('Start', ['lambda:InvokeFunction'], (r.start ?? []).map((w) => stack.formatArn({ service: 'lambda', resource: 'function', resourceName: n.functions + w, arnFormat: ArnFormat.COLON_RESOURCE_NAME })));
  if (r.notify) may('Notify', ['sns:Publish'], [core.topic.topicArn]);
  if (r.owner) may('Notices', ['sns:ListSubscriptionsByTopic'], [core.topic.topicArn]);
  // AWS knows no narrower right to numbers of use than all of them. They are numbers only, and CloudFront's lie in this region.
  if (r.traffic) may('Traffic', ['cloudwatch:GetMetricData'], ['*'], { StringEquals: { 'aws:RequestedRegion': 'us-east-1' } });

  return new lambda.Function(scope, id, {
    functionName,
    description: `Archive Suite: ${name}`,
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: s.x86 ? lambda.Architecture.X86_64 : lambda.Architecture.ARM_64,
    code: lambda.Code.fromAsset(folder),
    handler: 'index.handler',
    memorySize: s.memory,
    timeout: s.timeout,
    ephemeralStorageSize: s.storage ? Size.mebibytes(s.storage) : undefined,
    role,
    logGroup,
    environment: {
      ARCHIVE_BUCKET: storage.archive.bucketName,
      INTAKE_BUCKET: storage.intake.bucketName,
      INDEX_BUCKET: storage.index.bucketName,
      TABLE: storage.table.tableName,
      SECRETS_PREFIX: n.secrets,
      TOPIC: core.topic.topicArn,
      ADDRESS_PARAM: n.address,
      WORK_PREFIX: n.functions,
      ...(r.owner ? { OWNER_PARAM: n.owner } : {}),
      ...(r.traffic ? { SITE_PARAM: n.site } : {}),
      ...(options.mailDomain ? { MAIL_DOMAIN: options.mailDomain } : {}),
    },
  });
}
