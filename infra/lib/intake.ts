import { CfnOutput, Duration, Fn, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import { CfnPermission } from 'aws-cdk-lib/aws-lambda';
import { SqsDestination } from 'aws-cdk-lib/aws-lambda-destinations';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as transfer from 'aws-cdk-lib/aws-transfer';
import type { Construct } from 'constructs';
import { makeFunction, type Shared } from './function.js';
import { names } from './options.js';

/** Files and journal e-mail that come in by themselves. */
export class IntakeStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps & { readonly shared: Shared }) {
    super(scope, id, props);
    const { shared } = props;
    const { options, storage } = shared;

    // A file in intake/<connection>/ has its connection looked at now. While that connection is at work the message comes back
    // every five minutes, for four hours. A message that runs out loses nothing: the clock looks at every connection anyway.
    const arrived = new sqs.Queue(this, 'Arrived', { encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true, retentionPeriod: Duration.hours(4), visibilityTimeout: Duration.minutes(5) });
    new events.Rule(this, 'FileArrived', {
      description: 'Archive Suite: a file arrived in the intake bucket',
      eventPattern: { source: ['aws.s3'], detailType: ['Object Created'], detail: { bucket: { name: [storage.intake.bucketName] }, object: { key: [{ prefix: 'intake/' }] } } },
      targets: [new targets.SqsQueue(arrived)],
    });
    const intake = makeFunction(this, 'intake', shared, { memory: 512, timeout: Duration.seconds(50), rights: { table: 'read', start: ['capture'] } });
    arrived.grantConsumeMessages(intake);
    intake.addEventSource(new SqsEventSource(arrived, { batchSize: 10, reportBatchItemFailures: true, maxConcurrency: 2 }));

    if (options.mailDomain) this.mail(shared, options.mailDomain);
    if (options.sftp?.length) this.sftp(shared);
  }

  /** Every connection has an address of its own at the owner's domain: <mailbox>@archive.example.com. */
  private mail(shared: Shared, domain: string): void {
    const { options, storage, core } = shared;
    // A mail the function couldn't store in three tries waits here and is tried again every half hour, for 14 days.
    const lost = new sqs.Queue(this, 'MailLeft', { encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true, retentionPeriod: Duration.days(14), visibilityTimeout: Duration.minutes(30) });
    const mail = makeFunction(this, 'mail', shared, {
      memory: 1024,
      timeout: Duration.minutes(5),
      // mail-unknown: mail for an address that no connection has is put aside, not deleted.
      rights: { archive: { read: ['items'], write: ['items'] }, intake: { read: ['mail'], write: ['mail-unknown'], remove: ['mail'] }, secrets: { read: ['connection'] }, start: ['index'], notify: true },
    });
    mail.configureAsyncInvoke({ retryAttempts: 2, maxEventAge: Duration.hours(6), onFailure: new SqsDestination(lost) });
    // Two at a time at most: mail that keeps its reader busy must not use up the functions of a new account.
    mail.addEventSource(new SqsEventSource(lost, { batchSize: 1, maxConcurrency: 2 }));
    // How many wait, not how old they are: AWS leaves a message that came back three times out of the age of the oldest one.
    const each = { period: Duration.minutes(5), statistic: 'Maximum' };
    new cloudwatch.Alarm(this, 'MailLeftAlarm', {
      alarmDescription: 'Archive Suite: a journal e-mail could not be stored for an hour. It lies in the intake bucket under mail/ and is tried again every half hour, for 14 days. The log of the function "mail" says why.',
      metric: new cloudwatch.MathExpression({
        expression: 'waiting + tried',
        label: 'Journal e-mails that are not stored',
        period: each.period,
        usingMetrics: { waiting: lost.metricApproximateNumberOfMessagesVisible(each), tried: lost.metricApproximateNumberOfMessagesNotVisible(each) },
      }),
      threshold: 1,
      evaluationPeriods: 12,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new SnsAction(core.topic));

    // A domain that Amazon SES knew before belongs to the owner's other mail: it is used as it is, and stays when this goes.
    const identity = options.mailDomainThere ? undefined : new ses.CfnEmailIdentity(this, 'MailDomain', { emailIdentity: domain });
    // An account has one active set of rules. If there is one already, the rule joins it; else `npm run setup` switches this one on.
    const ruleSet = options.mailRuleSet ?? new ses.CfnReceiptRuleSet(this, 'Rules', { ruleSetName: names(options).mailRules }).ref;
    const allowed = new CfnPermission(this, 'MailMayStart', { action: 'lambda:InvokeFunction', functionName: mail.functionName, principal: 'ses.amazonaws.com', sourceAccount: this.account });
    const rule = new ses.CfnReceiptRule(this, 'Rule', {
      ruleSetName: ruleSet,
      rule: {
        name: names(options).mailRule,
        enabled: true,
        recipients: [domain],
        scanEnabled: true,
        tlsPolicy: 'Require',
        actions: [{ s3Action: { bucketName: storage.intake.bucketName, objectKeyPrefix: 'mail/' } }, { lambdaAction: { functionArn: mail.functionArn, invocationType: 'Event' } }],
      },
    });
    rule.node.addDependency(allowed, ...(identity ? [identity] : []));
    new CfnOutput(this, 'MailRecords', {
      description: 'Records to add where the domain is managed',
      value: Fn.join('\n', [
        `${domain} MX 10 inbound-smtp.${this.region}.${this.urlSuffix}`,
        ...(identity
          ? [
              [identity.attrDkimDnsTokenName1, identity.attrDkimDnsTokenValue1],
              [identity.attrDkimDnsTokenName2, identity.attrDkimDnsTokenValue2],
              [identity.attrDkimDnsTokenName3, identity.attrDkimDnsTokenValue3],
            ].map(([k, v]) => `${k} CNAME ${v}`)
          : []),
      ]),
    });
    new CfnOutput(this, 'MailRuleSet', { value: ruleSet });
  }

  /** Each user reaches one folder of the intake bucket and nothing else. */
  private sftp(shared: Shared): void {
    const { options, storage } = shared;
    const server = new transfer.CfnServer(this, 'Sftp', { protocols: ['SFTP'], endpointType: 'PUBLIC', identityProviderType: 'SERVICE_MANAGED', securityPolicyName: 'TransferSecurityPolicy-2025-03' });
    for (const u of options.sftp!) {
      const folder = `intake/${u.connection}`;
      const role = new iam.Role(this, `SftpRole-${u.name}`, { assumedBy: new iam.ServicePrincipal('transfer.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': this.account } } }), description: `Archive Suite: SFTP user ${u.name}` });
      role.addToPolicy(new iam.PolicyStatement({ sid: 'List', actions: ['s3:ListBucket'], resources: [storage.intake.bucketArn], conditions: { StringLike: { 's3:prefix': [`${folder}/*`, folder] } } }));
      role.addToPolicy(new iam.PolicyStatement({ sid: 'Put', actions: ['s3:PutObject'], resources: [storage.intake.arnForObjects(`${folder}/*`)] }));
      new transfer.CfnUser(this, `SftpUser-${u.name}`, { serverId: server.attrServerId, userName: u.name, role: role.roleArn, homeDirectoryType: 'LOGICAL', homeDirectoryMappings: [{ entry: '/', target: `/${storage.intake.bucketName}/${folder}` }], sshPublicKeys: [u.publicKey] });
    }
    new CfnOutput(this, 'SftpAddress', { value: `${server.attrServerId}.server.transfer.${this.region}.${this.urlSuffix}`, description: 'AWS bills this server by the hour, also when nothing arrives.' });
  }
}
