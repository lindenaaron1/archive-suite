/** Who gets the notices, as Amazon SNS knows it. The setup and the page both ask. */
import { ListSubscriptionsByTopicCommand, type ListSubscriptionsByTopicCommandOutput, type SNSClient } from '@aws-sdk/client-sns';
import type { NoticeState } from './types.js';

export interface Subscriber {
  /** In small letters. */
  readonly email: string;
  readonly state: NoticeState;
  /** Only of one that is on. */
  readonly arn?: string;
}

/** The e-mail addresses of a topic. One whose notices were ended is still listed for a while, or is gone. */
export async function subscribers(client: SNSClient, TopicArn: string): Promise<Subscriber[]> {
  const all: Subscriber[] = [];
  let NextToken: string | undefined;
  do {
    const r: ListSubscriptionsByTopicCommandOutput = await client.send(new ListSubscriptionsByTopicCommand({ TopicArn, NextToken }));
    for (const s of r.Subscriptions ?? []) {
      if (s.Protocol !== 'email') continue;
      const email = (s.Endpoint ?? '').toLowerCase();
      if (s.SubscriptionArn?.startsWith('arn:')) all.push({ email, state: 'on', arn: s.SubscriptionArn });
      else all.push({ email, state: s.SubscriptionArn === 'PendingConfirmation' ? 'waits' : 'off' });
    }
    NextToken = r.NextToken;
  } while (NextToken);
  return all;
}

/** One address may stand there more than once: ended, and made anew. The best of them counts. */
export function stateOf(all: readonly Subscriber[], email: string): NoticeState {
  const mine = all.filter((s) => s.email === email.toLowerCase()).map((s) => s.state);
  return mine.includes('on') ? 'on' : mine.includes('waits') ? 'waits' : 'off';
}
