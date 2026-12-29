import { useState } from 'react';
import { Button } from '../ui';
import type { ConnectionView, Step } from '../../../core/client/types.js';
import { post } from '../lib/api';
import { useWork } from '../lib/hooks';
import { guideAt } from '../lib/links';
import { Copy } from './copy';
import { Out } from './states';

const NAMES: Readonly<Record<NonNullable<Step['copy']>, string>> = { 'webhook-address': 'Webhook address', 'webhook-key': 'Webhook key', 'return-address': 'Return address', 'mail-address': 'E-mail address for copies', folder: 'Folder in S3' };

/** The key for signed webhooks. It is asked for only when the person wants to see it. */
export function WebhookKey({ connection }: { readonly connection: string }) {
  const [key, setKey] = useState<string | null>(null);
  const { busy, run } = useWork();
  if (key) return <Copy value={key} label={NAMES['webhook-key']} />;
  return <div><Button disabled={busy !== null} onClick={() => void run('key', async () => { setKey((await post<{ key: string }>(`/api/connections/${encodeURIComponent(connection)}/webhook-key`)).key); })}>Show the key</Button></div>;
}

interface Props {
  readonly steps: readonly Step[];
  /** The address known before a connection exists. */
  readonly returnAddress?: string;
  readonly connection?: Pick<ConnectionView, 'id' | 'addresses'>;
}
function Value({ copy, returnAddress, connection }: { readonly copy: NonNullable<Step['copy']> } & Omit<Props, 'steps'>) {
  const a = connection?.addresses;
  const value = { 'webhook-address': a?.webhook, 'webhook-key': undefined, 'return-address': a?.signInReturn ?? returnAddress, 'mail-address': a?.mail, folder: a?.folder }[copy];
  if (value) return <Copy value={value} label={NAMES[copy]} />;
  if (copy === 'webhook-key' && connection && a?.webhook) return <WebhookKey connection={connection.id} />;
  if (!connection) return <p className="as-weak">{NAMES[copy]}: you get it here as soon as the connection is added.</p>;
  return <p className="as-weak">{NAMES[copy]}: {copy === 'mail-address' ? <>this archive has no e-mail domain yet. Run the setup again and name a domain of your own. <Out href={guideAt('MAIL-GUIDE')}>Read how, step by step</Out></> : 'not needed for the way you chose.'}</p>;
}

/** Numbered instructions, with links to the service's own pages and values to copy. */
export function Steps({ steps, ...rest }: Props) {
  if (!steps.length) return null;
  return (
    <ol className="as-steps">
      {steps.map((s, i) => (
        <li key={i}><span className="as-step-no" aria-hidden="true">{i + 1}</span><div className="as-step">
          <p>{s.text}</p>
          {s.link ? <p><Out href={s.link.url}>{s.link.label}</Out></p> : null}
          {s.copy ? <Value copy={s.copy} {...rest} /> : null}
        </div></li>
      ))}
    </ol>
  );
}
