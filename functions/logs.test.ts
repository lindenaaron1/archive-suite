/** What a function leaves in its log when something goes wrong: the kind of error and its place, never its words. They may hold a name. */
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import type { SQSEvent } from 'aws-lambda';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const NAME = 'kim@example.net';
const fails = () => Object.assign(new Error(`The key { email: "${NAME}" } can't be read`), { name: 'ValidationException' });
const s3 = mockClient(S3Client);
const table = mockClient(DynamoDBDocumentClient);
const written: string[] = [];

beforeAll(() => {
  for (const s of ['ARCHIVE_BUCKET', 'INTAKE_BUCKET', 'INDEX_BUCKET', 'TABLE', 'SECRETS_PREFIX', 'WORK_PREFIX', 'TOPIC', 'ADDRESS_PARAM', 'SITE_PARAM']) vi.stubEnv(s, 'made-up');
  vi.stubEnv('AWS_REGION', 'us-east-1');
  vi.spyOn(process.stdout, 'write').mockImplementation((line) => {
    written.push(String(line));
    return true;
  });
  s3.onAnyCommand().rejects(fails());
  table.onAnyCommand().rejects(fails());
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  s3.restore();
  table.restore();
});

const LETTER = 'intake/abcdefghjk/Letter to Kim.pdf';

it.each([
  ['mail', async () => (await import('./mail.js')).handler({ Records: [{ ses: { mail: { messageId: 'm1' }, receipt: { recipients: [`abc@${NAME.split('@')[1]}`] } } }] } as never)],
  ['intake', async () => (await import('./intake.js')).handler({ Records: [{ messageId: '1', body: JSON.stringify({ detail: { object: { key: LETTER } } }) }] } as SQSEvent)],
  ['dispatch', async () => (await import('./dispatch.js')).handler()],
])('the function %s', async (_name, start) => {
  written.length = 0;
  const err = (await start().then(() => undefined, (e: unknown) => e)) as Error;
  expect(err).toBeInstanceOf(Error);
  expect(err.message).toBe('The work stopped. The line before this one says where.');
  expect(err.cause).toBeUndefined();
  const lines = written.join('');
  expect(lines).toContain('"error":"ValidationException"');
  expect(lines).not.toMatch(/kim|Kim/);
});
