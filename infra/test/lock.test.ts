/** The lock of the archive bucket against a stand-in for S3 that keeps it (scripts/test-stores.mjs). */
import { CreateBucketCommand, DeleteObjectCommand, HeadObjectCommand, PutBucketVersioningCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S3Files } from '../../core/store/aws.js';
import { AwsCloud } from '../lib/cloud.js';

const at = process.env.TEST_S3;
describe.skipIf(!at)('a bucket that locks what comes in', () => {
  const before = { ...process.env };
  const Bucket = `locked-${Date.now()}`;
  let s3: S3Client;
  let cloud: AwsCloud;
  beforeAll(async () => {
    Object.assign(process.env, { AWS_ENDPOINT_URL_S3: at, AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test' });
    // As the functions of the program make it: with a checksum only where one is asked for.
    s3 = new S3Client({ region: 'us-east-1', requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
    cloud = new AwsCloud('us-east-1');
    await s3.send(new CreateBucketCommand({ Bucket }));
    await s3.send(new PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status: 'Enabled' } }));
  });
  afterAll(() => {
    for (const k of ['AWS_ENDPOINT_URL_S3', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']) if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
  });
  const versionOf = async (Key: string) => await s3.send(new HeadObjectCommand({ Bucket, Key }));
  const days = (r: { ObjectLockRetainUntilDate?: Date; LastModified?: Date }) => Math.round((r.ObjectLockRetainUntilDate!.getTime() - r.LastModified!.getTime()) / 86_400_000);

  it('locks new files, small and large, and those of before only when asked to; nobody deletes one', async () => {
    const files = new S3Files(s3, Bucket);
    await files.put('items/a/old', Buffer.from('there before'), { type: 'text/plain', onlyNew: true });
    expect(await cloud.lock(Bucket)).toBeUndefined();
    await cloud.setLock(Bucket, 2557);
    expect(await cloud.lock(Bucket)).toEqual({ strict: true, days: 2557 });

    await files.put('items/a/new', Buffer.from('comes later'), { type: 'text/plain', onlyNew: true });
    const large = Buffer.alloc(40_000_000, 'x');
    expect(await files.put('items/a/large', (async function* () { yield large; })(), { type: 'text/plain' })).toMatchObject({ written: true, size: large.length });
    expect(days(await versionOf('items/a/new'))).toBe(2557);
    expect(days(await versionOf('items/a/large'))).toBe(2557);
    expect((await versionOf('items/a/old')).ObjectLockRetainUntilDate).toBeUndefined();
    expect(await cloud.lockedUntil(Bucket, 'items/a/old')).toBeUndefined();

    const heard: unknown[] = [];
    expect(await cloud.lockOld(Bucket, 2557, undefined, async (...x) => void heard.push(x))).toEqual({ locked: 3, over: 0, refused: 0 });
    expect(heard).toEqual([[3, undefined]]);
    const old = await versionOf('items/a/old');
    expect([old.ObjectLockMode, days(old)]).toEqual(['COMPLIANCE', 2557]);
    expect(await cloud.lockedUntil(Bucket, 'items/a/')).toBeInstanceOf(Date);
    // Once more, as after a setup that broke off. A shorter time takes nothing away.
    expect(await cloud.lockOld(Bucket, 2557, undefined, async () => undefined)).toEqual({ locked: 3, over: 0, refused: 0 });
    expect(await cloud.lockOld(Bucket, 30, undefined, async () => undefined)).toEqual({ locked: 3, over: 0, refused: 0 });
    // From a place in the list: only what comes after it.
    expect(await cloud.lockOld(Bucket, 2557, { key: 'items/a/large', version: (await versionOf('items/a/large')).VersionId }, async () => undefined)).toEqual({ locked: 2, over: 0, refused: 0 });
    expect(days(await versionOf('items/a/old'))).toBe(2557);

    await expect(s3.send(new DeleteObjectCommand({ Bucket, Key: 'items/a/old', VersionId: old.VersionId }))).rejects.toMatchObject({ name: 'AccessDenied' });
    await expect(s3.send(new DeleteObjectCommand({ Bucket, Key: 'items/a/old', VersionId: old.VersionId, BypassGovernanceRetention: true }))).rejects.toMatchObject({ name: 'AccessDenied' });
    await expect(cloud.dropVersions(Bucket, 'items/a/old')).rejects.toThrow("couldn't be deleted");

    // Off: only for what comes from now on.
    await cloud.setLock(Bucket, 0);
    expect(await cloud.lock(Bucket)).toBeUndefined();
    await files.put('items/a/after', Buffer.from('free'), { type: 'text/plain', onlyNew: true });
    expect((await versionOf('items/a/after')).ObjectLockRetainUntilDate).toBeUndefined();
    expect((await versionOf('items/a/new')).ObjectLockMode).toBe('COMPLIANCE');
  }, 120_000);
});
