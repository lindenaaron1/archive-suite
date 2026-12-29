/** The clock: runs every minute and starts what is due. */
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { SSMClient } from '@aws-sdk/client-ssm';
import { parameter } from '../core/store/aws.js';
import { pageTraffic } from '../core/store/aws-traffic.js';
import { dispatch } from '../core/work.js';
import { awsTools, env, guarded } from './_aws.js';

const { deps, services } = awsTools({ pageTraffic: pageTraffic(new CloudWatchClient({ region: 'us-east-1' }), parameter(new SSMClient({}), env('SITE_PARAM'))) });

export const handler = async (): Promise<void> => {
  const { failed } = await guarded('dispatch-error', () => dispatch(deps, services));
  // Every part has had its turn. The error is for the alarm that watches the clock; the log names the place.
  if (failed.length) throw new Error(`Parts of the clock failed: ${failed.join(', ')}.`);
};
