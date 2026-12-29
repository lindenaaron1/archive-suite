/** The few questions the setup asks of AWS and the few things it does there itself; the rest is done by CDK. */
import { BudgetsClient, CreateBudgetCommand, DeleteBudgetCommand, DescribeBudgetCommand, DescribeSubscribersForNotificationCommand, type Notification } from '@aws-sdk/client-budgets';
import { CloudFormationClient, DeleteStackCommand, DescribeStacksCommand, waitUntilStackDeleteComplete } from '@aws-sdk/client-cloudformation';
import { AdminCreateUserCommand, AdminDeleteUserCommand, CognitoIdentityProviderClient, ListUsersCommand } from '@aws-sdk/client-cognito-identity-provider';
import { DescribeTableCommand, DynamoDBClient, UpdateItemCommand, UpdateTableCommand, waitUntilTableExists } from '@aws-sdk/client-dynamodb';
import { GetAccountSettingsCommand, LambdaClient } from '@aws-sdk/client-lambda';
import {
  AbortMultipartUploadCommand, DeleteObjectsCommand, GetBucketCorsCommand, GetBucketEncryptionCommand, GetBucketLifecycleConfigurationCommand, GetBucketPolicyCommand,
  GetBucketVersioningCommand, GetObjectCommand, GetPublicAccessBlockCommand, HeadBucketCommand, ListMultipartUploadsCommand, ListObjectsV2Command, ListObjectVersionsCommand, PutObjectCommand, S3Client,
  type ListMultipartUploadsCommandOutput, type ListObjectVersionsCommandOutput,
} from '@aws-sdk/client-s3';
import { DeleteSecretCommand, ListSecretsCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SNSClient, SubscribeCommand, UnsubscribeCommand } from '@aws-sdk/client-sns';
import { DeleteReceiptRuleSetCommand, DescribeActiveReceiptRuleSetCommand, DescribeReceiptRuleSetCommand, GetIdentityVerificationAttributesCommand, SESClient, SetActiveReceiptRuleSetCommand } from '@aws-sdk/client-ses';
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { subscribers, type Subscriber } from '../../core/store/aws-notices.js';

/** What is known of a bucket that is there already. `region` undefined: AWS didn't say. */
export interface BucketLook {
  readonly region?: string;
  /** Keeps every version of a file. */
  readonly versioned: boolean;
  /** Has a rule that lets a web page open its files. */
  readonly cors: boolean;
  /** All four settings that shut out the public are on, whatever a policy says. */
  readonly closed: boolean;
  /** The lifecycle rules that delete stored files, by name. */
  readonly deleting: readonly string[];
  /** Encrypts with a key of the owner's own in AWS KMS, which the program has no right to. */
  readonly ownKey: boolean;
  /** Refuses requests without TLS. */
  readonly tlsOnly: boolean;
}

/** Somebody who can sign in. */
export interface Person {
  /** The number that never changes. */
  readonly id: string;
  readonly name: string;
  readonly email: string;
  /** Has only the first password that AWS sent, and didn't sign in with it yet. */
  readonly waits: boolean;
}

export interface Cloud {
  whoAmI(): Promise<{ readonly account: string; readonly arn: string }>;
  /** A bucket of this account; undefined: there is none of this name in the account, or no right to it. */
  bucket(name: string, account: string): Promise<BucketLook | undefined>;
  /** Version of what CDK itself needs in the account; undefined: not there yet. */
  bootstrap(): Promise<number | undefined>;
  /** The outputs of a stack; undefined: there is no such stack. */
  outputs(stack: string): Promise<Readonly<Record<string, string>> | undefined>;
  deleteStack(stack: string): Promise<void>;
  activeMailRules(): Promise<string | undefined>;
  setActiveMailRules(name: string | undefined): Promise<void>;
  /** The names of the rules in a set; undefined: there is no such set. */
  mailRules(set: string): Promise<readonly string[] | undefined>;
  dropMailRules(set: string): Promise<void>;
  /** True: SES knows this domain already. */
  mailDomain(domain: string): Promise<boolean>;
  /** A value of the parameter store; undefined: there is none. */
  parameter(name: string): Promise<string | undefined>;
  saveParameter(name: string, value: string): Promise<void>;
  dropParameter(name: string): Promise<void>;
  /** How many functions may run at the same time in this account and region. */
  concurrency(): Promise<number | undefined>;
  /** The notice about costs: dollars a month, and who gets it. Undefined: there is no such notice. */
  budget(account: string, name: string): Promise<{ readonly dollars: number; readonly emails: readonly string[] } | undefined>;
  /** Takes away an earlier notice of this name. An amount of 0 makes no new one. */
  setBudget(account: string, name: string, dollars: number, email: string): Promise<void>;
  /** The e-mail addresses that get the notices of a topic, or are to get them. */
  subscribers(topic: string): Promise<readonly Subscriber[]>;
  /** AWS sends an e-mail with a link to this address. Notices come after somebody pressed it. Asked again, AWS sends it again. */
  subscribe(topic: string, email: string): Promise<void>;
  unsubscribe(arn: string): Promise<void>;
  upload(bucket: string, key: string, data: Uint8Array, type: string, cache: string): Promise<void>;
  /** So many files, at most 10,000. None in a bucket that is gone. */
  count(bucket: string, prefix: string): Promise<number>;
  /** A bucket that is gone is empty, as a table that is gone is unprotected: a removal may have broken off there. */
  empty(bucket: string): Promise<void>;
  /** The words of a small file; undefined if it isn't there. */
  read(bucket: string, key: string): Promise<string | undefined>;
  /** How many files lie in a folder, each earlier version and each mark of a deletion counted too. */
  versions(bucket: string, folder: string): Promise<number>;
  /** Deletes a folder with all versions, so that nothing of it can be brought back. */
  dropVersions(bucket: string, folder: string): Promise<void>;
  saveOwner(table: string, email: string): Promise<void>;
  unprotect(table: string): Promise<void>;
  secrets(prefix: string): Promise<number>;
  removeSecrets(prefix: string): Promise<number>;
  /** Everybody who can sign in. */
  people(pool: string): Promise<readonly Person[]>;
  dropPerson(pool: string, name: string): Promise<void>;
  newSignIn(pool: string, email: string): Promise<void>;
}

/** So many files are counted; more only says "or more". */
export const MOST_COUNTED = 10_000;

const named = (err: unknown) => String((err as { name?: unknown }).name ?? '');

/** The answer, or undefined if AWS says by this name that there is no such thing. */
async function unless<T>(none: string, ask: Promise<T>): Promise<T | undefined> {
  try {
    return await ask;
  } catch (err) {
    if (named(err) === none) return undefined;
    throw err;
  }
}

/**
 * Amazon SES puts a test file beside the mails whenever the rule is made or changed. It is no mail. No page of AWS
 * confirms its name: if it is another one, a setup and a removal count one mail more than there is. A real mail never
 * has this name.
 */
const SES_TEST = 'mail/AMAZON_SES_SETUP_NOTIFICATION';

/** Both notices about costs: AWS expects the amount to be passed, and it was passed. */
const NOTICES = (['FORECASTED', 'ACTUAL'] as const).map((NotificationType): Notification => ({ NotificationType, ComparisonOperator: 'GREATER_THAN', Threshold: 100, ThresholdType: 'PERCENTAGE' }));

/** True if a bucket's policy refuses everybody who comes without TLS. */
export function refusesPlain(policy: string | undefined): boolean {
  const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
  const all = list((JSON.parse(policy ?? '{}') as { Statement?: unknown }).Statement) as Array<{ Effect?: string; Action?: string | string[]; Principal?: unknown; Condition?: { Bool?: Record<string, unknown> } }>;
  return all.some((s) => s.Effect === 'Deny' && list(s.Action).includes('s3:*') && /^("\*"|\{"AWS":"\*"\})$/.test(JSON.stringify(s.Principal)) && list(s.Condition?.Bool?.['aws:SecureTransport']).some((v) => String(v) === 'false'));
}

export class AwsCloud implements Cloud {
  private readonly cfn: CloudFormationClient;
  private readonly s3: S3Client;
  private readonly db: DynamoDBClient;
  constructor(private readonly region: string) {
    this.cfn = new CloudFormationClient({ region });
    this.s3 = new S3Client({ region });
    this.db = new DynamoDBClient({ region });
  }
  async whoAmI() {
    const r = await new STSClient({ region: this.region }).send(new GetCallerIdentityCommand({}));
    return { account: r.Account!, arn: r.Arn! };
  }
  async bucket(Bucket: string, account: string): Promise<BucketLook | undefined> {
    const owned = { Bucket, ExpectedBucketOwner: account };
    let region: string | undefined;
    try {
      region = (await this.s3.send(new HeadBucketCommand(owned))).BucketRegion;
    } catch (err) {
      const e = err as { $metadata?: { httpStatusCode?: number }; $response?: { headers?: Record<string, string> } };
      const status = e.$metadata?.httpStatusCode;
      if (status === 404 || status === 403) return undefined;
      // It lies in another region: AWS points there and answers nothing else.
      if (status === 301 || status === 400) return { region: e.$response?.headers?.['x-amz-bucket-region'] ?? 'another region', versioned: false, cors: false, closed: false, deleting: [], ownKey: false, tlsOnly: false };
      throw err;
    }
    // What was never set isn't an empty answer but an error of its own name.
    const versioned = (await this.s3.send(new GetBucketVersioningCommand(owned))).Status === 'Enabled';
    const cors = (await unless('NoSuchCORSConfiguration', this.s3.send(new GetBucketCorsCommand(owned)))) !== undefined;
    const block = (await unless('NoSuchPublicAccessBlockConfiguration', this.s3.send(new GetPublicAccessBlockCommand(owned))))?.PublicAccessBlockConfiguration;
    const rules = (await unless('NoSuchLifecycleConfiguration', this.s3.send(new GetBucketLifecycleConfigurationCommand(owned))))?.Rules ?? [];
    const encryption = (await unless('ServerSideEncryptionConfigurationNotFoundError', this.s3.send(new GetBucketEncryptionCommand(owned))))?.ServerSideEncryptionConfiguration?.Rules ?? [];
    const policy = (await unless('NoSuchBucketPolicy', this.s3.send(new GetBucketPolicyCommand(owned))))?.Policy;
    return {
      region,
      versioned,
      cors,
      closed: Boolean(block?.BlockPublicAcls && block.BlockPublicPolicy && block.IgnorePublicAcls && block.RestrictPublicBuckets),
      deleting: rules.filter((r) => r.Status === 'Enabled' && (r.Expiration?.Days || r.Expiration?.Date || r.NoncurrentVersionExpiration)).map((r) => r.ID || 'a rule without a name'),
      ownKey: encryption.some((r) => /^aws:kms/.test(r.ApplyServerSideEncryptionByDefault?.SSEAlgorithm ?? '') && !/(^|\/)alias\/aws\/s3$|^$/.test(r.ApplyServerSideEncryptionByDefault?.KMSMasterKeyID ?? '')),
      tlsOnly: refusesPlain(policy),
    };
  }
  async bootstrap() {
    return Number(await this.parameter('/cdk-bootstrap/hnb659fds/version')) || undefined;
  }
  async parameter(Name: string) {
    try {
      return (await new SSMClient({ region: this.region }).send(new GetParameterCommand({ Name }))).Parameter?.Value;
    } catch (err) {
      if (named(err) === 'ParameterNotFound') return undefined;
      throw err;
    }
  }
  async saveParameter(Name: string, Value: string) {
    await new SSMClient({ region: this.region }).send(new PutParameterCommand({ Name, Value, Type: 'String', Overwrite: true }));
  }
  async dropParameter(Name: string) {
    try {
      await new SSMClient({ region: this.region }).send(new DeleteParameterCommand({ Name }));
    } catch (err) {
      if (named(err) !== 'ParameterNotFound') throw err;
    }
  }
  async concurrency() {
    return (await new LambdaClient({ region: this.region }).send(new GetAccountSettingsCommand({}))).AccountLimit?.ConcurrentExecutions;
  }
  /** Budgets belong to the whole account; their service answers at one address for all regions. */
  private readonly budgets = new BudgetsClient({ region: 'us-east-1' });
  async budget(AccountId: string, BudgetName: string) {
    const dollars = Number((await unless('NotFoundException', this.budgets.send(new DescribeBudgetCommand({ AccountId, BudgetName }))))?.Budget?.BudgetLimit?.Amount) || 0;
    if (!dollars) return undefined;
    /** Who gets both notices. */
    let emails: string[] | undefined;
    for (const Notification of NOTICES) {
      const to = ((await unless('NotFoundException', this.budgets.send(new DescribeSubscribersForNotificationCommand({ AccountId, BudgetName, Notification }))))?.Subscribers ?? []).map((s) => (s.Address ?? '').toLowerCase());
      emails = emails ? emails.filter((e) => to.includes(e)) : to;
    }
    return { dollars, emails: emails ?? [] };
  }
  async setBudget(AccountId: string, BudgetName: string, dollars: number, email: string) {
    try {
      await this.budgets.send(new DeleteBudgetCommand({ AccountId, BudgetName }));
    } catch (err) {
      if (named(err) !== 'NotFoundException') throw err;
    }
    if (!dollars) return;
    const Subscribers = [{ SubscriptionType: 'EMAIL' as const, Address: email }];
    await this.budgets.send(
      new CreateBudgetCommand({
        AccountId,
        Budget: { BudgetName, BudgetType: 'COST', TimeUnit: 'MONTHLY', BudgetLimit: { Amount: String(dollars), Unit: 'USD' }, CostTypes: { IncludeCredit: false } },
        NotificationsWithSubscribers: NOTICES.map((Notification) => ({ Notification, Subscribers })),
      }),
    );
  }
  async subscribers(topic: string) {
    return await subscribers(new SNSClient({ region: this.region }), topic);
  }
  async subscribe(TopicArn: string, Endpoint: string) {
    await new SNSClient({ region: this.region }).send(new SubscribeCommand({ TopicArn, Protocol: 'email', Endpoint }));
  }
  async unsubscribe(SubscriptionArn: string) {
    await new SNSClient({ region: this.region }).send(new UnsubscribeCommand({ SubscriptionArn }));
  }
  async outputs(stack: string) {
    try {
      const s = (await this.cfn.send(new DescribeStacksCommand({ StackName: stack }))).Stacks?.[0];
      return s && Object.fromEntries((s.Outputs ?? []).map((o) => [o.OutputKey!, o.OutputValue!]));
    } catch (err) {
      if (/does not exist/.test(String((err as Error).message))) return undefined;
      throw err;
    }
  }
  async deleteStack(stack: string) {
    await this.cfn.send(new DeleteStackCommand({ StackName: stack }));
    await waitUntilStackDeleteComplete({ client: this.cfn, maxWaitTime: 3600, minDelay: 5, maxDelay: 20 }, { StackName: stack });
  }
  async activeMailRules() {
    return (await new SESClient({ region: this.region }).send(new DescribeActiveReceiptRuleSetCommand({}))).Metadata?.Name;
  }
  async setActiveMailRules(name: string | undefined) {
    await new SESClient({ region: this.region }).send(new SetActiveReceiptRuleSetCommand({ RuleSetName: name }));
  }
  async mailRules(RuleSetName: string) {
    try {
      return ((await new SESClient({ region: this.region }).send(new DescribeReceiptRuleSetCommand({ RuleSetName }))).Rules ?? []).map((r) => r.Name!);
    } catch (err) {
      if (/^RuleSetDoesNotExist/.test(named(err))) return undefined;
      throw err;
    }
  }
  async dropMailRules(RuleSetName: string) {
    await new SESClient({ region: this.region }).send(new DeleteReceiptRuleSetCommand({ RuleSetName }));
  }
  async mailDomain(domain: string) {
    return (await new SESClient({ region: this.region }).send(new GetIdentityVerificationAttributesCommand({ Identities: [domain] }))).VerificationAttributes?.[domain] !== undefined;
  }
  async upload(Bucket: string, Key: string, Body: Uint8Array, ContentType: string, CacheControl: string) {
    await this.s3.send(new PutObjectCommand({ Bucket, Key, Body, ContentType, CacheControl }));
  }
  async count(Bucket: string, Prefix: string) {
    let n = 0;
    let ContinuationToken: string | undefined;
    do {
      const r = await unless('NoSuchBucket', this.s3.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken })));
      n += (r?.Contents ?? []).filter((f) => !f.Key!.endsWith('/') && f.Key !== SES_TEST).length;
      ContinuationToken = r?.NextContinuationToken;
    } while (ContinuationToken && n < MOST_COUNTED);
    return Math.min(n, MOST_COUNTED);
  }
  async empty(Bucket: string) {
    await unless('NoSuchBucket', this.emptyIt(Bucket));
  }
  private async emptyIt(Bucket: string) {
    for (;;) {
      const files = (await this.s3.send(new ListObjectsV2Command({ Bucket }))).Contents ?? [];
      if (!files.length) break;
      const r = await this.s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: files.map((f) => ({ Key: f.Key! })), Quiet: true } }));
      if (r.Errors?.length) throw new Error(`${r.Errors.length} files of the bucket ${Bucket} couldn't be deleted: ${r.Errors[0].Code}`);
    }
    // Uploads that never became a file, a thousand at a time.
    let from: { KeyMarker?: string; UploadIdMarker?: string } | undefined = {};
    while (from) {
      const r: ListMultipartUploadsCommandOutput = await this.s3.send(new ListMultipartUploadsCommand({ Bucket, ...from }));
      for (const u of r.Uploads ?? []) await this.s3.send(new AbortMultipartUploadCommand({ Bucket, Key: u.Key!, UploadId: u.UploadId! }));
      from = r.IsTruncated ? { KeyMarker: r.NextKeyMarker, UploadIdMarker: r.NextUploadIdMarker } : undefined;
    }
  }
  private async *versionsOf(Bucket: string, Prefix: string): AsyncGenerator<Array<{ Key: string; VersionId?: string }>> {
    let from: { KeyMarker?: string; VersionIdMarker?: string } | undefined = {};
    while (from) {
      const r: ListObjectVersionsCommandOutput = await this.s3.send(new ListObjectVersionsCommand({ Bucket, Prefix, ...from }));
      yield [...(r.Versions ?? []), ...(r.DeleteMarkers ?? [])].map((v) => ({ Key: v.Key!, VersionId: v.VersionId }));
      from = r.IsTruncated ? { KeyMarker: r.NextKeyMarker, VersionIdMarker: r.NextVersionIdMarker } : undefined;
    }
  }
  async read(Bucket: string, Key: string) {
    try {
      return await (await this.s3.send(new GetObjectCommand({ Bucket, Key }))).Body?.transformToString('utf8');
    } catch (err) {
      if ((err as { name?: string }).name === 'NoSuchKey') return undefined;
      throw err;
    }
  }
  async versions(bucket: string, folder: string) {
    let n = 0;
    for await (const page of this.versionsOf(bucket, folder)) n += page.length;
    return n;
  }
  async dropVersions(Bucket: string, folder: string) {
    for await (const Objects of this.versionsOf(Bucket, folder)) {
      if (!Objects.length) continue;
      const r = await this.s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects, Quiet: true } }));
      if (r.Errors?.length) throw new Error(`${r.Errors.length} files of ${folder} couldn't be deleted: ${r.Errors[0].Code}`);
    }
  }
  async saveOwner(TableName: string, email: string) {
    await this.db.send(new UpdateItemCommand({ TableName, Key: { pk: { S: 'SETTINGS' }, sk: { S: 'META' } }, UpdateExpression: 'SET ownerEmail = :e', ExpressionAttributeValues: { ':e': { S: email } } }));
  }
  async unprotect(TableName: string) {
    const table = (await unless('ResourceNotFoundException', this.db.send(new DescribeTableCommand({ TableName }))))?.Table;
    // AWS changes nothing on a table that is just being deleted.
    if (!table?.DeletionProtectionEnabled || table.TableStatus === 'DELETING') return;
    await this.db.send(new UpdateTableCommand({ TableName, DeletionProtectionEnabled: false }));
    await waitUntilTableExists({ client: this.db, maxWaitTime: 300 }, { TableName });
  }
  /** The search by name knows no capital letters and no hyphens, so each name is looked at once more. */
  private async *secretsOf(client: SecretsManagerClient, prefix: string): AsyncGenerator<string> {
    let NextToken: string | undefined;
    do {
      const r = await client.send(new ListSecretsCommand({ Filters: [{ Key: 'name', Values: [prefix] }], NextToken }));
      for (const s of r.SecretList ?? []) if (s.Name?.startsWith(prefix)) yield s.ARN!;
      NextToken = r.NextToken;
    } while (NextToken);
  }
  async secrets(prefix: string) {
    let n = 0;
    for await (const _ of this.secretsOf(new SecretsManagerClient({ region: this.region }), prefix)) n += 1;
    return n;
  }
  async removeSecrets(prefix: string) {
    const client = new SecretsManagerClient({ region: this.region });
    let n = 0;
    for await (const SecretId of this.secretsOf(client, prefix)) {
      await client.send(new DeleteSecretCommand({ SecretId, ForceDeleteWithoutRecovery: true }));
      n += 1;
    }
    return n;
  }
  async people(UserPoolId: string) {
    const client = new CognitoIdentityProviderClient({ region: this.region });
    const all: Person[] = [];
    let PaginationToken: string | undefined;
    do {
      const r = await client.send(new ListUsersCommand({ UserPoolId, PaginationToken }));
      const of = (u: NonNullable<typeof r.Users>[number], name: string) => u.Attributes?.find((a) => a.Name === name)?.Value ?? '';
      for (const u of r.Users ?? []) all.push({ id: of(u, 'sub'), name: u.Username!, email: of(u, 'email').toLowerCase(), waits: u.UserStatus === 'FORCE_CHANGE_PASSWORD' });
      PaginationToken = r.PaginationToken;
    } while (PaginationToken);
    return all;
  }
  async dropPerson(UserPoolId: string, Username: string) {
    await new CognitoIdentityProviderClient({ region: this.region }).send(new AdminDeleteUserCommand({ UserPoolId, Username }));
  }
  async newSignIn(UserPoolId: string, email: string) {
    const client = new CognitoIdentityProviderClient({ region: this.region });
    try {
      await client.send(new AdminDeleteUserCommand({ UserPoolId, Username: email }));
    } catch (err) {
      if (named(err) !== 'UserNotFoundException') throw err;
    }
    await client.send(new AdminCreateUserCommand({ UserPoolId, Username: email, DesiredDeliveryMediums: ['EMAIL'], UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' }] }));
  }
}
