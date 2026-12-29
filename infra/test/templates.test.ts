/** What the templates promise. They are built here for two regions; nothing is asked of AWS. */
import { Template } from 'aws-cdk-lib/assertions';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Options } from '../lib/options.js';
import { wrongOptions } from '../lib/options.js';
import { makeSuite } from '../lib/suite.js';
import { needsNoKeys } from '../../core/context.js';
import { allServices } from '../../core/services.js';
import { refusesPlain } from '../lib/cloud.js';

type Resource = { Type: string; Properties: any; DeletionPolicy?: string; UpdateReplacePolicy?: string; DependsOn?: unknown };
const folder = mkdtempSync(path.join(tmpdir(), 'archive-templates-'));
for (const f of ['api', 'hook', 'dispatch', 'capture', 'capture-browser', 'index', 'read-text', 'work', 'intake', 'mail']) {
  mkdirSync(path.join(folder, f));
  writeFileSync(path.join(folder, f, 'index.mjs'), '// a stand-in for the test\n');
}
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const plain: Options = { name: 'sample', region: 'us-east-1', email: 'Owner@example.com' };
const everything: Options = { name: 'second', region: 'eu-central-1', email: 'owner@example.com', mailDomain: 'archive.example.com', sftp: [{ name: 'export', connection: 'abcdefghjk', publicKey: 'ssh-ed25519 AAAAexample' }] };

function build(o: Options) {
  const s = makeSuite(o, { functions: folder });
  const stacks = Object.fromEntries((['storage', 'core', 'capture', 'intake', 'api', 'web'] as const).map((k) => [k, Template.fromStack(s[k]).toJSON()])) as Record<string, { Resources: Record<string, Resource>; Outputs: Record<string, { Value: unknown }> }>;
  const all = Object.entries(stacks).flatMap(([stack, t]) => Object.entries(t.Resources).map(([id, r]) => ({ stack, id, ...r })));
  const of = (type: string) => all.filter((r) => r.Type === type);
  return { stacks, all, of };
}
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

describe.each([['us-east-1', plain], ['eu-central-1, with mail and SFTP', everything]])('the templates for %s', (_name, options) => {
  const { stacks, all, of } = build(options);
  const text = JSON.stringify(stacks);
  const buckets = of('AWS::S3::Bucket');
  const archive = buckets.find((b) => b.stack === 'storage' && b.id.startsWith('Archive'))!;
  const functions = of('AWS::Lambda::Function');
  const statements = [...of('AWS::IAM::Policy').flatMap((p) => p.Properties.PolicyDocument.Statement), ...of('AWS::IAM::Role').flatMap((r) => list(r.Properties.Policies).flatMap((p: any) => p.PolicyDocument.Statement))] as Array<{ Sid?: string; Effect: string; Action: string | string[]; Resource: unknown }>;

  /** What the role of one function may do with this action: the resources, as text. */
  const rights = (role: string, action: string) =>
    of('AWS::IAM::Policy')
      .filter((p) => p.id.startsWith(`${role}Role`))
      .flatMap((p) => p.Properties.PolicyDocument.Statement as any[])
      .filter((x) => list(x.Action).includes(action))
      .map((x) => JSON.stringify(x.Resource));

  it('are six stacks', () => expect(Object.keys(stacks)).toHaveLength(6));

  it('the archive bucket is private, encrypted, versioned, TLS only and kept', () => {
    expect(archive.Properties.PublicAccessBlockConfiguration).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
    expect(archive.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm).toBe('AES256');
    expect(archive.Properties.VersioningConfiguration).toEqual({ Status: 'Enabled' });
    // Kept whatever happens to the stack; only a first creation that fails takes its empty bucket back.
    expect(archive).toMatchObject({ DeletionPolicy: 'RetainExceptOnCreate', UpdateReplacePolicy: 'Retain' });
    // The rule for TLS stays with it: a bucket that is used again later is still shut to requests without.
    const policy = of('AWS::S3::BucketPolicy').find((p) => p.Properties.Bucket.Ref === archive.id)!;
    expect(policy).toMatchObject({ DeletionPolicy: 'RetainExceptOnCreate', UpdateReplacePolicy: 'Retain' });
    expect(refusesPlain(JSON.stringify(policy.Properties.PolicyDocument))).toBe(true);
    for (const p of of('AWS::S3::BucketPolicy').filter((x) => x.id !== policy.id)) expect(p.DeletionPolicy ?? 'Delete', p.id).not.toMatch(/^Retain/);
  });
  it('the choices are kept in the account, without a key', () => {
    const kept = of('AWS::SSM::Parameter').find((p) => p.Properties.Name === `/archive-suite/${options.name}/choices`)!;
    expect(kept.stack).toBe('storage');
    expect(JSON.parse(kept.Properties.Value)).toEqual(options);
    // More than 4 KB, with many SFTP users, needs the larger kind; AWS chooses it by itself.
    expect(kept.Properties.Tier).toBe('Intelligent-Tiering');
    expect(stacks.storage.Outputs.ArchiveBucketFrom.Value).toBe('this setup');
  });
  it('the archive bucket has no Object Lock, no retention and no rule that deletes', () => {
    expect(text).not.toMatch(/ObjectLock/);
    for (const r of archive.Properties.LifecycleConfiguration.Rules) expect(Object.keys(r).sort()).toEqual(['AbortIncompleteMultipartUpload', 'Id', 'Status']);
  });
  it('every bucket is private, encrypted and TLS only', () => {
    expect(buckets).toHaveLength(4);
    for (const b of buckets) {
      expect(Object.values(b.Properties.PublicAccessBlockConfiguration), b.id).toEqual([true, true, true, true]);
      expect(b.Properties.BucketEncryption, b.id).toBeDefined();
      const policy = of('AWS::S3::BucketPolicy').find((p) => p.Properties.Bucket.Ref === b.id)!;
      expect(policy.Properties.PolicyDocument.Statement, b.id).toContainEqual(expect.objectContaining({ Effect: 'Deny', Action: 's3:*', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }));
      for (const s of policy.Properties.PolicyDocument.Statement.filter((x: any) => x.Effect === 'Allow')) expect(s.Principal, b.id).not.toMatchObject({ AWS: '*' });
    }
  });
  it('what services put into intake/ never runs out', () => {
    const intake = buckets.find((b) => b.id.startsWith('Intake'))!;
    for (const r of intake.Properties.LifecycleConfiguration.Rules.filter((x: any) => x.ExpirationInDays)) expect(['uploads/', 'device/', 'mail-unknown/']).toContain(r.Prefix);
  });

  it('nobody may delete from the archive, and rights are never for everything', () => {
    expect(statements.length).toBeGreaterThan(20);
    for (const s of statements) {
      for (const a of list(s.Action)) expect(a, `${s.Sid}: ${a}`).not.toMatch(/\*/);
      // The one right that AWS gives for everything or not at all: numbers of use. It is held to the region of CloudFront's numbers.
      if (s.Sid !== 'Traffic') for (const r of list(s.Resource)) expect(r, `${s.Sid}`).not.toBe('*');
    }
    expect(statements.filter((s) => s.Sid === 'Traffic')).toEqual([{ Sid: 'Traffic', Effect: 'Allow', Action: 'cloudwatch:GetMetricData', Resource: '*', Condition: { StringEquals: { 'aws:RequestedRegion': 'us-east-1' } } }]);
    expect(rights('Dispatch', 'cloudwatch:GetMetricData')).toHaveLength(1);
    const removing = statements.filter((s) => list(s.Action).some((a) => /^s3:Delete/.test(a)));
    expect(removing.length).toBeGreaterThan(3);
    const ofArchive = /ExportsOutput\w*Archive[0-9A-F]{8}/;
    expect(statements.filter((s) => ofArchive.test(JSON.stringify(s.Resource))).length, 'the test knows the archive when it sees it').toBeGreaterThan(5);
    expect(JSON.stringify(removing)).not.toMatch(ofArchive);
    expect(statements.some((s) => list(s.Action).some((a) => /DeleteObjectVersion|PutBucket|PutLifecycle|dynamodb:Scan|dynamodb:DeleteTable/.test(a)))).toBe(false);
    for (const r of of('AWS::IAM::Role')) expect(r.Properties.ManagedPolicyArns, r.id).toBeUndefined();
  });
  it('rights on files name the part of the bucket', () => {
    for (const s of statements.filter((x) => list(x.Action).some((a) => /^s3:(Get|Put|Delete)Object/.test(a)))) for (const r of list(s.Resource)) expect(JSON.stringify(r), s.Sid).toMatch(/\/(items|intake|uploads|device|hooks|mail|mail-unknown|search|text|exports)(\/abcdefghjk|\/website)?\/\*/);
  });
  it('the door for webhooks can put a request aside but not read it back; the copying reads it and takes it away', () => {
    const hooks = /\/hooks\/\*/;
    expect(rights('Hook', 's3:PutObject').some((r) => hooks.test(r))).toBe(true);
    expect(rights('Hook', 's3:GetObject').some((r) => hooks.test(r))).toBe(false);
    expect(rights('Hook', 's3:DeleteObject').some((r) => hooks.test(r))).toBe(false);
    expect(rights('Capture', 's3:GetObject').some((r) => hooks.test(r))).toBe(true);
    expect(rights('Capture', 's3:DeleteObject').some((r) => hooks.test(r))).toBe(true);
    expect(rights('Capture', 's3:PutObject').some((r) => hooks.test(r))).toBe(false);
    // Taking a connection away takes its waiting requests with it.
    expect(rights('Api', 's3:DeleteObject').some((r) => hooks.test(r))).toBe(true);
    expect(rights('Api', 's3:GetObject').some((r) => hooks.test(r))).toBe(false);
  });
  it('what a phone sends with large files reaches the function that has the time for it', () => {
    const device = /\/device\/\*/;
    const work = /:function:archive-suite-\w+-work"/;
    expect(rights('Hook', 'lambda:InvokeFunction').some((r) => work.test(r))).toBe(true);
    for (const action of ['s3:GetObject', 's3:DeleteObject']) expect(rights('Work', action).some((r) => device.test(r)), action).toBe(true);
    expect(rights('Work', 's3:PutObject').some((r) => device.test(r))).toBe(false);
    expect(rights('Work', 's3:PutObject').some((r) => /\/items\/\*/.test(r))).toBe(true);
    // The worker needs no key: the door has checked the signature before it put the item aside.
    expect(rights('Work', 'secretsmanager:GetSecretValue')).toEqual([]);
  });
  it('the page can write down in the archive what the owner leaves out', () => {
    expect(rights('Api', 's3:PutObject').some((r) => /\/items\/\*/.test(r))).toBe(true);
    expect(rights('Api', 's3:DeleteObject').some((r) => /\/items\/\*/.test(r))).toBe(false);
  });
  it('only functions that need a key can read one', () => {
    const reads = of('AWS::IAM::Policy').filter((p) => JSON.stringify(p.Properties.PolicyDocument).includes('secretsmanager:GetSecretValue')).map((p) => p.id.replace(/Role.*/, '')).sort();
    expect(reads).toEqual(['Api', 'Capture', 'Hook', ...(options.mailDomain ? ['Mail'] : [])]);
  });
  it('the browser, which runs what strangers wrote, holds no key and reaches only what it stored itself', () => {
    const text = JSON.stringify(of('AWS::IAM::Policy').filter((p) => p.id.startsWith('CaptureBrowserRole')).map((p) => p.Properties.PolicyDocument));
    expect(text).toContain('s3:PutObject');
    expect(text).not.toMatch(/secretsmanager:|\/items\/\*|\/(hooks|intake|uploads|device|mail|search|text|exports)\/|s3:DeleteObject/);
    const all = allServices().all.filter((e) => e.connector?.needs?.includes('browser'));
    const paths = all.map((e) => `/items/${e.about.id}/*`);
    expect(paths.length).toBeGreaterThan(0);
    for (const action of ['s3:GetObject', 's3:PutObject']) expect([...rights('CaptureBrowser', action).join().matchAll(/\/items\/[^"]*/g)].map((m) => m[0]), action).toEqual(paths);
    // Such a connection has nothing secret, and the program doesn't ask the secret store for it.
    for (const e of all) expect(needsNoKeys(e.connector!), e.about.id).toBe(true);
  });
  it('the browser can\'t ask which files there are, and nothing that a stranger sends lets the picture reader start anything', () => {
    expect(rights('CaptureBrowser', 's3:ListBucket')).toEqual([]);
    expect(rights('Capture', 's3:ListBucket').length).toBeGreaterThan(0);
    expect(rights('ReadText', 'lambda:InvokeFunction')).toEqual([]);
  });
  it('what only looks a connection up can change nothing in the table', () => {
    const at = (role: string) => ['Get', 'Put', 'Update', 'Delete'].filter((a) => rights(role, `dynamodb:${a}Item`).length);
    expect(at('Intake')).toEqual(['Get']);
    expect(rights('Intake', 'dynamodb:Query')).toEqual([]);
    expect(at('Capture')).toEqual(['Get', 'Put', 'Update', 'Delete']);
  });
  it('only the page makes new keys', () => {
    const makes = of('AWS::IAM::Policy').filter((p) => JSON.stringify(p.Properties.PolicyDocument).includes('secretsmanager:CreateSecret')).map((p) => p.id.replace(/Role.*/, ''));
    expect(makes).toEqual(['Api']);
  });
  it('the clock can find out how much the page\'s address sends out', () => {
    const site = of('AWS::SSM::Parameter').find((p) => p.Properties.Name === `/archive-suite/${options.name}/site`)!;
    expect(site.Properties.Value).toEqual({ Ref: of('AWS::CloudFront::Distribution')[0].id });
    for (const f of functions) {
      const clock = /-dispatch$/.test(f.Properties.FunctionName);
      expect(f.Properties.Environment.Variables.SITE_PARAM, f.id).toBe(clock ? site.Properties.Name : undefined);
      expect(rights(f.id.replace(/[0-9A-F]{8}$/, ''), 'ssm:GetParameter').some((r) => r.includes(`:parameter${site.Properties.Name}"`)), f.id).toBe(clock);
    }
  });
  it('the page can ask whether the notices reach the owner, and can\'t change who gets them', () => {
    expect(rights('Api', 'sns:ListSubscriptionsByTopic')).toHaveLength(1);
    expect(statements.flatMap((s) => list(s.Action)).filter((a) => /^sns:/.test(a) && a !== 'sns:Publish')).toEqual(['sns:ListSubscriptionsByTopic']);
    expect(JSON.stringify(stacks.core.Outputs.NoticesTopic.Value)).toContain(of('AWS::SNS::Topic')[0].id);
  });
  it('the API of the page knows whose the archive is, and no other function does', () => {
    const owner = `:parameter/archive-suite/${options.name}/owner"`;
    expect(rights('Api', 'ssm:GetParameter').some((r) => r.includes(owner))).toBe(true);
    for (const f of functions.filter((x) => !/-api$/.test(x.Properties.FunctionName))) {
      expect(f.Properties.Environment.Variables.OWNER_PARAM, f.id).toBeUndefined();
      expect(rights(f.id.replace(/[0-9A-F]{8}$/, ''), 'ssm:GetParameter').some((r) => r.includes(owner)), f.id).toBe(false);
    }
    expect(functions.find((x) => /-api$/.test(x.Properties.FunctionName))!.Properties.Environment.Variables.OWNER_PARAM).toBe(`/archive-suite/${options.name}/owner`);
    expect(statements.some((s) => list(s.Action).some((a) => /^ssm:(Put|Delete)/.test(a)))).toBe(false);
  });
  it('the owner hears of it when far more requests come than an archive needs', () => {
    const alarm = of('AWS::CloudWatch::Alarm').find((a) => a.id.startsWith('ManyRequests'))!;
    expect(alarm.Properties).toMatchObject({ Namespace: 'AWS/ApiGateway', MetricName: 'Count', Statistic: 'Sum', Period: 3600, EvaluationPeriods: 1, Threshold: 20_000, ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'notBreaching' });
    expect(alarm.Properties.Dimensions).toEqual([{ Name: 'ApiId', Value: { Ref: of('AWS::ApiGatewayV2::Api')[0].id } }]);
    // AWS counts each 512 KB as a request, so a few thousand large ones cost as much as many small ones.
    const large = of('AWS::CloudWatch::Alarm').find((a) => a.id.startsWith('ManyBytes'))!;
    expect(large.Properties).toMatchObject({ Namespace: 'AWS/ApiGateway', MetricName: 'DataProcessed', Statistic: 'Sum', Period: 3600, EvaluationPeriods: 1, Threshold: 10e9, ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'notBreaching' });
    expect(large.Properties.Threshold / 524_288).toBeLessThan(20_000);
    expect(large.Properties.Dimensions).toEqual(alarm.Properties.Dimensions);
    // The sum named in the notice is the least of it. It says too how far it can go.
    for (const a of [alarm, large]) expect(JSON.stringify(a.Properties.AlarmDescription)).toContain('up to about $1,000 a month');
  });

  it('every function has a time limit, its own role and a log that ends after a set time', () => {
    expect(functions).toHaveLength(options.mailDomain ? 10 : 9);
    const logs = of('AWS::Logs::LogGroup');
    const roles = new Set<string>();
    for (const f of functions) {
      expect(f.Properties.Timeout, f.id).toBeGreaterThan(0);
      expect(f.Properties.Timeout, f.id).toBeLessThanOrEqual(900);
      expect(f.Properties.MemorySize, f.id).toBeLessThanOrEqual(3008);
      expect(f.Properties.Runtime).toBe('nodejs24.x');
      const log = logs.find((l) => l.id === f.Properties.LoggingConfig.LogGroup.Ref)!;
      expect(log.Properties.LogGroupName).toBe(`/aws/lambda/${f.Properties.FunctionName}`);
      roles.add(JSON.stringify([f.stack, f.Properties.Role]));
    }
    for (const l of logs) expect(l.Properties.RetentionInDays, l.id).toBe(90);
    expect(roles.size).toBe(functions.length);
  });
  it('the functions that search have the disk that their copies of the index need', () => {
    // core/search/copies.ts keeps up to 8 GB of them and leaves 300 MB free. With less room it fetches the same files again and again.
    const disk = (name: string) => functions.find((f) => f.Properties.FunctionName === `archive-suite-${options.name}-${name}`)?.Properties.EphemeralStorage;
    for (const name of ['api', 'work']) expect(disk(name), name).toEqual({ Size: 10_240 });
  });
  it('no key and no e-mail address is in the settings of a function', () => {
    for (const f of functions) expect(JSON.stringify(f.Properties.Environment)).not.toMatch(/@|secret:|password/i);
  });

  it('the clock runs every minute and its silence is noticed', () => {
    expect(of('AWS::Events::Rule').map((r) => r.Properties.ScheduleExpression).filter(Boolean)).toEqual(['rate(1 minute)']);
    const alarms = of('AWS::CloudWatch::Alarm');
    expect(alarms).toHaveLength(options.mailDomain ? 5 : 4);
    for (const a of alarms) expect(a.Properties.AlarmActions).toHaveLength(1);
    expect(alarms.find((a) => a.id.startsWith('ClockStopped'))!.Properties.TreatMissingData).toBe('breaching');
  });

  it('the alarms have the right to reach the owner, and nobody else has one', () => {
    const [policy] = of('AWS::SNS::TopicPolicy');
    const allow = policy.Properties.PolicyDocument.Statement.filter((x: any) => x.Effect === 'Allow');
    expect(allow).toHaveLength(1);
    expect(allow[0]).toMatchObject({ Sid: 'Alarms', Action: 'sns:Publish', Principal: { Service: 'cloudwatch.amazonaws.com' }, Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } } });
    expect(JSON.stringify(allow[0].Condition.ArnLike['aws:SourceArn'])).toContain(`:cloudwatch:${options.region}:`);
    expect(JSON.stringify(allow[0].Condition.ArnLike['aws:SourceArn'])).toContain(':alarm:*');
    expect(policy.Properties.PolicyDocument.Statement).toContainEqual(expect.objectContaining({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }));
    for (const a of of('AWS::CloudWatch::Alarm')) expect(a.Properties.AlarmActions).toEqual([{ 'Fn::ImportValue': expect.stringContaining('Notices') }].slice(0, a.stack === 'core' ? 0 : 1));
  });
  it.skipIf(!options.mailDomain)('a journal e-mail that could not be stored comes again by itself, and none is deleted unread', () => {
    const left = of('AWS::SQS::Queue').find((q) => q.id.startsWith('MailLeft'))!;
    expect(left.Properties).toMatchObject({ VisibilityTimeout: 1800, MessageRetentionPeriod: 14 * 86_400 });
    const source = of('AWS::Lambda::EventSourceMapping').find((m) => JSON.stringify(m.Properties.EventSourceArn).includes(left.id))!;
    expect(source.Properties.BatchSize).toBe(1);
    expect(JSON.stringify(source.Properties.FunctionName)).toMatch(/"Mail[0-9A-F]{8}"/);
    const mail = functions.find((x) => /-mail$/.test(x.Properties.FunctionName))!;
    expect(left.Properties.VisibilityTimeout).toBeGreaterThanOrEqual(mail.Properties.Timeout);
    const config = of('AWS::Lambda::EventInvokeConfig').find((x) => x.Properties.DestinationConfig?.OnFailure)!.Properties;
    expect(config).toMatchObject({ MaximumRetryAttempts: 2 });
    expect(JSON.stringify(config.DestinationConfig.OnFailure)).toContain(left.id);
    const alarm = of('AWS::CloudWatch::Alarm').find((a) => a.id.startsWith('MailLeftAlarm'))!;
    // The age of the oldest message leaves out one that came back three times, so the alarm counts what waits and what is being tried.
    expect(alarm.Properties).toMatchObject({ Threshold: 1, EvaluationPeriods: 12, ComparisonOperator: 'GreaterThanOrEqualToThreshold', TreatMissingData: 'notBreaching' });
    expect(alarm.Properties.MetricName).toBeUndefined();
    const measured = (alarm.Properties.Metrics as any[]).filter((m) => m.MetricStat);
    expect(measured.map((m) => [m.Id, m.MetricStat.Metric.MetricName, m.MetricStat.Period, m.MetricStat.Stat]).sort()).toEqual([['tried', 'ApproximateNumberOfMessagesNotVisible', 300, 'Maximum'], ['waiting', 'ApproximateNumberOfMessagesVisible', 300, 'Maximum']]);
    for (const m of measured) expect(JSON.stringify(m.MetricStat.Metric.Dimensions)).toContain(left.id);
    expect(alarm.Properties.Metrics.find((m: any) => m.Expression)).toMatchObject({ Expression: 'waiting + tried' });
    // Mail that keeps its reader busy can't use up the functions of the account.
    expect(source.Properties.ScalingConfig).toEqual({ MaximumConcurrency: 2 });
    // Mail for an address nobody has is put aside. The function can't delete anything but what it has stored.
    expect(rights('Mail', 's3:PutObject').some((r) => /\/mail-unknown\/\*/.test(r))).toBe(true);
    expect(rights('Mail', 's3:DeleteObject')).toHaveLength(1);
    expect(rights('Mail', 's3:DeleteObject')[0]).toMatch(/\/mail\/\*/);
    expect(buckets.find((b) => b.id.startsWith('Intake'))!.Properties.LifecycleConfiguration.Rules).toContainEqual(expect.objectContaining({ Prefix: 'mail-unknown/', ExpirationInDays: 30 }));
    expect(of('AWS::SES::ReceiptRule')[0].Properties.Rule.TlsPolicy).toBe('Require');
  });

  it('the sign-in needs an authenticator app and nobody can sign up', () => {
    const [pool] = of('AWS::Cognito::UserPool');
    expect(pool.Properties).toMatchObject({ MfaConfiguration: 'ON', EnabledMfas: ['SOFTWARE_TOKEN_MFA'], AdminCreateUserConfig: { AllowAdminCreateUserOnly: true } });
    expect(of('AWS::Cognito::UserPoolClient')[0].Properties).toMatchObject({ ExplicitAuthFlows: ['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'], PreventUserExistenceErrors: 'ENABLED', GenerateSecret: false });
    expect(of('AWS::Cognito::UserPoolUser')).toHaveLength(1);
    expect(of('AWS::Cognito::UserPoolUser')[0].Properties.Username).toBe('owner@example.com');
  });
  it('nobody changes the e-mail address of the sign-in: with a token of half an hour somebody could take it over for good', () => {
    expect(of('AWS::Cognito::UserPool')[0].Properties.Schema).toEqual([{ Name: 'email', Required: true, Mutable: false }]);
  });
  it('a token is checked twice, against the same sign-in: by the gateway, and by the function of the page', () => {
    const [authorizer] = of('AWS::ApiGatewayV2::Authorizer');
    expect(of('AWS::ApiGatewayV2::Authorizer')).toHaveLength(1);
    expect(authorizer.Properties).toMatchObject({ AuthorizerType: 'JWT', IdentitySource: ['$request.header.Authorization'] });
    const { Issuer, Audience } = authorizer.Properties.JwtConfiguration;
    expect(JSON.stringify(Issuer)).toMatch(new RegExp(`^.*https://cognito-idp\\.${options.region}\\.amazonaws\\.com/`));
    expect(Audience).toHaveLength(1);
    const env = functions.find((f) => f.id.startsWith('Api') && f.Properties.Handler === 'index.handler' && /-api$/.test(f.Properties.FunctionName))!.Properties.Environment.Variables;
    expect(env.SIGN_IN_ISSUER).toEqual(Issuer);
    expect(env.SIGN_IN_CLIENT).toEqual(Audience[0]);
    // Tokens are short-lived, and one that was taken back stops working.
    expect(of('AWS::Cognito::UserPoolClient')[0].Properties).toMatchObject({ AccessTokenValidity: 30, IdTokenValidity: 30, RefreshTokenValidity: 720, TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'minutes' }, EnableTokenRevocation: true });
    // Every address of the page's API goes through this check; no second function stands behind it.
    const guarded = of('AWS::ApiGatewayV2::Route').filter((r) => r.Properties.AuthorizationType === 'JWT');
    expect(guarded.map((r) => r.Properties.AuthorizerId)).toEqual([{ Ref: authorizer.id }]);
  });
  it('the API lets nobody in without a sign-in, but for the addresses that check a signature', () => {
    const routes = Object.fromEntries(of('AWS::ApiGatewayV2::Route').map((r) => [r.Properties.RouteKey, r.Properties.AuthorizationType]));
    expect(routes).toEqual({ 'ANY /api/{proxy+}': 'JWT', 'GET /api/health': 'NONE', 'GET /signin/return': 'NONE', 'ANY /hook/{proxy+}': 'NONE', 'ANY /device/{proxy+}': 'NONE' });
    const [stage] = of('AWS::ApiGatewayV2::Stage');
    expect(stage.Properties.DefaultRouteSettings).toEqual({ ThrottlingBurstLimit: 100, ThrottlingRateLimit: 50 });
    // A flood on an address without a sign-in runs into its own, lower limit and leaves the owner's page alone.
    const open = (rate: number) => ({ ThrottlingRateLimit: rate, ThrottlingBurstLimit: rate * 2 });
    expect(stage.Properties.RouteSettings).toEqual({ 'GET /api/health': open(5), 'GET /signin/return': open(5), 'ANY /hook/{proxy+}': open(20), 'ANY /device/{proxy+}': open(20) });
    expect(Object.keys(stage.Properties.RouteSettings).sort()).toEqual(Object.keys(routes).filter((k) => routes[k] === 'NONE').sort());
    const openRoutes = of('AWS::ApiGatewayV2::Route').filter((r) => r.Properties.AuthorizationType === 'NONE').map((r) => r.id);
    for (const id of openRoutes) expect(list(stage.DependsOn as string[]), 'the stage is made after the routes it names').toContain(id);
    expect(stage.Properties.AccessLogSettings.Format).not.toMatch(/path|query|header|sourceIp/i);
  });
  it('the page is only reached with TLS and the strict headers', () => {
    const d = of('AWS::CloudFront::Distribution')[0].Properties.DistributionConfig;
    expect(d.DefaultCacheBehavior.ViewerProtocolPolicy).toBe('redirect-to-https');
    expect(d.CacheBehaviors.map((b: any) => b.PathPattern)).toEqual(['/api/*', '/hook/*', '/device/*', '/signin/return']);
    for (const b of d.CacheBehaviors) expect(b.ViewerProtocolPolicy).toBe('https-only');
    const policies = of('AWS::CloudFront::ResponseHeadersPolicy');
    const policyOf = (b: any) => policies.find((p) => p.id === b.ResponseHeadersPolicyId?.Ref)?.Properties.ResponseHeadersPolicyConfig;
    const csp = JSON.stringify(policyOf(d.DefaultCacheBehavior));
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('cognito-idp.');
    expect(csp).not.toContain('unsafe-eval');
    // The API and the doors answer with data: every such answer carries the headers too, and runs nothing in a browser.
    for (const b of [d.DefaultCacheBehavior, ...d.CacheBehaviors]) {
      expect(policyOf(b)?.SecurityHeadersConfig, b.PathPattern ?? 'the page').toMatchObject({
        ContentTypeOptions: { Override: true },
        FrameOptions: { FrameOption: 'DENY', Override: true },
        ReferrerPolicy: { ReferrerPolicy: 'no-referrer', Override: true },
        StrictTransportSecurity: { AccessControlMaxAgeSec: 31536000, IncludeSubdomains: true, Override: true },
      });
    }
    for (const b of d.CacheBehaviors) expect(policyOf(b).SecurityHeadersConfig.ContentSecurityPolicy, b.PathPattern).toEqual({ ContentSecurityPolicy: "default-src 'none'; frame-ancestors 'none'", Override: true });
  });

  it('carries the tags, and nothing that costs money all day', () => {
    for (const b of [...buckets, ...functions, ...of('AWS::DynamoDB::Table')]) expect(b.Properties.Tags, b.id).toContainEqual({ Key: 'Project', Value: 'ArchiveSuite' });
    expect(all.filter((r) => /NatGateway|::VPC$|::Instance$|::DBInstance|::DBCluster|LoadBalancer|ECS::|OpenSearch|ProvisionedConcurrency|::KMS::Key$/.test(r.Type)).map((r) => r.id)).toEqual([]);
    expect(of('AWS::DynamoDB::Table')[0].Properties).toMatchObject({ BillingMode: 'PAY_PER_REQUEST', DeletionProtectionEnabled: true, TimeToLiveSpecification: { AttributeName: 'expires', Enabled: true }, PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } });
    expect(of('AWS::Transfer::Server')).toHaveLength(options.sftp ? 1 : 0);
  });
  it('makes no helper functions of its own', () => {
    expect(all.filter((r) => /^Custom::|CloudFormation::CustomResource/.test(r.Type)).map((r) => r.Type)).toEqual([]);
  });
  it('names no account and no other region', () => {
    expect(text).not.toMatch(/\b\d{12}\b/);
    // The one other region is where AWS keeps the numbers of CloudFront, whatever region the archive is in.
    const numbers = '{"StringEquals":{"aws:RequestedRegion":"us-east-1"}}';
    expect(text.split(numbers)).toHaveLength(2);
    const regions = new Set(text.replace(numbers, '').match(/\b(us|eu|ap|ca|sa|me|af|il|mx)-[a-z]+-\d\b/g));
    expect([...regions].filter((r) => r !== options.region)).toEqual([]);
  });
});

describe('the choices', () => {
  it('two archives never share a name', () => {
    const names = (o: Options) => build(o).all.filter((r) => r.Type !== 'AWS::ApiGatewayV2::Authorizer' /* a name inside one API */).flatMap((r) => [r.Properties?.FunctionName, r.Properties?.LogGroupName, r.Properties?.Name, r.Properties?.UserPoolName].filter((x) => typeof x === 'string'));
    const a = new Set(names(plain));
    expect(a.size).toBeGreaterThan(15);
    expect(names({ ...plain, name: 'other' }).filter((n) => a.has(n))).toEqual([]);
  });
  it('the same name in two regions never shares a name that is one for the whole account', () => {
    /** CloudFront and IAM know no regions; whatever has a name of its own there. */
    const global = (o: Options) =>
      build(o)
        .all.filter((r) => /^AWS::(CloudFront|IAM)::/.test(r.Type))
        .flatMap((r) => [r.Properties.Name, r.Properties.RoleName, r.Properties.ResponseHeadersPolicyConfig?.Name, r.Properties.OriginAccessControlConfig?.Name].filter((x) => typeof x === 'string'));
    const here = global(plain);
    expect(here).toHaveLength(4);
    const there = global({ ...plain, region: 'eu-west-1' });
    expect(there).toHaveLength(4);
    expect(there.filter((n) => here.includes(n))).toEqual([]);
    // CloudFront takes 64 characters at the most, also with the longest name in the longest region.
    for (const n of global({ ...plain, name: 'a2345678901234567890', region: 'ap-southeast-1' })) expect(n.length, n).toBeLessThanOrEqual(64);
  });
  it('a mail domain that Amazon SES knew before is used and not made', () => {
    const { of, stacks } = build({ ...everything, mailDomainThere: true });
    expect(of('AWS::SES::EmailIdentity')).toHaveLength(0);
    expect(JSON.stringify(stacks.intake.Outputs.MailRecords)).not.toContain('CNAME');
    expect(build(everything).of('AWS::SES::EmailIdentity')).toHaveLength(1);
  });
  it('an archive bucket of an earlier setup is used again and not made', () => {
    const { of, stacks } = build({ ...plain, archiveBucket: 'my-old-archive' });
    expect(of('AWS::S3::Bucket')).toHaveLength(3);
    expect(stacks.storage.Outputs.ArchiveBucket.Value).toBe('my-old-archive');
    expect(stacks.storage.Outputs.ArchiveBucketFrom.Value).toBe('an earlier setup');
    expect(JSON.stringify(stacks.capture)).toContain('my-old-archive/items/*');
  });
  it('mail goes into the set of rules that is active already', () => {
    expect(build(everything).of('AWS::SES::ReceiptRuleSet')).toHaveLength(1);
    const { of } = build({ ...everything, mailRuleSet: 'mine' });
    expect(of('AWS::SES::ReceiptRuleSet')).toHaveLength(0);
    expect(of('AWS::SES::ReceiptRule')[0].Properties.RuleSetName).toBe('mine');
  });
  it('an SFTP user reaches one folder', () => {
    const { of } = build(everything);
    expect(of('AWS::Transfer::User')[0].Properties).toMatchObject({ HomeDirectoryType: 'LOGICAL', UserName: 'export' });
    expect(JSON.stringify(of('AWS::Transfer::User')[0].Properties.HomeDirectoryMappings)).toContain('/intake/abcdefghjk');
  });
  it('hold nothing that tells the makers of the CDK who uses it, also when the command asks for it', () => {
    const s = makeSuite(plain, { functions: folder, app: { context: { 'aws:cdk:version-reporting': true } } });
    const types = Object.values(s.app.synth().stacks).flatMap((t) => Object.values((t.template as { Resources: Record<string, Resource> }).Resources).map((r) => r.Type));
    expect(types).not.toContain('AWS::CDK::Metadata');
    expect(types.length).toBeGreaterThan(50);
  });
  it('wrong choices are told in plain words before anything is built', () => {
    expect(wrongOptions(plain)).toEqual([]);
    expect(wrongOptions({ ...plain, name: 'My Archive', region: 'Frankfurt', email: 'nobody', mailDomain: 'nodots', archiveBucket: 'A', budget: 0.2, sftp: [{ name: 'x', connection: 'y', publicKey: 'z' }] })).toHaveLength(9);
    expect(() => makeSuite({ ...plain, name: '1' }, { functions: folder })).toThrow('short name');
    for (const budget of [0, 1, 25, undefined]) expect(wrongOptions({ ...plain, budget })).toEqual([]);
  });
});
