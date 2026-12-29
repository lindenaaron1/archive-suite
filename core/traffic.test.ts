import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import example from '../connectors/_example/index.js';
import { MadeUpService } from '../connectors/_example/service.js';
import { pageTraffic } from './store/aws-traffic.js';
import type { Deps } from './store/types.js';
import { Bench } from './testkit.js';
import { dispatch } from './work.js';

const HOUR = 3_600_000;

describe('what the address of the page sends out', () => {
  const bench = (sent: () => number | undefined | Promise<never>) => {
    const b = new Bench({ connector: example, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService());
    let asked = 0;
    const deps: Deps = {
      ...b.deps,
      pageTraffic: async () => {
        asked += 1;
        return sent();
      },
    };
    /** The clock, minute by minute. */
    const hours = async (n: number) => {
      const failed: string[] = [];
      for (let m = 0; m < n * 60; m++) {
        failed.push(...(await dispatch(deps, b.services)).failed);
        b.pass(60_000);
      }
      return failed;
    };
    return { b, hours, asked: () => asked };
  };

  it('is looked at once an hour, and the owner hears once a day that it is far too much', async () => {
    let sent: number | undefined = 19e9;
    const { b, hours, asked } = bench(() => sent);
    expect(await hours(3)).toEqual([]);
    expect(asked()).toBe(3);
    expect(b.mails).toEqual([]);
    sent = undefined; // the page isn't there yet
    await hours(1);
    expect(b.mails).toEqual([]);
    sent = 41.4e9;
    await hours(24);
    expect(b.mails).toHaveLength(1);
    expect(b.mails[0].subject).toContain('far more than usual');
    expect(b.mails[0].text).toContain('sent out 41 GB');
    expect(b.mails[0].text).toContain('the domain name archive.example.com and press Disable');
    await hours(1);
    expect(b.mails).toHaveLength(2);
    sent = 1e6;
    await hours(30);
    expect(b.mails).toHaveLength(2);
  });

  it('is told with the next look if the notice could not be sent, and a question without an answer stops nothing else', async () => {
    const { b, hours } = bench(() => 50e9);
    const send = b.mails.push.bind(b.mails);
    b.mails.push = () => {
      throw new Error('The notice could not be sent.');
    };
    expect(await hours(1)).toEqual(['page traffic']);
    b.mails.push = send;
    expect(await hours(1)).toEqual([]);
    expect(b.mails).toHaveLength(1);

    const silent = bench(async () => {
      throw new Error('no answer');
    });
    const c = await silent.b.connect();
    expect(await silent.hours(1)).toEqual(['page traffic']);
    expect(silent.b.started).toContainEqual({ do: 'capture', connection: c.id });
  });

  it('is asked of the numbers of CloudFront for the last 24 hours', async () => {
    const m = mockClient(CloudWatchClient);
    m.on(GetMetricDataCommand).resolves({ MetricDataResults: [{ Id: 'sent', Values: [5e9, 7e9, 1] }] });
    const client = new CloudWatchClient({ region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    const now = new Date('2026-03-02T12:07:00Z');
    expect(await pageTraffic(client, async () => 'E123', () => now)()).toBe(12e9 + 1);
    const asked = m.commandCalls(GetMetricDataCommand)[0].args[0].input;
    expect(asked.EndTime!.getTime() - asked.StartTime!.getTime()).toBe(24 * HOUR);
    expect(asked.MetricDataQueries![0].MetricStat).toMatchObject({ Stat: 'Sum', Metric: { Namespace: 'AWS/CloudFront', MetricName: 'BytesDownloaded', Dimensions: [{ Name: 'DistributionId', Value: 'E123' }, { Name: 'Region', Value: 'Global' }] } });
    m.on(GetMetricDataCommand).resolves({ MetricDataResults: [{ Id: 'sent', Values: [] }] });
    expect(await pageTraffic(client, async () => 'E123')()).toBe(0);
    // While the first setup is under way there is no page yet.
    const none = (name: string) => pageTraffic(client, async () => { throw Object.assign(new Error('no'), { name }); })();
    expect(await none('ParameterNotFound')).toBeUndefined();
    await expect(none('AccessDeniedException')).rejects.toThrow();
  });
});
