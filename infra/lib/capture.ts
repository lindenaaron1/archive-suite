import { Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';
import { makeFunction, type FunctionSettings, type Rights, type Shared } from './function.js';

const LONGEST = Duration.minutes(15);
/** New accounts can't have more than this. */
const MOST_MEMORY = 3008;

/** The connectors that need a browser. None of them has a key. */
export const BROWSER_CONNECTORS = ['website'] as const;

/** The clock and everything it starts: copying, the search index, reading words in pictures, and longer jobs. */
export class CaptureStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps & { readonly shared: Shared }) {
    super(scope, id, props);
    const { shared } = props;
    /** Started again by the clock, so AWS itself doesn't repeat anything. */
    const worker = (name: string, s: FunctionSettings): lambda.Function => {
      const f = makeFunction(this, name, shared, s);
      f.configureAsyncInvoke({ retryAttempts: 0, maxEventAge: Duration.minutes(5) });
      return f;
    };

    const dispatch = worker('dispatch', {
      memory: 512,
      timeout: Duration.seconds(50),
      rights: { index: { remove: ['exports'] }, start: ['capture', 'capture-browser', 'index', 'read-text', 'work'], notify: true, traffic: true },
    });
    new events.Rule(this, 'EveryMinute', { description: 'Archive Suite: starts what is due', schedule: events.Schedule.rate(Duration.minutes(1)), targets: [new targets.LambdaFunction(dispatch, { retryAttempts: 0, maxEventAge: Duration.minutes(1) })] });

    const copying: Rights = {
      archive: { read: ['items'], write: ['items'] },
      // hooks: webhook requests that wait to be worked off.
      intake: { read: ['intake', 'hooks'], remove: ['intake', 'hooks'] },
      secrets: { read: ['connection'], write: ['connection'] },
      start: ['index'],
      notify: true,
    };
    worker('capture', { memory: 1024, timeout: LONGEST, storage: 2048, rights: copying });
    // The browser opens pages that strangers wrote, as one process without walls inside. So its function holds no key, and
    // reaches only what its own connections stored. It can't ask for the names of the others' files either.
    const pages = BROWSER_CONNECTORS.map((id) => `items/${id}`);
    worker('capture-browser', { memory: MOST_MEMORY, timeout: LONGEST, storage: 2048, x86: true, rights: { archive: { read: pages, write: pages, list: false }, start: ['index'], notify: true } });
    worker('index', {
      memory: MOST_MEMORY,
      timeout: LONGEST,
      storage: 4096,
      rights: { archive: { read: ['items'] }, index: { read: ['search', 'text'], write: ['search'], remove: ['search'] }, start: ['read-text'] },
    });
    worker('read-text', {
      memory: MOST_MEMORY,
      timeout: LONGEST,
      // It reads pictures that strangers sent. What it read goes into the search with the clock's next turn.
      rights: { archive: { read: ['items'] }, index: { read: ['text'], write: ['text'] } },
    });
    worker('work', {
      memory: 2048,
      timeout: LONGEST,
      storage: 10_240, // the search keeps its copies of the index there
      rights: {
        archive: { read: ['items'], write: ['items'] },
        // device: items of a phone or computer with large files, and those files.
        intake: { read: ['uploads', 'device'], remove: ['uploads', 'device'] },
        index: { read: ['search', 'exports'], write: ['exports'] },
        start: ['index'],
      },
    });

    // The program watches the connections; these two watch the program.
    const notice = new SnsAction(shared.core.topic);
    new cloudwatch.Alarm(this, 'ClockStopped', {
      alarmDescription: 'Archive Suite: the clock that starts the copying has stood still for 30 minutes. Run the setup once more.',
      metric: dispatch.metricInvocations({ period: Duration.minutes(30), statistic: 'Sum' }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    }).addAlarmAction(notice);
    new cloudwatch.Alarm(this, 'ClockFails', {
      alarmDescription: 'Archive Suite: the clock that starts the copying has failed again and again. Run the setup once more.',
      metric: dispatch.metricErrors({ period: Duration.minutes(30), statistic: 'Sum' }),
      threshold: 10,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notice);
  }
}
