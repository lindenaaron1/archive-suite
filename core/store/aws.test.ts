/**
 * What the program asks of S3 so that nothing in the archive is ever replaced. store.test.ts proves it against stand-ins
 * in Docker (`npm run test:stores`); this holds the same in `npm test`, on every computer.
 */
import { Readable } from 'node:stream';
import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, HeadObjectCommand, PutObjectCommand, S3Client, UploadPartCommand } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, expect, it } from 'vitest';
import { sha256 } from '../ids.js';
import { S3Files } from './aws.js';

const s3 = mockClient(S3Client);
afterEach(() => s3.reset());
const files = () => new S3Files(new S3Client({ region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } }), 'the-archive');
const refused = Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } });

it('a new file is only written where none is, with its check sum, and the numbers of the stored one are told', async () => {
  s3.on(PutObjectCommand).resolves({});
  expect(await files().put('items/a', Buffer.from('hello'), { type: 'text/plain', onlyNew: true })).toEqual({ written: true, sha256: sha256('hello'), size: 5 });
  const asked = s3.commandCalls(PutObjectCommand)[0].args[0].input;
  expect(asked).toMatchObject({ Bucket: 'the-archive', Key: 'items/a', IfNoneMatch: '*', ChecksumSHA256: Buffer.from(sha256('hello'), 'hex').toString('base64'), Metadata: { sha256: sha256('hello') } });

  s3.on(PutObjectCommand).rejects(refused);
  s3.on(HeadObjectCommand).resolves({ ContentLength: 5, Metadata: { sha256: sha256('first') } });
  expect(await files().put('items/a', Buffer.from('second'), { type: 'text/plain', onlyNew: true })).toEqual({ written: false, sha256: sha256('first'), size: 5 });
});

it('the same for a large file that goes in parts, and one that is refused leaves no parts behind', async () => {
  const big = Buffer.alloc(9 * 1024 * 1024, 'archive ');
  s3.on(CreateMultipartUploadCommand).resolves({ UploadId: 'u1' });
  s3.on(UploadPartCommand).resolves({ ETag: '"e"' });
  s3.on(CompleteMultipartUploadCommand).resolves({});
  expect(await files().put('items/big', Readable.from([big]), { type: 'video/mp4', onlyNew: true })).toEqual({ written: true, sha256: sha256(big), size: big.length });
  expect(s3.commandCalls(CompleteMultipartUploadCommand)[0].args[0].input).toMatchObject({ IfNoneMatch: '*', UploadId: 'u1' });

  s3.on(CompleteMultipartUploadCommand).rejects(refused);
  s3.on(AbortMultipartUploadCommand).resolves({});
  s3.on(HeadObjectCommand).resolves({ ContentLength: 5, Metadata: { sha256: sha256('first') } });
  expect(await files().put('items/big', Readable.from([big]), { type: 'video/mp4', onlyNew: true })).toEqual({ written: false, sha256: sha256('first'), size: 5 });
  expect(s3.commandCalls(AbortMultipartUploadCommand)).toHaveLength(1);
});
