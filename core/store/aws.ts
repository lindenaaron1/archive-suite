/** The store in the owner's AWS account: S3, DynamoDB, Secrets Manager, SNS, Lambda and one SSM parameter. */
import { createHash } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand,
  ListObjectsV2Command, PutObjectCommand, S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3';
import { CreateSecretCommand, DeleteSecretCommand, GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { sha256 } from '../ids.js';
import { stateOf, subscribers } from './aws-notices.js';
import { disposition } from './file-name.js';
import { FileChanged, type Bytes, type Change, type FileInfo, type Files, type NewRow, type NoticeState, type Notifier, type Put, type Row, type Secrets, type Starter, type Table, type Work } from './types.js';

const status = (err: unknown): number | undefined => (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
const nameOf = (err: unknown): string => String((err as { name?: unknown }).name ?? '');
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Files larger than this go to S3 in parts of this size, so that they never have to be in memory at once. */
const PART = 8 * 1024 * 1024;

export class S3Files implements Files {
  /** `mayList` false: a function without the right to list. S3 tells it "forbidden" where others hear "not there". */
  constructor(private readonly s3: S3Client, private readonly bucket: string, private readonly o: { readonly mayList?: boolean } = {}) {}

  async put(key: string, data: Bytes, o: { type: string; onlyNew?: boolean }): Promise<Put> {
    if (data instanceof Uint8Array && data.length <= PART * 4) return this.putWhole(key, data, o);
    const h = createHash('sha256');
    let size = 0;
    let first: Buffer | undefined;
    let upload: string | undefined;
    const done: Array<{ ETag?: string; PartNumber: number }> = [];
    const at = { Bucket: this.bucket, Key: key };
    // S3 compares each part with its MD5, and takes none without it in a bucket that locks what comes in.
    const send = async (UploadId: string, PartNumber: number, Body: Buffer) => done.push({ PartNumber, ETag: (await this.s3.send(new UploadPartCommand({ ...at, UploadId, PartNumber, Body, ContentMD5: createHash('md5').update(Body).digest('base64') }))).ETag });
    try {
      for await (const part of inParts(data, PART)) {
        h.update(part);
        size += part.length;
        if (!first) {
          first = part;
          if (part.length < PART) break; // all of it
          continue;
        }
        if (!upload) {
          upload = (await this.s3.send(new CreateMultipartUploadCommand({ ...at, ContentType: o.type }))).UploadId!;
          await send(upload, 1, first);
        }
        await send(upload, done.length + 1, part);
      }
      if (!upload) return await this.putWhole(key, first ?? new Uint8Array(), o);
      await this.s3.send(new CompleteMultipartUploadCommand({ ...at, UploadId: upload, MultipartUpload: { Parts: done }, ...(o.onlyNew ? { IfNoneMatch: '*' } : {}) }));
      return { written: true, sha256: h.digest('hex'), size };
    } catch (err) {
      if (upload) await this.s3.send(new AbortMultipartUploadCommand({ ...at, UploadId: upload })).catch(() => undefined);
      if (upload && o.onlyNew && status(err) === 412) return this.asStored(key);
      throw err;
    }
  }

  private async putWhole(key: string, data: Uint8Array, o: { type: string; onlyNew?: boolean }): Promise<Put> {
    const hash = sha256(data);
    for (let attempt = 0; ; attempt++) {
      try {
        // S3 compares the checksum with what arrived and refuses a damaged transfer.
        await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data, ContentType: o.type, ChecksumSHA256: Buffer.from(hash, 'hex').toString('base64'), Metadata: { sha256: hash }, ...(o.onlyNew ? { IfNoneMatch: '*' } : {}) }));
        return { written: true, sha256: hash, size: data.length };
      } catch (err) {
        if (o.onlyNew && status(err) === 412) return this.asStored(key);
        if (status(err) !== 409 || attempt > 4) throw err;
        await pause(100 * 2 ** attempt); // somebody else writes the same file at this moment
      }
    }
  }

  private async asStored(key: string): Promise<Put> {
    const have = await this.head(key);
    if (!have) throw new Error('A file is there and not there.');
    if (have.sha256) return { written: false, sha256: have.sha256, size: have.size };
    const h = createHash('sha256');
    for await (const p of await this.stream(key)) h.update(p);
    return { written: false, sha256: h.digest('hex'), size: have.size };
  }

  async head(key: string): Promise<FileInfo | undefined> {
    try {
      const r = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { key, size: r.ContentLength ?? 0, type: r.ContentType, sha256: r.Metadata?.sha256, etag: r.ETag?.replace(/"/g, ''), modified: r.LastModified?.toISOString() };
    } catch (err) {
      if (status(err) === 404 || nameOf(err) === 'NotFound' || nameOf(err) === 'NoSuchKey') return undefined;
      // Taken for "not there" the file is written once more, and only if it is new: one that is there stays as it is.
      if (this.o.mayList === false && status(err) === 403) return undefined;
      throw err;
    }
  }
  async read(key: string): Promise<Uint8Array | undefined> {
    try {
      const r = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return await r.Body!.transformToByteArray();
    } catch (err) {
      if (status(err) === 404 || nameOf(err) === 'NoSuchKey') return undefined;
      throw err;
    }
  }
  async stream(key: string, range?: { from: number; to: number }, only: { etag?: string } = {}): Promise<AsyncIterable<Uint8Array>> {
    if (range && range.to <= range.from) return (async function* () {})();
    try {
      const r = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(range ? { Range: `bytes=${range.from}-${range.to - 1}` } : {}), ...(only.etag ? { IfMatch: `"${only.etag}"` } : {}) }));
      return r.Body as unknown as AsyncIterable<Uint8Array>;
    } catch (err) {
      if (only.etag && (status(err) === 412 || status(err) === 404)) throw new FileChanged();
      throw err;
    }
  }
  async list(prefix: string, o: { after?: string; limit?: number } = {}): Promise<{ files: FileInfo[]; next?: string }> {
    const limit = o.limit ?? 1000;
    const files: FileInfo[] = [];
    let token: string | undefined;
    do {
      const r = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, StartAfter: o.after, ContinuationToken: token, MaxKeys: Math.min(1000, limit - files.length) }));
      for (const f of r.Contents ?? []) files.push({ key: f.Key!, size: f.Size ?? 0, etag: f.ETag?.replace(/"/g, ''), modified: f.LastModified?.toISOString() });
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token && files.length < limit);
    return { files, next: token ? files[files.length - 1].key : undefined };
  }
  async remove(key: string, only: { etag?: string } = {}): Promise<boolean> {
    try {
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key, ...(only.etag ? { IfMatch: `"${only.etag}"` } : {}) }));
      return true;
    } catch (err) {
      if (only.etag && status(err) === 404) return true; // gone already
      // 409: another one is being written at this moment.
      if (only.etag && (status(err) === 412 || status(err) === 409)) return false;
      throw err;
    }
  }
  link(key: string, o: { seconds: number; fileName?: string; type?: string; download?: boolean }): Promise<string> {
    return getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.bucket, Key: key, ResponseContentDisposition: disposition(o.fileName ?? key.split('/').pop()!, o.download === true), ResponseContentType: o.type }), { expiresIn: o.seconds });
  }
  async uploadLink(key: string, o: { seconds: number; type: string; size: number }): Promise<{ url: string; headers: Record<string, string> }> {
    const url = await getSignedUrl(this.s3, new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: o.type, ContentLength: o.size }), { expiresIn: o.seconds, signableHeaders: new Set(['content-type', 'content-length', 'host']) });
    return { url, headers: { 'content-type': o.type } };
  }
  async startParts(key: string, type: string): Promise<string> {
    return (await this.s3.send(new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ContentType: type }))).UploadId!;
  }
  partLink(key: string, upload: string, part: number, seconds: number): Promise<string> {
    return getSignedUrl(this.s3, new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId: upload, PartNumber: part }), { expiresIn: seconds });
  }
  async finishParts(key: string, upload: string, parts: ReadonlyArray<{ part: number; etag: string }>): Promise<void> {
    await this.s3.send(new CompleteMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: upload, MultipartUpload: { Parts: [...parts].sort((a, b) => a.part - b.part).map((p) => ({ PartNumber: p.part, ETag: p.etag })) } }));
  }
  async dropParts(key: string, upload: string): Promise<void> {
    await this.s3.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: upload }));
  }
}

/** Pieces of exactly `size` bytes, only the last one shorter. */
async function* inParts(data: Bytes, size: number): AsyncGenerator<Buffer> {
  let have: Uint8Array[] = [];
  let n = 0;
  for await (const p of data instanceof Uint8Array ? [data] : data) {
    have.push(p);
    n += p.length;
    if (n < size) continue;
    const all = Buffer.concat(have);
    let from = 0;
    for (; n - from >= size; from += size) yield all.subarray(from, from + size);
    have = [all.subarray(from)];
    n -= from;
  }
  if (n) yield Buffer.concat(have);
}

/** Writes when no other write is at the same row any more. The table refuses what comes in between, and says so. */
async function inTurn<T>(send: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (err) {
      if (nameOf(err) !== 'TransactionConflictException' || attempt > 5) throw err;
      await pause(50 * 2 ** attempt * (1 + Math.random()));
    }
  }
}

export class DynamoTable implements Table {
  private readonly db: DynamoDBDocumentClient;
  constructor(client: DynamoDBClient, private readonly table: string) {
    this.db = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }
  async get<T>(pk: string, sk: string): Promise<T | undefined> {
    return (await this.db.send(new GetCommand({ TableName: this.table, Key: { pk, sk }, ConsistentRead: true }))).Item as T | undefined;
  }
  async put(row: Row): Promise<void> {
    await inTurn(() => this.db.send(new PutCommand({ TableName: this.table, Item: row })));
  }
  async putAll(rows: readonly NewRow[]): Promise<boolean> {
    const condition = ({ onlyNew, when }: NewRow) => {
      const fields = Object.entries(when ?? {});
      const given = fields.flatMap(([, v], i) => (v === undefined ? [] : [[`:w${i}`, v]]));
      const parts = [...(onlyNew ? ['attribute_not_exists(pk)'] : []), ...fields.map(([, v], i) => (v === undefined ? `attribute_not_exists(#w${i})` : `#w${i} = :w${i}`))];
      return {
        ...(parts.length ? { ConditionExpression: parts.join(' AND ') } : {}),
        ...(fields.length ? { ExpressionAttributeNames: Object.fromEntries(fields.map(([k], i) => [`#w${i}`, k])) } : {}),
        ...(given.length ? { ExpressionAttributeValues: Object.fromEntries(given) as Record<string, unknown> } : {}),
      };
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await this.db.send(new TransactWriteCommand({ TransactItems: rows.map((r) => ({ Put: { TableName: this.table, Item: r.row, ...condition(r) } })) }));
        return true;
      } catch (err) {
        const why = (err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons?.map((r) => r.Code) ?? [];
        if (why.includes('ConditionalCheckFailed')) return false;
        if (!why.some((c) => c === 'TransactionConflict' || c === 'ThrottlingError' || c === 'ProvisionedThroughputExceeded') || attempt > 5) throw err;
        await pause(50 * 2 ** attempt * (1 + Math.random()));
      }
    }
  }
  async change(pk: string, sk: string, c: Change): Promise<boolean> {
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const n = (k: string) => {
      const id = `#n${Object.keys(names).length}`;
      names[id] = k;
      return id;
    };
    const v = (x: unknown) => {
      const id = `:v${Object.keys(values).length}`;
      values[id] = x;
      return id;
    };
    const set = Object.entries(c.set ?? {}).filter(([, x]) => x !== undefined).map(([k, x]) => `${n(k)} = ${v(x)}`);
    const add = Object.entries(c.add ?? {}).map(([k, x]) => `${n(k)} ${v(x)}`);
    const remove = (c.remove ?? []).map(n);
    const when = [...(c.mustExist ? ['attribute_exists(pk)'] : []), ...Object.entries(c.when ?? {}).map(([k, x]) => (x === undefined ? `attribute_not_exists(${n(k)})` : `${n(k)} = ${v(x)}`))];
    const update = [set.length ? `SET ${set.join(', ')}` : '', add.length ? `ADD ${add.join(', ')}` : '', remove.length ? `REMOVE ${remove.join(', ')}` : ''].filter(Boolean).join(' ');
    try {
      await inTurn(() =>
        this.db.send(
          new UpdateCommand({
            TableName: this.table,
            Key: { pk, sk },
            UpdateExpression: update || undefined,
            ConditionExpression: when.length ? when.join(' AND ') : undefined,
            ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
            ExpressionAttributeValues: Object.keys(values).length ? values : undefined,
          }),
        ),
      );
      return true;
    } catch (err) {
      if (nameOf(err) === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  }
  async remove(pk: string, sk: string): Promise<void> {
    await inTurn(() => this.db.send(new DeleteCommand({ TableName: this.table, Key: { pk, sk } })));
  }
  async query<T>(pk: string, o: { begins?: string; after?: string; limit?: number; newestFirst?: boolean } = {}): Promise<{ rows: T[]; next?: string }> {
    const limit = o.limit ?? 1000;
    const rows: Row[] = [];
    let from: Record<string, unknown> | undefined = o.after === undefined ? undefined : { pk, sk: o.after };
    do {
      const r = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: `pk = :pk${o.begins ? ' AND begins_with(sk, :begins)' : ''}`,
          ExpressionAttributeValues: { ':pk': pk, ...(o.begins ? { ':begins': o.begins } : {}) },
          ExclusiveStartKey: from,
          Limit: limit - rows.length,
          ScanIndexForward: !o.newestFirst,
          ConsistentRead: true,
        }),
      );
      rows.push(...((r.Items ?? []) as Row[]));
      from = r.LastEvaluatedKey;
    } while (from && rows.length < limit);
    return { rows: rows as T[], next: from ? rows[rows.length - 1]?.sk : undefined };
  }
}

export class ManagedSecrets implements Secrets {
  constructor(private readonly client: SecretsManagerClient, private readonly prefix: string) {}
  async get(name: string): Promise<Record<string, string> | undefined> {
    try {
      const r = await this.client.send(new GetSecretValueCommand({ SecretId: this.prefix + name }));
      return JSON.parse(r.SecretString ?? '{}') as Record<string, string>;
    } catch (err) {
      if (nameOf(err) === 'ResourceNotFoundException') return undefined;
      throw err;
    }
  }
  async set(name: string, values: Readonly<Record<string, string>>, only: { mustExist?: boolean } = {}): Promise<boolean> {
    const SecretString = JSON.stringify(values);
    try {
      await this.client.send(new PutSecretValueCommand({ SecretId: this.prefix + name, SecretString }));
    } catch (err) {
      if (nameOf(err) !== 'ResourceNotFoundException') throw err;
      if (only.mustExist) return false;
      await this.client.send(new CreateSecretCommand({ Name: this.prefix + name, SecretString, Tags: [{ Key: 'Project', Value: 'ArchiveSuite' }] }));
    }
    return true;
  }
  async remove(name: string): Promise<void> {
    try {
      await this.client.send(new DeleteSecretCommand({ SecretId: this.prefix + name, ForceDeleteWithoutRecovery: true }));
    } catch (err) {
      if (nameOf(err) !== 'ResourceNotFoundException') throw err;
    }
  }
}

/** Names of the functions that do the work, by kind. */
export interface WorkFunctions {
  readonly capture: string;
  readonly browser: string;
  readonly index: string;
  readonly readText: string;
  readonly work: string;
}

export class LambdaStarter implements Starter {
  constructor(private readonly client: LambdaClient, private readonly names: WorkFunctions) {}
  async start(work: Work, o: { browser?: boolean } = {}): Promise<void> {
    const name = { capture: o.browser ? this.names.browser : this.names.capture, index: this.names.index, 'read-text': this.names.readText, intake: this.names.work, job: this.names.work, device: this.names.work }[work.do];
    await this.client.send(new InvokeCommand({ FunctionName: name, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify(work)) }));
  }
}

export class SnsNotifier implements Notifier {
  constructor(private readonly client: SNSClient, private readonly topic: string) {}
  async tell(m: { subject: string; text: string }): Promise<void> {
    // SNS takes plain letters and at most 100 characters as a subject.
    const Subject = m.subject.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '?').slice(0, 99);
    await this.client.send(new PublishCommand({ TopicArn: this.topic, Subject, Message: m.text }));
  }
  async state(email: string): Promise<NoticeState> {
    return stateOf(await subscribers(this.client, this.topic), email);
  }
}

/** A value that another part of the setup writes later. Read once an hour. */
export function parameter(client: SSMClient, name: string, keepFor = 3_600_000): () => Promise<string> {
  let value: { text: string; at: number } | undefined;
  return async () => {
    if (value && Date.now() - value.at < keepFor) return value.text;
    const r = await client.send(new GetParameterCommand({ Name: name }));
    value = { text: (r.Parameter?.Value ?? '').replace(/\/$/, ''), at: Date.now() };
    return value.text;
  };
}
