import { useMemo, useState } from 'react';
import { Badge, Button, Card, CheckboxGroup, Combobox, Illustration } from '../ui';
import type { ConnectionList, ConnectionView, GuideView, ServiceCard, ServiceList } from '../../../core/client/types.js';
import { put } from '../lib/api';
import { useGet, useTitle, useWork } from '../lib/hooks';
import { go, Link, useQuery } from '../lib/router';
import { automaticSentence, choicesOf, howFar, isEntered, laterSentence, notFor, planFor, QUESTIONS, setUpOf, type SetUp } from '../lib/services';
import { useArchive } from '../lib/session';
import { statusOf } from '../lib/show';
import { Await, MarkBadge } from '../parts/states';

/** Where a chosen way is set up. */
export const placeOf = (c: Pick<ServiceCard, 'id' | 'add' | 'device'>): string => (c.add === 'device' && c.device ? `/devices?add=${c.device}` : `/connections/add/${c.id}?guide=1`);

const listOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function Questions({ cards, first, onDone }: { readonly cards: readonly ServiceCard[]; readonly first: Readonly<Record<string, unknown>>; readonly onDone: (answers: Record<string, string[]>) => void }) {
  const [answers, setAnswers] = useState<Record<string, string[]>>(() => Object.fromEntries(QUESTIONS.map((q) => [q.id, listOf(first[q.id])])));
  const n = Object.values(answers).flat().length;
  return (
    <>
      <p className="as-lead">Tick what you use. The guide then picks the most automatic way for each one, and you set them up one after the other.</p>
      {QUESTIONS.map((q) => {
        const { common, more } = choicesOf(q, cards);
        const chosen = answers[q.id] ?? [];
        if (!common.length && !more.length) return null;
        const keep = (part: readonly string[], now: string[]): void => setAnswers((a) => ({ ...a, [q.id]: [...(a[q.id] ?? []).filter((x) => !part.includes(x)), ...now] }));
        return (
          <Card key={q.id} title={q.title}>
            <div className="as-form">
              {common.length ? <CheckboxGroup label={q.title} hideLabel options={common.map((c) => ({ value: c, label: c }))} value={chosen.filter((c) => common.includes(c))} onChange={(now) => keep(common, now)} /> : null}
              {more.length ? <Combobox label="Something else" multiple pills searchable options={more.map((m) => ({ value: m, label: m }))} value={chosen.filter((c) => more.includes(c))} onChange={(now) => keep(more, now)} placeholder={`Search ${more.length} more`} /> : null}
              {[...common, ...chosen.filter((c) => more.includes(c))].map((c) => { const no = notFor(c); return no ? <p key={c} className="as-weak as-small"><strong>{c}:</strong> {no}</p> : null; })}
            </div>
          </Card>
        );
      })}
      <div className="as-row"><Button variant="brand" disabled={!n} onClick={() => onDone(answers)}>Show my list</Button><span className="as-weak">{n ? `${n} chosen` : 'Nothing chosen yet'}</span></div>
    </>
  );
}

/** How far one line of the list is, and where it goes on. */
function How({ c, state, by, next }: { readonly c: ServiceCard; readonly state: SetUp; readonly by: ConnectionView | null; readonly next: boolean }) {
  if (state === 'done') return <Badge tone="success">Done</Badge>;
  const look = next ? 'brand' : 'neutral';
  if (!by) return <Button variant={look} onClick={() => go(placeOf(c))}>{c.add === 'not-possible' ? 'What you can do' : c.add === 'upload' ? 'How it works' : 'Set up'}</Button>;
  const open = (words: string, at = `/connections/${by.id}?guide=1`) => <Button variant={look} onClick={() => go(at)}>{words}</Button>;
  if (state === 'device') return <><Badge tone="warning">Waiting for the device</Badge>{open('Open Devices', `/devices?open=${by.device}`)}</>;
  if (state === 'sign-in') return <><Badge tone="warning">Not signed in yet</Badge>{open('Go on')}</>;
  if (state === 'problem') return <><Badge tone={statusOf(by.status).tone}>{statusOf(by.status).word}</Badge>{open('Open it')}</>;
  return <><Badge>{by.pulls ? 'Waiting for the first copy' : 'Waiting for the first message'}</Badge>{open('Open it')}</>;
}

function Plan({ names, cards, list, onBack, onFinish, busy }: { readonly names: readonly string[]; readonly cards: readonly ServiceCard[]; readonly list: ConnectionList; readonly onBack: () => void; readonly onFinish: () => void; readonly busy: boolean }) {
  const { settings } = useArchive();
  const plan = useMemo(() => planFor(names, cards), [names, cards]);
  const lines = plan.map((c) => ({ c, ...setUpOf(c, list.connections) }));
  const done = lines.filter((l) => l.state === 'done').length;
  const next = lines.find((l) => !isEntered(l.state) && (l.by !== null || (l.c.add !== 'not-possible' && l.c.add !== 'upload')));
  if (!plan.length) return <Card><Illustration title="Nothing is chosen yet" action={<Button variant="brand" onClick={onBack}>Choose what you use</Button>}>Tick what you use, and the guide makes your list.</Illustration></Card>;
  return (
    <>
      <p className="as-lead"><strong>{automaticSentence(plan)}</strong> {done} of {plan.length} {done === 1 ? 'is' : 'are'} set up. {laterSentence(plan, settings.mode !== 'local')}</p>
      <Card title="Your list">
        <ul className="as-plan">
          {lines.map((l) => (
            <li key={l.c.id}>
              <div className="as-plan-text"><strong>{l.c.service}</strong><span className="as-weak">{l.c.way}</span><span>{l.c.add === 'not-possible' ? l.c.reason : l.c.copies}</span>{notFor(l.c.service) && !isEntered(l.state) ? <span className="as-weak as-small">{notFor(l.c.service)}</span> : null}</div>
              <div className="as-row"><MarkBadge mark={l.c.mark} possible={l.c.add !== 'not-possible'} /><How c={l.c} state={l.state} by={l.by} next={l === next} /></div>
            </li>
          ))}
        </ul>
      </Card>
      <div className="as-row"><Button onClick={onBack}>Change my choice</Button><Button variant={next ? 'neutral' : 'brand'} disabled={busy} onClick={onFinish}>{next ? 'Finish later' : 'Finish'}</Button></div>
    </>
  );
}

export function GuidePage() {
  useTitle('Setup guide');
  const guide = useGet<GuideView>('/api/guide');
  const services = useGet<ServiceList>('/api/services');
  // What waits for its first message is looked at again.
  const connections = useGet<ConnectionList>('/api/connections', (d) => (d?.connections.some((x) => howFar(x) !== 'done') ? 10 : null));
  // One "Try again" asks once more for everything that failed.
  const again = (): void => { for (const x of [guide, services, connections]) if (x.error) x.reload(); };
  const { settings } = useArchive();
  const [query, setQuery] = useQuery();
  const { busy, run } = useWork();
  const saved = guide.data?.answers ?? {};
  const names = listOf(saved.names);
  const choosing = query.get('step') !== 'list' && (names.length === 0 || query.get('step') === 'choose');

  const save = (answers: Readonly<Record<string, unknown>>, finished: boolean, after: () => void): void => {
    void run('save', async () => { guide.set(await put<GuideView>('/api/guide', { answers, finished })); after(); });
  };
  return (
    <div className="as-page as-narrow">
      <header className="as-guide-head"><div><h1>Set up your archive</h1><p className="as-weak">Copies of your messages, {settings.mode === 'local' ? 'on this computer, to try it out' : 'in your own AWS account'}. {settings.timeZone === 'UTC' ? null : <>Days are counted in the time zone {settings.timeZone.replace(/_/g, ' ')}; you can change it under <Link href="/settings">Settings</Link>.</>}</p></div>
        <Button onClick={() => save({ ...saved, skipped: true }, true, () => go('/connections'))} disabled={busy !== null || !guide.data}>Skip the guide</Button></header>
      <Await of={{ ...guide, reload: again }} what="the guide">{() => <Await of={{ ...services, reload: again }} what="the list of services">{(s) => <Await of={{ ...connections, reload: again }} what="your connections">{(list) => (choosing
        ? <Questions cards={s.services} first={saved} onDone={(a) => save({ ...a, names: Object.values(a).flat() }, false, () => setQuery({ step: 'list' }, false))} />
        : <Plan names={names} cards={s.services} list={list} busy={busy !== null} onBack={() => setQuery({ step: 'choose' }, false)} onFinish={() => save(saved, true, () => go('/connections'))} />)}</Await>}</Await>}</Await>
      <p className="as-weak as-small">This archive saves copies. By itself it doesn't make a firm meet SEC, FINRA or state recordkeeping rules.</p>
    </div>
  );
}
