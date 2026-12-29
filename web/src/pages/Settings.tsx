import { useMemo, useState } from 'react';
import { Button, Card, CheckboxToggle, Combobox, ConfirmModal, InlineAlert, ListHeader } from '../ui';
import type { Job, RebuildUnderWay, SettingsView } from '../../../core/client/types.js';
import { post, put, words } from '../lib/api';
import { everyOptions, quietOptions } from '../lib/fields';
import { useTitle, useWork } from '../lib/hooks';
import { guideAt } from '../lib/links';
import { Link } from '../lib/router';
import { useArchive } from '../lib/session';
import { Copy } from '../parts/copy';
import { JobLine, useJob } from '../parts/job';
import { useSignOut } from '../parts/signout';
import { Facts, Fault, Out } from '../parts/states';

/** Every time zone the browser knows, and the one that is saved. */
export function zoneOptions(now: string): Array<{ value: string; label: string }> {
  let all: string[] = [];
  try { all = Intl.supportedValuesOf('timeZone'); } catch { /* an old browser: only what is known */ }
  let here = '';
  try { here = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { /* the same */ }
  return [...new Set([...all, 'UTC', now, here].filter(Boolean))].sort().map((z) => ({ value: z, label: z.replace(/_/g, ' ') }));
}

function Install() {
  return (
    <Card title="Open it like an app">
      <ul className="as-list">
        <li><strong>Android:</strong> open this page in Chrome, then the menu, then "Add to Home screen" and "Install". After that you can send screenshots here with the phone's Share button.</li>
        <li><strong>iPhone:</strong> open this page in Safari, press Share, then "Add to Home Screen". Screenshots are sent under Upload.</li>
        <li><strong>Computer:</strong> in Chrome or Edge press the install symbol in the address bar.</li>
      </ul>
      <p className="as-weak as-small as-gap-top">Tick "Stay signed in on this device" at the next sign-in, and sharing takes only a few taps.</p>
    </Card>
  );
}

export function Settings() {
  useTitle('Settings');
  const { settings: s, setSettings } = useArchive();
  const out = useSignOut();
  const { busy, run } = useWork();
  const [fault, setFault] = useState<string | null>(null);
  const [ask, setAsk] = useState<'new' | 'again' | null>(null);
  const [first, setFirst] = useState<Job | null>(null);
  const { job, error } = useJob(first);
  const zones = useMemo(() => zoneOptions(s.timeZone), [s.timeZone]);
  const save = (change: Partial<SettingsView>): void => { void run('save', async () => { setFault(null); setSettings(await put<SettingsView>('/api/settings', change)); return 'Saved.'; }, (e) => { setFault(words(e)); return true; }); };
  const going = job?.state === 'waiting' || job?.state === 'working';
  return (
    <div className="as-page as-narrow">
      <ListHeader icon="standard:settings" title="Settings" status="Each change is saved at once" />
      {fault ? <Fault text={fault} /> : null}
      <Card title="Notices">
        <div className="as-form">
          {s.noticesOff ? <InlineAlert variant="warning">{s.noticesOff}</InlineAlert> : null}
          <Facts of={[{ label: 'They go to', value: s.ownerEmail || 'Nobody: no e-mail address is set' }]} />
          <p>{s.mode === 'local' ? 'The local mode sends no e-mail. It writes a line into the file notices.jsonl of its folder' : 'You get an e-mail'} when a connection breaks, and when nothing new came for longer than you say below.</p>
          <div className="as-row"><Button disabled={busy !== null} onClick={() => void run('test', async () => { await post('/api/settings/test-notice'); return s.mode === 'local' ? 'Written into the file notices.jsonl. The local mode sends no e-mail.' : 'Sent. Look into your mail in a minute.'; })}>Send a test notice</Button></div>
          <p className="as-weak as-small">{s.mode === 'local' ? 'In AWS the address is chosen in the setup.' : 'To change the address, run the setup again. The first notice comes only after you confirmed the subscription in the e-mail from AWS.'}</p>
        </div>
      </Card>
      <Card title="Copying">
        <div className="as-form">
          <div className="as-fields">
            <Combobox label="How often to look" options={everyOptions(s.everyMinutes, 1440)} value={String(s.everyMinutes)} disabled={busy !== null} onChange={(v) => { if (v) save({ everyMinutes: Number(v) }); }} />
            <Combobox label="Tell me when nothing new comes" options={quietOptions(s.quietDays)} value={String(s.quietDays)} disabled={busy !== null} onChange={(v) => { if (v) save({ quietDays: Number(v) }); }} />
            <Combobox label="Time zone" searchable options={zones} value={s.timeZone} disabled={busy !== null} onChange={(v) => { if (v) save({ timeZone: v }); }} />
          </div>
          <p className="as-weak as-small">A connection with its own choice keeps it.</p>
          <CheckboxToggle label="Read the words in pictures, so that the search finds them" checked={s.readPictures} disabled={busy !== null} onChange={(readPictures) => save({ readPictures })} onText="On" offText="Off" />
        </div>
      </Card>
      <Card title="Search">
        <div className="as-form">
          <p>If the search seems to miss something, it can be made new from the stored copies. The copies themselves are only read.</p>
          <div><Button disabled={busy !== null || going} onClick={() => setAsk('new')}>Make the search new</Button></div>
          {job ? <JobLine job={job} error={error} /> : null}
        </div>
      </Card>
      <Card title="Addresses of this archive">
        <div className="as-form">
          <Copy named label="Address of this page" value={s.address} />
          <Copy named label="Return address for sign-ins" value={s.returnAddress} />
          <Copy named label="Place where files come in" value={s.intakePlace} />
          <Facts of={[{ label: 'Domain for copies by e-mail', value: s.mailDomain ?? 'None. It can be added in the setup.' }]} />
        </div>
      </Card>
      <Install />
      <Card title="About">
        <div className="as-form">
          <Facts of={[{ label: 'Version', value: s.version }, { label: 'Runs', value: s.mode === 'local' ? 'On this computer, to try it out' : 'In your AWS account' }, { label: 'What it costs', value: s.mode === 'local' ? 'Nothing' : <>AWS charges you by use. <Out href={guideAt('README')}>See the estimate</Out>. The real amount stands in your AWS bill.</> }, { label: 'Help', value: <Out href={guideAt('README')}>Read the guides</Out> }, { label: 'Licences', value: <a href="/assets/licences.txt" target="_blank" rel="noopener">Programs and icons of others in this page</a> }]} />
          <p className="as-weak as-small">This archive saves copies. By itself it doesn't make a firm meet SEC, FINRA or state recordkeeping rules.</p>
          <div className="as-row"><Link href="/guide" className="slds-button slds-button_neutral">Setup guide</Link><Button onClick={out.press}>Sign out</Button></div>
        </div>
      </Card>
      {out.question}
      {ask ? (
        <ConfirmModal title={ask === 'again' ? 'Begin again?' : 'Make the search new?'} confirmLabel={ask === 'again' ? 'Begin again' : 'Make the search new'} busy={busy !== null} onCancel={() => setAsk(null)} onConfirm={() => void run('rebuild', async () => {
          const r = await post<Job | RebuildUnderWay>('/api/index/rebuild', { again: ask === 'again' });
          if ('underWay' in r) { setAsk('again'); return; }
          setFirst(r);
          setAsk(null);
        })}>
          <p>{ask === 'again' ? 'The search is being made new already, and the new one comes into use by itself. Beginning again throws away what it has so far and starts with the first item. That is only needed if you deleted an item since.' : 'With a large archive this can take some hours, and it costs a little at AWS. Searching works in the meantime.'}</p>
        </ConfirmModal>
      ) : null}
    </div>
  );
}
