/** The questions of the setup and the removal to AWS, with a made-up AWS that answers as the real one is documented to. */
import { BudgetsClient, CreateBudgetCommand, DescribeBudgetCommand, DescribeSubscribersForNotificationCommand } from '@aws-sdk/client-budgets';
import { CognitoIdentityProviderClient, ListUsersCommand } from '@aws-sdk/client-cognito-identity-provider';
import { DescribeTableCommand, DynamoDBClient, UpdateTableCommand } from '@aws-sdk/client-dynamodb';
import { DeleteObjectsCommand, ListMultipartUploadsCommand, ListObjectsV2Command, ListObjectVersionsCommand, S3Client } from '@aws-sdk/client-s3';
import { ListSubscriptionsByTopicCommand, SNSClient, SubscribeCommand, UnsubscribeCommand } from '@aws-sdk/client-sns';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, describe, expect, it } from 'vitest';
import { AwsCloud } from '../lib/cloud.js';

const s3 = mockClient(S3Client);
const db = mockClient(DynamoDBClient);
const budgets = mockClient(BudgetsClient);
const people = mockClient(CognitoIdentityProviderClient);
const sns = mockClient(SNSClient);
afterEach(() => [s3, db, budgets, people, sns].forEach((m) => m.reset()));
const gone = (name: string) => Object.assign(new Error('It is not there.'), { name });
const cloud = () => new AwsCloud('us-east-1');

describe('a removal that broke off in the last stack', () => {
  it('takes a bucket that is gone for an empty one', async () => {
    s3.on(ListObjectsV2Command).rejects(gone('NoSuchBucket')).on(ListMultipartUploadsCommand).rejects(gone('NoSuchBucket'));
    expect(await cloud().count('the-intake', 'mail/')).toBe(0);
    await cloud().empty('the-intake');
    // Gone between the files and the uploads that never became one.
    s3.on(ListObjectsV2Command).resolves({});
    await cloud().empty('the-intake');
    // Anything else is no "empty".
    s3.on(ListObjectsV2Command).rejects(gone('AccessDenied'));
    await expect(cloud().count('the-intake', 'mail/')).rejects.toMatchObject({ name: 'AccessDenied' });
    await expect(cloud().empty('the-intake')).rejects.toMatchObject({ name: 'AccessDenied' });
  });
  it('asks nothing of a table that is gone, that is going, or that isn\'t protected any more', async () => {
    db.on(DescribeTableCommand).rejects(gone('ResourceNotFoundException'));
    await cloud().unprotect('the-table');
    db.on(DescribeTableCommand).resolves({ Table: { TableStatus: 'DELETING', DeletionProtectionEnabled: true } });
    await cloud().unprotect('the-table');
    db.on(DescribeTableCommand).resolves({ Table: { TableStatus: 'ACTIVE', DeletionProtectionEnabled: false } });
    await cloud().unprotect('the-table');
    expect(db.commandCalls(UpdateTableCommand)).toHaveLength(0);
    db.on(DescribeTableCommand).resolves({ Table: { TableStatus: 'ACTIVE', DeletionProtectionEnabled: true } });
    await cloud().unprotect('the-table');
    expect(db.commandCalls(UpdateTableCommand)[0].args[0].input).toEqual({ TableName: 'the-table', DeletionProtectionEnabled: false });
    db.on(DescribeTableCommand).rejects(gone('AccessDeniedException'));
    await expect(cloud().unprotect('the-table')).rejects.toMatchObject({ name: 'AccessDeniedException' });
  });
});

describe('deleting a folder for good', () => {
  it('takes every version and every mark of a deletion, page after page, and says when AWS keeps one', async () => {
    s3.on(ListObjectVersionsCommand).resolves({ Versions: [{ Key: 'items/a/1', VersionId: 'v2' }, { Key: 'items/a/1', VersionId: 'v1' }], IsTruncated: true, NextKeyMarker: 'items/a/1', NextVersionIdMarker: 'v1' })
      .on(ListObjectVersionsCommand, { KeyMarker: 'items/a/1', VersionIdMarker: 'v1' }).resolves({ DeleteMarkers: [{ Key: 'items/a/2', VersionId: 'v3' }] });
    s3.on(DeleteObjectsCommand).resolves({});
    expect(await cloud().versions('the-archive', 'items/a/')).toBe(3);
    await cloud().dropVersions('the-archive', 'items/a/');
    expect(s3.commandCalls(DeleteObjectsCommand).flatMap((c) => c.args[0].input.Delete!.Objects)).toEqual([{ Key: 'items/a/1', VersionId: 'v2' }, { Key: 'items/a/1', VersionId: 'v1' }, { Key: 'items/a/2', VersionId: 'v3' }]);
    expect(s3.commandCalls(ListObjectVersionsCommand).every((c) => c.args[0].input.Prefix === 'items/a/')).toBe(true);
    s3.on(DeleteObjectsCommand).resolves({ Errors: [{ Key: 'items/a/1', Code: 'AccessDenied' }] });
    await expect(cloud().dropVersions('the-archive', 'items/a/')).rejects.toThrow('AccessDenied');
  });
});

describe('what the setup and the removal are told', () => {
  it('counts the mails that wait, without the file that Amazon SES puts there when the rule is made', async () => {
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'mail/AMAZON_SES_SETUP_NOTIFICATION' }] });
    expect(await cloud().count('the-intake', 'mail/')).toBe(0);
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'mail/' }, { Key: 'mail/AMAZON_SES_SETUP_NOTIFICATION' }, { Key: 'mail/o3vrnil0e2ic28trm7dfhrc2v0clambda4nbp0g1' }] });
    expect(await cloud().count('the-intake', 'mail/')).toBe(1);
    // Only this one name in this one place: a file of a connection may be called anything.
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'intake/abcdefghjk/AMAZON_SES_SETUP_NOTIFICATION' }] });
    expect(await cloud().count('the-intake', 'intake/')).toBe(1);
  });
  it('knows who gets the notice about costs', async () => {
    budgets.on(DescribeBudgetCommand).rejects(gone('NotFoundException'));
    expect(await cloud().budget('111111111111', 'costs')).toBeUndefined();
    budgets.on(DescribeBudgetCommand).resolves({ Budget: { BudgetName: 'costs', BudgetType: 'COST', TimeUnit: 'MONTHLY', BudgetLimit: { Amount: '25.0', Unit: 'USD' } } });
    budgets.on(DescribeSubscribersForNotificationCommand).resolves({ Subscribers: [{ SubscriptionType: 'EMAIL', Address: 'Me@example.com' }, { SubscriptionType: 'EMAIL', Address: 'too@example.com' }] });
    expect(await cloud().budget('111111111111', 'costs')).toEqual({ dollars: 25, emails: ['me@example.com', 'too@example.com'] });
    // It asks for exactly the notices that it makes.
    await cloud().setBudget('111111111111', 'costs', 25, 'me@example.com');
    // What AWS's credits pay counts too. Otherwise a new customer hears of high costs only when the credits are used up.
    expect(budgets.commandCalls(CreateBudgetCommand)[0].args[0].input.Budget!.CostTypes).toEqual({ IncludeCredit: false });
    const made = budgets.commandCalls(CreateBudgetCommand)[0].args[0].input.NotificationsWithSubscribers!.map((n) => n.Notification);
    expect(budgets.commandCalls(DescribeSubscribersForNotificationCommand).map((c) => c.args[0].input.Notification)).toEqual(made);
    // Somebody who gets only one of the two doesn't get "the notice", whichever it is.
    const to = (...all: string[]) => ({ Subscribers: all.map((Address) => ({ SubscriptionType: 'EMAIL' as const, Address })) });
    for (const [one, other] of [[made[0], made[1]], [made[1], made[0]]]) {
      budgets.on(DescribeSubscribersForNotificationCommand, { Notification: one }).resolves(to('me@example.com', 'too@example.com'));
      budgets.on(DescribeSubscribersForNotificationCommand, { Notification: other }).rejects(gone('NotFoundException'));
      expect((await cloud().budget('111111111111', 'costs'))!.emails).toEqual([]);
      budgets.on(DescribeSubscribersForNotificationCommand, { Notification: other }).resolves(to('too@example.com'));
      expect((await cloud().budget('111111111111', 'costs'))!.emails).toEqual(['too@example.com']);
    }
  });
  it('knows who gets the notices, who was only asked, and who ended them', async () => {
    const one = (Endpoint: string, SubscriptionArn: string, Protocol = 'email') => ({ Endpoint, SubscriptionArn, Protocol, TopicArn: 'topic', Owner: '111111111111' });
    sns.on(ListSubscriptionsByTopicCommand).resolves({ Subscriptions: [one('Me@example.com', 'PendingConfirmation'), one('ended@example.com', 'Deleted'), one('arn:aws:sqs:us-east-1:111111111111:q', 'arn:aws:sns:us-east-1:111111111111:t:1', 'sqs')], NextToken: 'more' });
    sns.on(ListSubscriptionsByTopicCommand, { TopicArn: 'topic', NextToken: 'more' }).resolves({ Subscriptions: [one('on@example.com', 'arn:aws:sns:us-east-1:111111111111:t:2')] });
    expect(await cloud().subscribers('topic')).toEqual([{ email: 'me@example.com', state: 'waits' }, { email: 'ended@example.com', state: 'off' }, { email: 'on@example.com', state: 'on', arn: 'arn:aws:sns:us-east-1:111111111111:t:2' }]);
    await cloud().subscribe('topic', 'me@example.com');
    expect(sns.commandCalls(SubscribeCommand)[0].args[0].input).toEqual({ TopicArn: 'topic', Protocol: 'email', Endpoint: 'me@example.com' });
    await cloud().unsubscribe('arn:2');
    expect(sns.commandCalls(UnsubscribeCommand)[0].args[0].input).toEqual({ SubscriptionArn: 'arn:2' });
  });
  it('knows who has only the first password', async () => {
    const user = (sub: string, email: string, UserStatus: 'FORCE_CHANGE_PASSWORD' | 'CONFIRMED') => ({ Username: sub, UserStatus, Attributes: [{ Name: 'sub', Value: sub }, { Name: 'email', Value: email }] });
    people.on(ListUsersCommand).resolves({ Users: [user('1', 'New@example.com', 'FORCE_CHANGE_PASSWORD'), user('2', 'me@example.com', 'CONFIRMED')] });
    expect(await cloud().people('pool')).toEqual([{ id: '1', name: '1', email: 'new@example.com', waits: true }, { id: '2', name: '2', email: 'me@example.com', waits: false }]);
  });
});
