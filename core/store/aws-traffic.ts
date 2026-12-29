/** How much CloudFront sent out, as AWS counts it. Apart from aws.ts, because only the clock asks. */
import { GetMetricDataCommand, type CloudWatchClient } from '@aws-sdk/client-cloudwatch';

/** Bytes of the last 24 hours. `client` belongs to us-east-1: the numbers of CloudFront lie there, wherever the archive is. */
export function pageTraffic(client: CloudWatchClient, distribution: () => Promise<string>, now: () => Date = () => new Date()): () => Promise<number | undefined> {
  return async () => {
    let id: string;
    try {
      id = await distribution();
    } catch (err) {
      // The first setup makes the page last, and the clock runs already.
      if ((err as { name?: unknown }).name === 'ParameterNotFound') return undefined;
      throw err;
    }
    const EndTime = now();
    const Metric = { Namespace: 'AWS/CloudFront', MetricName: 'BytesDownloaded', Dimensions: [{ Name: 'DistributionId', Value: id }, { Name: 'Region', Value: 'Global' }] };
    const r = await client.send(new GetMetricDataCommand({ StartTime: new Date(EndTime.getTime() - 86_400_000), EndTime, MetricDataQueries: [{ Id: 'sent', MetricStat: { Metric, Period: 3600, Stat: 'Sum' } }] }));
    return (r.MetricDataResults?.[0]?.Values ?? []).reduce((sum, n) => sum + n, 0);
  };
}
