/** Files that arrived in the intake bucket: their connections are looked at now. */
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { filesArrived } from '../core/work.js';
import { awsTools, guarded } from './_aws.js';

const { deps, services } = awsTools();

export const handler = (e: SQSEvent): Promise<SQSBatchResponse> =>
  guarded('intake-error', async () => {
    const failed: string[] = [];
    for (const r of e.Records) {
      const key = (JSON.parse(r.body) as { detail?: { object?: { key?: string } } }).detail?.object?.key;
      // A connection at work may have missed this file: the message comes back in a few minutes.
      if (key && (await filesArrived(deps, services, [key])).busy) failed.push(r.messageId);
    }
    return { batchItemFailures: failed.map((itemIdentifier) => ({ itemIdentifier })) };
  });
