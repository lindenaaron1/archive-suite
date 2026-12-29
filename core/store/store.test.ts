/**
 * The same checks for every store: memory, the local folder, and the AWS code. The AWS code runs against stand-ins on this
 * computer (DynamoDB Local, LocalStack and S3Mock), if `npm run test:stores` started them; it never talks to AWS.
 */
import { mkdtempSync, readFileSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { CreateBucketCommand, GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { CreateSecretCommand, DeleteSecretCommand, GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { ListSubscriptionsByTopicCommand, PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { DeleteCommand, DynamoDBDocumentClient, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, describe, expect, it } from 'vitest';
import { randomId, sha256 } from '../ids.js';
import { DynamoTable, LambdaStarter, ManagedSecrets, S3Files, SnsNotifier } from './aws.js';
import { disposition } from './file-name.js';
import { LocalFiles, LocalLinks, LocalSecrets, LocalTable } from './local.js';
import { collect, MemoryFiles, MemoryTable } from './memory.js';
import { FileChanged, type Files, type Table } from './types.js';

const folder = mkdtempSync(path.join(tmpdir(), 'archive-store-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const links = new LocalLinks(() => 'http://127.0.0.1:4630');
const fake = { region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } };
const s3At = process.env.TEST_S3;
/** LocalStack removes a file whatever the condition says. S3Mock keeps to the condition, but doesn't check who signed an address. */
const s3WithConditionsAt = process.env.TEST_S3_CONDITIONS ?? s3At;
const dbAt = process.env.TEST_DYNAMODB;

const fileStores: Array<[string, () => Promise<Files>]> = [
  ['memory', async () => new MemoryFiles()],
  ['folder', async () => new LocalFiles(path.join(folder, randomId(6)), 'archive', links)],
];
const s3Store = async (endpoint: string): Promise<Files> => {
  const s3 = new S3Client({ ...fake, endpoint, forcePathStyle: true, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
  const Bucket = `test-${randomId(10)}`;
  await s3.send(new CreateBucketCommand({ Bucket }));
  return new S3Files(s3, Bucket);
};
if (s3At) fileStores.push(['S3', () => s3Store(s3At)]);

const text = async (f: Files, key: string, range?: { from: number; to: number }) => Buffer.from(await collect(await f.stream(key, range))).toString();
const pieces = (data: Uint8Array, size: number) => (async function* () { for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size); })();

describe.each(fileStores)('files in %s', (name, make) => {
  it('stores, reads and lists', async () => {
    const f = await make();
    expect(await f.put('a/b/one.txt', Buffer.from('hello'), { type: 'text/plain', onlyNew: true })).toEqual({ written: true, sha256: sha256('hello'), size: 5 });
    expect(await f.head('a/b/one.txt')).toMatchObject({ size: 5, type: 'text/plain' });
    expect(Buffer.from((await f.read('a/b/one.txt'))!).toString()).toBe('hello');
    expect(await text(f, 'a/b/one.txt', { from: 1, to: 3 })).toBe('el');
    expect(await text(f, 'a/b/one.txt', { from: 1, to: 1 })).toBe('');
    expect(await f.head('a/b')).toBeUndefined();
    expect(await f.head('a/b/none')).toBeUndefined();
    expect(await f.read('none')).toBeUndefined();
    await expect(f.stream('none')).rejects.toThrow();
    for (const k of ['a/b/two.txt', 'a/bc.txt', 'z.txt']) await f.put(k, Buffer.from(k), { type: 'text/plain' });
    expect((await f.list('a/b')).files.map((x) => x.key)).toEqual(['a/b/one.txt', 'a/b/two.txt', 'a/bc.txt']);
    const page = await f.list('', { limit: 2 });
    expect(page.files.map((x) => x.key)).toEqual(['a/b/one.txt', 'a/b/two.txt']);
    expect((await f.list('', { after: page.next, limit: 10 })).files.map((x) => x.key)).toEqual(['a/bc.txt', 'z.txt']);
    await f.remove('z.txt');
    await f.remove('z.txt');
    expect(await f.head('z.txt')).toBeUndefined();
  });
  it('never replaces a file with onlyNew, also when two write at once, and tells the numbers of the stored one', async () => {
    const f = await make();
    await f.put('x', Buffer.from('first'), { type: 'text/plain', onlyNew: true });
    expect(await f.put('x', Buffer.from('second'), { type: 'text/plain', onlyNew: true })).toEqual({ written: false, sha256: sha256('first'), size: 5 });
    expect(await text(f, 'x')).toBe('first');
    const both = await Promise.all(['one', 'two!'].map((t) => f.put('y', Buffer.from(t), { type: 'text/plain', onlyNew: true })));
    expect(both.filter((r) => r.written)).toHaveLength(1);
    expect(new Set(both.map((r) => r.sha256))).toEqual(new Set([sha256(await text(f, 'y'))]));
    await f.put('x', Buffer.from('third'), { type: 'text/plain' });
    expect(await text(f, 'x')).toBe('third');
  });
  it('reads and removes only that very file when it is told which', async () => {
    const f = name === 'S3' ? await s3Store(s3WithConditionsAt!) : await make();
    await f.put('in/export.csv', Buffer.from('first'), { type: 'text/csv' });
    const { etag } = (await f.list('in/')).files[0];
    expect(etag).toBeTruthy();
    expect(Buffer.from(await collect(await f.stream('in/export.csv', undefined, { etag }))).toString()).toBe('first');
    await f.put('in/export.csv', Buffer.from('second one'), { type: 'text/csv' });
    await expect(f.stream('in/export.csv', undefined, { etag })).rejects.toThrow(FileChanged);
    await expect(f.stream('in/export.csv', { from: 0, to: 2 }, { etag })).rejects.toThrow(FileChanged);
    expect(await f.remove('in/export.csv', { etag })).toBe(false);
    expect(await text(f, 'in/export.csv')).toBe('second one');
    expect(await f.remove('in/export.csv', { etag: (await f.head('in/export.csv'))!.etag })).toBe(true);
    expect(await f.head('in/export.csv')).toBeUndefined();
    expect(await f.remove('in/export.csv', { etag })).toBe(true);
    await expect(f.stream('in/export.csv', undefined, { etag })).rejects.toThrow(FileChanged);
  });
  it('stores a large file piece by piece, and nothing of one that breaks off', async () => {
    const f = await make();
    const big = Buffer.alloc(20 * 1024 * 1024 + 17, 'archive ');
    expect(await f.put('big', pieces(big, 700_001), { type: 'x/y', onlyNew: true })).toEqual({ written: true, sha256: sha256(big), size: big.length });
    expect(sha256(await collect(await f.stream('big')))).toBe(sha256(big));
    expect(await f.put('big', pieces(big.subarray(1), 700_001), { type: 'x/y', onlyNew: true })).toEqual({ written: false, sha256: sha256(big), size: big.length });
    const broken = (async function* () { yield big; throw new Error('broke off'); })();
    await expect(f.put('half', broken, { type: 'x/y', onlyNew: true })).rejects.toThrow('broke off');
    expect(await f.head('half')).toBeUndefined();
    expect(await f.put('empty', pieces(Buffer.alloc(0), 1), { type: 'x/y' })).toMatchObject({ size: 0, sha256: sha256('') });
  });
});

describe.runIf(s3At)('addresses for the browser, S3', () => {
  it('open and take files without a sign-in', async () => {
    const f = await fileStores.at(-1)![1]();
    await f.put('k', Buffer.from('hello'), { type: 'text/plain' });
    const got = await fetch(await f.link('k', { seconds: 60, fileName: 'Grüße "1".txt', type: 'text/plain', download: true }));
    expect(await got.text()).toBe('hello');
    expect(got.headers.get('content-disposition')).toBe(disposition('Grüße "1".txt', true));
    const up = await f.uploadLink('up', { seconds: 60, type: 'text/plain', size: 3 });
    expect((await fetch(up.url, { method: 'PUT', headers: up.headers, body: 'toolong' })).ok).toBe(false);
    expect((await fetch(up.url, { method: 'PUT', headers: up.headers, body: 'abc' })).ok).toBe(true);
    expect(await text(f, 'up')).toBe('abc');
    const id = await f.startParts('parts', 'text/plain');
    const a = await fetch(await f.partLink('parts', id, 1, 60), { method: 'PUT', body: Buffer.alloc(5 * 1024 * 1024, 'a') });
    const b = await fetch(await f.partLink('parts', id, 2, 60), { method: 'PUT', body: 'end' });
    await f.finishParts('parts', id, [{ part: 2, etag: b.headers.get('etag')! }, { part: 1, etag: a.headers.get('etag')! }]);
    expect((await f.head('parts'))!.size).toBe(5 * 1024 * 1024 + 3);
  });
});

const tableStores: Array<[string, () => Promise<Table>]> = [
  ['memory', async () => new MemoryTable()],
  ['folder', async () => { const { mkdirSync } = await import('node:fs'); const at = path.join(folder, randomId(6)); mkdirSync(at); return new LocalTable(at); }],
];
if (dbAt) tableStores.push(['DynamoDB', async () => {
  const db = new DynamoDBClient({ ...fake, endpoint: dbAt });
  const TableName = `test-${randomId(10)}`;
  await db.send(new CreateTableCommand({ TableName, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
  return new DynamoTable(db, TableName);
}]);

describe.each(tableStores)('the table in %s', (_name, make) => {
  it('keeps rows and gives them in order', async () => {
    const t = await make();
    for (const sk of ['a#2', 'b#1', 'a#1', 'a#3']) await t.put({ pk: 'P', sk, n: 1, gone: undefined, deep: { list: [1, 'x'] } });
    await t.put({ pk: 'Q', sk: 'a#9' });
    expect(await t.get('P', 'a#1')).toEqual({ pk: 'P', sk: 'a#1', n: 1, deep: { list: [1, 'x'] } });
    expect(await t.get('P', 'none')).toBeUndefined();
    const keys = async (o?: Parameters<Table['query']>[1]) => { const r = await t.query('P', o); return [r.rows.map((x) => x.sk).join(' '), r.next]; };
    expect((await keys())[0]).toBe('a#1 a#2 a#3 b#1');
    expect((await keys({ begins: 'a#' }))[0]).toBe('a#1 a#2 a#3');
    expect(await keys({ limit: 2 })).toEqual(['a#1 a#2', 'a#2']);
    expect((await keys({ begins: 'a#', after: 'a#2' }))[0]).toBe('a#3');
    expect(await keys({ newestFirst: true, limit: 1 })).toEqual(['b#1', 'b#1']);
    expect((await keys({ newestFirst: true, after: 'b#1' }))[0]).toBe('a#3 a#2 a#1');
    await t.remove('P', 'a#1');
    await t.remove('P', 'a#1');
    expect((await keys())[0]).toBe('a#2 a#3 b#1');
  });
  it('writes all rows or none', async () => {
    const t = await make();
    expect(await t.putAll([{ row: { pk: 'P', sk: '1' }, onlyNew: true }, { row: { pk: 'P', sk: '2' } }])).toBe(true);
    expect(await t.putAll([{ row: { pk: 'P', sk: '3' } }, { row: { pk: 'P', sk: '1' }, onlyNew: true }])).toBe(false);
    expect(await t.get('P', '3')).toBeUndefined();
    const race = await Promise.all([1, 2, 3, 4].map((n) => t.putAll([{ row: { pk: 'R', sk: 'x', n }, onlyNew: true }])));
    expect(race.filter(Boolean)).toHaveLength(1);
  });

  it('writes rows only as long as one of them is still what was read', async () => {
    const t = await make();
    const next = (n: number, when: Record<string, string | number | undefined>) => t.putAll([{ row: { pk: 'W', sk: 'other', n } }, { row: { pk: 'W', sk: 'HEAD', n, latest: `v${n}` }, when }]);
    // No row yet: undefined says so.
    expect(await next(1, { n: undefined, latest: undefined })).toBe(true);
    expect(await next(2, { n: undefined, latest: undefined })).toBe(false);
    expect(await next(2, { n: 1, latest: 'v1', gone: undefined })).toBe(true);
    expect(await next(3, { n: 1, latest: 'v1' })).toBe(false);
    expect(await next(3, { n: 2, latest: 'v1' })).toBe(false);
    expect((await t.query('W')).rows).toEqual([{ pk: 'W', sk: 'HEAD', n: 2, latest: 'v2' }, { pk: 'W', sk: 'other', n: 2 }]);
  });
  it('changes a row only under its conditions', async () => {
    const t = await make();
    expect(await t.change('P', 'x', { set: { a: 1 }, mustExist: true })).toBe(false);
    expect(await t.change('P', 'x', { set: { a: 1, name: 'x', no: undefined }, add: { count: 2 } })).toBe(true);
    expect(await t.change('P', 'x', { set: { a: 2 }, when: { a: 5 } })).toBe(false);
    expect(await t.change('P', 'x', { set: { a: 2 }, when: { a: 1, other: undefined }, add: { count: 1 }, remove: ['name'] })).toBe(true);
    expect(await t.change('P', 'x', { when: { a: undefined } })).toBe(false);
    expect(await t.get('P', 'x')).toEqual({ pk: 'P', sk: 'x', a: 2, count: 3 });
  });
});

describe('the local folder', () => {
  it('has everything again after a restart, also after a crash in the middle of a line', async () => {
    const { mkdirSync } = await import('node:fs');
    const at = path.join(folder, 'again');
    mkdirSync(at);
    const t = new LocalTable(at);
    await t.put({ pk: 'P', sk: '1', a: 'ä' });
    await t.put({ pk: 'P', sk: '2' });
    await t.remove('P', '2');
    t.close();
    appendFileSync(path.join(at, 'catalogue.jsonl'), '[{"pk":"P","sk":"3","row":{"pk":"P"');
    const u = new LocalTable(at);
    expect((await u.query('P')).rows).toEqual([{ pk: 'P', sk: '1', a: 'ä' }]);
    u.close();
    expect(readFileSync(path.join(at, 'catalogue.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    const s = new LocalSecrets(at);
    expect(await s.set('connection/a', { key: 'x' }, { mustExist: true })).toBe(false);
    expect(await s.get('connection/a')).toBeUndefined();
    await s.set('connection/a', { key: 'x' });
    expect(await new LocalSecrets(at).get('connection/a')).toEqual({ key: 'x' });
    await s.remove('connection/a');
    expect(await new LocalSecrets(at).get('connection/a')).toBeUndefined();
  });
  it('never leaves its folder, and signs its addresses', async () => {
    const f = new LocalFiles(path.join(folder, 'safe'), 'archive', links);
    for (const k of ['../x', 'a/../../x', 'C:/x', 'a\\..\\x', '/x', '', 'a//b']) await expect(f.put(k, Buffer.from('x'), { type: '' }), k).rejects.toThrow('name of a file');
    const q = new URL(await f.link('k', { seconds: 60 })).searchParams;
    expect(links.open(q)).toMatchObject({ do: 'get', key: 'k', place: 'archive' });
    q.set('key', 'other');
    expect(links.open(q)).toBeUndefined();
    expect(links.open(new URL(await f.link('k', { seconds: -1 })).searchParams)).toBeUndefined();
  });
  it('puts parts together', async () => {
    const f = new LocalFiles(path.join(folder, 'parts'), 'intake', links);
    const id = await f.startParts('up', '');
    const etags = [await f.putPart(id, 1, pieces(Buffer.from('abc'), 1)), await f.putPart(id, 2, pieces(Buffer.from('de'), 1))];
    await expect(f.finishParts('up', id, [{ part: 1, etag: 'wrong' }])).rejects.toThrow();
    await f.finishParts('up', id, etags.map((etag, i) => ({ part: i + 1, etag })));
    expect(await text(f, 'up')).toBe('abcde');
    await expect(f.putPart('../../x', 1, pieces(Buffer.from('x'), 1))).rejects.toThrow();
  });
});

describe('the small AWS parts', () => {
  it('a function that may not list files takes "forbidden" for "not there", and every other one tells of it', async () => {
    const m = mockClient(S3Client);
    const forbidden = Object.assign(new Error('Forbidden'), { name: '403', $metadata: { httpStatusCode: 403 } });
    m.on(HeadObjectCommand).rejects(forbidden);
    m.on(GetObjectCommand).rejects(forbidden);
    const browser = new S3Files(new S3Client(fake), 'made-up', { mayList: false });
    expect(await browser.head('items/website/a')).toBeUndefined();
    // A file that can't be read is no missing one, whoever asks.
    await expect(browser.read('items/website/a')).rejects.toThrow('Forbidden');
    await expect(new S3Files(new S3Client(fake), 'made-up').head('items/website/a')).rejects.toThrow('Forbidden');
    m.restore();
  });
  it('keeps keys in Secrets Manager under the program\'s own name', async () => {
    const m = mockClient(SecretsManagerClient);
    const none = Object.assign(new Error('no'), { name: 'ResourceNotFoundException' });
    m.on(GetSecretValueCommand).rejects(none);
    m.on(PutSecretValueCommand).rejects(none);
    m.on(CreateSecretCommand).resolves({});
    m.on(DeleteSecretCommand).rejects(none);
    const s = new ManagedSecrets(new SecretsManagerClient(fake), 'archive-suite/');
    expect(await s.get('connection/a')).toBeUndefined();
    await s.set('connection/a', { key: 'x' });
    expect(m.commandCalls(CreateSecretCommand)[0].args[0].input).toMatchObject({ Name: 'archive-suite/connection/a', SecretString: '{"key":"x"}' });
    await s.remove('connection/a');
    m.on(GetSecretValueCommand).rejects(new Error('other'));
    await expect(s.get('connection/a')).rejects.toThrow('other');
    // Only in the place of keys that are there: nothing is made anew.
    expect(await s.set('connection/a', { key: 'y' }, { mustExist: true })).toBe(false);
    expect(m.commandCalls(CreateSecretCommand)).toHaveLength(1);
    m.on(PutSecretValueCommand).resolves({});
    expect(await s.set('connection/a', { key: 'y' }, { mustExist: true })).toBe(true);
    expect(m.commandCalls(CreateSecretCommand)).toHaveLength(1);
  });
  it('writes a row again that another write held for a moment, and tells of every other fault', async () => {
    const m = mockClient(DynamoDBDocumentClient);
    const fault = (name: string) => Object.assign(new Error(name), { name });
    const held = fault('TransactionConflictException');
    m.on(PutCommand).rejectsOnce(held).resolves({});
    m.on(UpdateCommand).rejectsOnce(held).rejectsOnce(held).resolves({});
    m.on(DeleteCommand).rejectsOnce(held).resolves({});
    const t = new DynamoTable(new DynamoDBClient(fake), 'made-up');
    await t.put({ pk: 'a', sk: 'b' });
    expect(await t.change('a', 'b', { add: { n: 1 } })).toBe(true);
    await t.remove('a', 'b');
    expect([PutCommand, UpdateCommand, DeleteCommand].map((c) => m.commandCalls(c as typeof PutCommand).length)).toEqual([2, 3, 2]);
    m.on(UpdateCommand).rejectsOnce(held).rejects(fault('ConditionalCheckFailedException'));
    expect(await t.change('a', 'b', { set: { n: 1 } })).toBe(false);
    m.on(DeleteCommand).rejects(fault('AccessDeniedException'));
    await expect(t.remove('a', 'b')).rejects.toThrow('AccessDeniedException');
    m.restore();
  });
  it('starts work without waiting for it, and sends a clean subject', async () => {
    const l = mockClient(LambdaClient);
    l.on(InvokeCommand).resolves({});
    const start = new LambdaStarter(new LambdaClient(fake), { capture: 'c', browser: 'b', index: 'i', readText: 'r', work: 'w' });
    await start.start({ do: 'capture', connection: 'x' }, { browser: true });
    await start.start({ do: 'job', job: 'j' });
    expect(l.commandCalls(InvokeCommand).map((c) => [c.args[0].input.FunctionName, c.args[0].input.InvocationType])).toEqual([['b', 'Event'], ['w', 'Event']]);
    const n = mockClient(SNSClient);
    n.on(PublishCommand).resolves({});
    await new SnsNotifier(new SNSClient(fake), 'arn:made-up').tell({ subject: `Büro\n${'x'.repeat(200)}`, text: 'Grüße' });
    const sent = n.commandCalls(PublishCommand)[0].args[0].input;
    expect(sent.Subject).toMatch(/^Buro\?x+$/);
    expect(sent.Subject).toHaveLength(99);
    expect(sent.Message).toBe('Grüße');
    const state = async (...arns: string[]) => {
      n.on(ListSubscriptionsByTopicCommand).resolves({ Subscriptions: arns.map((SubscriptionArn) => ({ Protocol: 'email', Endpoint: 'Pat@example.com', SubscriptionArn })) });
      return new SnsNotifier(new SNSClient(fake), 'arn:made-up').state('pat@Example.com');
    };
    expect(await state('PendingConfirmation')).toBe('waits');
    expect(await state('Deleted')).toBe('off');
    expect(await state()).toBe('off');
    expect(await state('Deleted', 'PendingConfirmation', 'arn:aws:sns:us-east-1:111111111111:t:1')).toBe('on');
  });
});
