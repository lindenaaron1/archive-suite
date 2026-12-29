import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge, Button, Card, Checkbox, ConfirmModal, Icon, InlineAlert, Input, ListHeader, MenuButton, Modal, Section } from '../ui';
import type { DeviceKey, DeviceType, DeviceView, LeftOut } from '../../../core/client/types.js';
import { del, get, patch, post, put, words } from '../lib/api';
import { againWords, DEVICE_KINDS, deviceState, isDeviceType, isOnlyHere, leftOutWords, neverUsed } from '../lib/devices';
import { useGet, useTitle, useWork } from '../lib/hooks';
import { guideAt, RELEASES } from '../lib/links';
import { Link, useQuery } from '../lib/router';
import { useArchive } from '../lib/session';
import { ago, count, when } from '../lib/show';
import { Guard } from '../parts/broken';
import { Copy } from '../parts/copy';
import { Await, Facts, Out } from '../parts/states';

const at = (d: Pick<DeviceView, 'id'>): string => `/api/devices/${encodeURIComponent(d.id)}`;

/** Asks before a person's messages go to the archive again. Only a computer still has the older ones, to bring them too. */
function AgainWindow({ device, who, busy, onClose, onYes }: { readonly device: DeviceView; readonly who: LeftOut; readonly busy: boolean; readonly onClose: () => void; readonly onYes: (older: boolean) => void }) {
  const [older, setOlder] = useState(false);
  const name = who.name || who.number;
  return (
    <ConfirmModal title={`Archive ${name} again?`} confirmLabel="Archive again" startOnCancel busy={busy} onCancel={onClose} onConfirm={() => onYes(older)}>
      <div className="as-form">
        <p>{againWords(device, who)}</p>
        {device.type === 'iphone' && !neverUsed(device, who) ? <Checkbox label="Also the older messages that were left out" checked={older} onChange={setOlder} /> : null}
      </div>
    </ConfirmModal>
  );
}

/** The numbers whose messages are never copied. `onTyped`: whether something stands in the boxes that wasn't added yet. */
function LeftOutList({ device, onChange, onTyped }: { readonly device: DeviceView; readonly onChange: (l: readonly LeftOut[]) => void; readonly onTyped?: (typed: boolean) => void }) {
  const { zone } = useArchive();
  const [number, setNumber] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { busy, run } = useWork();
  const [again, setAgain] = useState<LeftOut | null>(null);
  const typed = Boolean(number.trim() || name.trim());
  useEffect(() => { onTyped?.(typed); }, [typed, onTyped]);
  const say = async (body: { number: string; name?: string; out: boolean; older?: boolean }): Promise<void> => { onChange((await put<{ leftOut: readonly LeftOut[] }>(`${at(device)}/left-out`, body)).leftOut); };
  const add = (): void => {
    if (!number.trim()) { setError('Enter a phone number or an address.'); return; }
    void run('add', async () => { await say({ number: number.trim(), ...(name.trim() ? { name: name.trim() } : {}), out: true }); setNumber(''); setName(''); setError(null); }, (e) => { setError(words(e)); return true; });
  };
  return (
    <div className="as-form">
      {device.leftOut.length ? (
        <ul className="as-file-list">{device.leftOut.map((l) => <li key={l.number}><div className="as-file-text"><strong>{l.name ? `${l.name}, ${l.number}` : l.number}</strong><span className="as-weak as-small">Left out since {when(l.since, zone)}</span></div><Button disabled={busy !== null} onClick={() => setAgain(l)} aria-label={`Archive ${l.name || l.number} again`}>Archive again</Button></li>)}</ul>
      ) : <p className="as-weak">Nobody is left out.</p>}
      <form className="as-form" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <div className="as-fields"><Input label="Number or address" value={number} onChange={setNumber} error={error} placeholder="(555) 555-0100" /><Input label="Name" value={name} onChange={setName} maxLength={100} /></div>
        <div><Button type="submit" disabled={busy !== null}>Leave out</Button></div>
      </form>
      {again ? <AgainWindow device={device} who={again} busy={busy !== null} onClose={() => setAgain(null)}
        onYes={(older) => void run(again.number, async () => { await say({ number: again.number, out: false, older }); setAgain(null); return `Messages with ${again.name || again.number} are archived again.`; })} /> : null}
    </div>
  );
}

/** First the numbers to leave out, then the code. The code is shown once. */
function KeyWindow({ first, fresh, onClose }: { readonly first: DeviceKey; readonly fresh: boolean; readonly onClose: () => void }) {
  const { settings } = useArchive();
  const [device, setDevice] = useState(first.device);
  const [typed, setTyped] = useState(false);
  /** How often "Go on" was pressed with something typed. */
  const [held, setHeld] = useState(0);
  // With empty boxes the reminder is over; the next number is typed in peace.
  const onTyped = useCallback((on: boolean) => { setTyped(on); if (!on) setHeld(0); }, []);
  // On a phone the end of the window lies out of sight, and "Go on" would seem to do nothing.
  const reminder = useRef<HTMLDivElement>(null);
  useEffect(() => { if (held) reminder.current?.scrollIntoView({ block: 'nearest' }); }, [held]);
  const [step, setStep] = useState<'left-out' | 'key'>(fresh && first.device.type !== 'browser' ? 'left-out' : 'key');
  const kind = DEVICE_KINDS[device.type];
  const seen = useRef(first.device.seenAt);
  const came = device.seenAt !== undefined && device.seenAt !== seen.current;
  useEffect(() => {
    if (step !== 'key' || came) return;
    let on = true;
    let t: ReturnType<typeof setTimeout>;
    // Asked again only after the last answer came.
    const next = (): void => { t = setTimeout(() => { get<DeviceView>(at(first.device)).then((d) => { if (on) setDevice(d); }, () => undefined).finally(() => { if (on) next(); }); }, 4000); };
    next();
    return () => { on = false; clearTimeout(t); };
  }, [step, came, first]);
  const picture = useMemo(() => `data:image/svg+xml;utf8,${encodeURIComponent(first.qr)}`, [first.qr]);
  if (step === 'left-out') {
    return (
      <Modal title="Is there anybody to leave out?" onClose={onClose} footer={<Button variant="brand" onClick={() => { if (typed) setHeld((n) => n + 1); else setStep('key'); }}>Go on</Button>}>
        <div className="as-form">
          <p>For example a doctor, a lawyer or your family. Enter their numbers before the first messages are copied: the archive deletes nothing afterwards.</p>
          {first.device.leftOut.length ? <InlineAlert variant="info">These numbers are left out on your other devices, so they are left out here too.</InlineAlert> : null}
          <LeftOutList device={device} onChange={(leftOut) => setDevice((d) => ({ ...d, leftOut }))} onTyped={onTyped} />
          {held && typed ? <div ref={reminder}><InlineAlert variant="error">This number isn't left out yet. Press "Leave out", or empty the boxes.</InlineAlert></div> : null}
        </div>
      </Modal>
    );
  }
  return (
    <Modal title={`Connect "${device.name}"`} onClose={onClose} footer={<Button variant="brand" onClick={onClose}>{came ? 'Done' : 'Close'}</Button>}>
      <div className="as-form">
        {device.type === 'android' && isOnlyHere(settings.address) ? <InlineAlert variant="warning">This archive runs only on this computer ({settings.address}). A phone can't reach it there.</InlineAlert> : null}
        <p>{kind.paste}</p>
        <p><Out href={RELEASES}>Download it from the Releases page</Out>. <Out href={guideAt(kind.guide)}>Read the guide, one page</Out></p>
        {device.type === 'android' ? <img className="as-qr" src={picture} alt="Code for the app on the phone" /> : null}
        <Copy area value={first.line} label="Line to paste" />
        <p className="as-weak">This is the key of the device, and it is shown only now. Give it to nobody. If you lose it, make a new key.</p>
        {came ? <InlineAlert variant="success"><span role="status">It is connected.</span></InlineAlert> : <p role="status" className="as-weak">Waiting for the first word from it. You can close this window; it goes on without it.</p>}
      </div>
    </Modal>
  );
}

function AddWindow({ type, onClose, onKey }: { readonly type: DeviceType; readonly onClose: () => void; readonly onKey: (k: DeviceKey) => void }) {
  const kind = DEVICE_KINDS[type];
  const [name, setName] = useState('');
  const [allowed, setAllowed] = useState(false);
  const [ask, setAsk] = useState(false);
  const { busy, run } = useWork();
  const add = (): void => { if (!allowed) { setAsk(true); return; } void run('add', async () => { onKey(await post<DeviceKey>('/api/devices', { type, name: name.trim() || kind.start, allowed: true })); }); };
  return (
    <Modal title={kind.add} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="brand" disabled={busy !== null} onClick={add}>{busy ? 'One moment' : 'Go on'}</Button></>}>
      <div className="as-form">
        <p>{kind.what}</p>
        <Input label="Name" value={name} onChange={setName} placeholder={kind.start} hint="How you want to find it in the list." maxLength={80} />
        <Checkbox label={type === 'browser' ? 'I save only pages that I have the right to archive.' : 'These messages are mine, or I have the right to archive them.'} checked={allowed} onChange={(on) => { setAllowed(on); setAsk(false); }} error={ask ? 'Confirm this first.' : null} />
      </div>
    </Modal>
  );
}

type Asked = { readonly what: 'rename' | 'new-key' | 'remove'; readonly device: DeviceView } | null;

function DeviceCard({ d, open, onOpen, onAsk, onChange }: { readonly d: DeviceView; readonly open: boolean; readonly onOpen: (on: boolean) => void; readonly onAsk: (a: Asked) => void; readonly onChange: (d: DeviceView) => void }) {
  const { zone } = useArchive();
  const kind = DEVICE_KINDS[d.type] ?? DEVICE_KINDS.browser;
  const state = deviceState(d, zone);
  const place = useRef<HTMLDivElement>(null);
  const start = useRef(open);
  useEffect(() => { if (start.current) place.current?.scrollIntoView({ block: 'nearest' }); }, []);
  const problems = d.report?.problems ?? [];
  return (
    <div ref={place}>
      <Card title={<span className="as-row"><Icon name={kind.icon} size="small" />{d.name || kind.name}<Badge tone={state.tone}>{state.word}</Badge></span>}
        actions={<MenuButton icon="utility:down" label={`Actions for ${d.name || kind.name}`} items={[{ id: 'rename', label: 'Rename', onSelect: () => onAsk({ what: 'rename', device: d }) }, { id: 'key', label: 'Make a new key', onSelect: () => onAsk({ what: 'new-key', device: d }) }, { id: 'remove', label: 'Remove', destructive: true, onSelect: () => onAsk({ what: 'remove', device: d }) }]} />}>
        <div className="as-form">
          <p>{state.text} {!d.seenAt ? <Button variant="base" onClick={() => onAsk({ what: 'new-key', device: d })}>{d.type === 'android' ? 'Show a new code' : 'Show a new line'}</Button> : null}</p>
          {problems.length ? <InlineAlert variant="warning"><ul className="as-plain as-fault">{problems.map((p, i) => <li key={i}>{p}</li>)}</ul></InlineAlert> : null}
          <Section title="Details" open={open} onToggle={onOpen}>
            <div className="as-form">
              <Facts of={[
                { label: 'What it sends', value: kind.what },
                { label: 'Added', value: when(d.createdAt, zone) },
                d.report?.waiting === undefined ? null : { label: 'Still waiting on it', value: count(d.report.waiting) },
                d.type === 'browser' ? null : { label: 'Newest item from it', value: ago(d.report?.lastItemAt, zone, 'None yet') },
                { label: 'Program', value: [d.report?.version, d.report?.os].filter(Boolean).join(', ') || 'Not known yet' },
                { label: 'Copies', value: <Link href={`/connections/${d.connection}`}>Open its connection</Link> },
              ]} />
              {d.type === 'browser' ? null : <><h3>Left out: {leftOutWords(d.leftOut ?? [])}</h3><LeftOutList device={{ ...d, leftOut: d.leftOut ?? [] }} onChange={(leftOut) => onChange({ ...d, leftOut })} /></>}
            </div>
          </Section>
        </div>
      </Card>
    </div>
  );
}

export function Devices() {
  useTitle('Devices');
  const [query, setQuery] = useQuery();
  const list = useGet<{ devices: readonly DeviceView[] }>('/api/devices', 30);
  const { busy, run } = useWork();
  const [asked, setAsked] = useState<Asked>(null);
  const [name, setName] = useState('');
  const [key, setKey] = useState<{ readonly key: DeviceKey; readonly fresh: boolean } | null>(null);
  const add = query.get('add');
  const openId = query.get('open');
  const ask = (a: Asked): void => { setAsked(a); setName(a?.device.name ?? ''); };
  const closeKey = (): void => { setKey(null); list.reload(); };
  const kinds = Object.entries(DEVICE_KINDS) as ReadonlyArray<[DeviceType, (typeof DEVICE_KINDS)[DeviceType]]>;
  return (
    <div className="as-page as-narrow">
      <ListHeader icon="standard:connected_apps" title="Devices" status="Phones, computers and browsers that send to this archive" />
      <Card title="Add a device">
        <ul className="as-ways">{kinds.map(([type, k]) => <li key={type}><Icon name={k.icon} size="small" /><div><p>{k.what}</p><Button onClick={() => setQuery({ add: type })}>{k.add}</Button></div></li>)}</ul>
      </Card>
      <Await of={list} what="your devices">{({ devices }) => (devices.length ? devices.map((d) => (
        <Guard key={d.id} at={d.id} small="This device can't be shown."><DeviceCard d={d} open={openId === d.id} onOpen={(on) => setQuery({ open: on ? d.id : null })} onAsk={ask} onChange={(next) => list.set({ devices: devices.map((x) => (x.id === next.id ? next : x)) })} /></Guard>
      )) : <Card><p className="as-weak">No device yet.</p></Card>)}</Await>
      {isDeviceType(add) && !key ? <AddWindow type={add} onClose={() => setQuery({ add: null })} onKey={(k) => { setKey({ key: k, fresh: true }); setQuery({ add: null }); list.reload(); }} /> : null}
      {key ? <KeyWindow key={key.key.line} first={key.key} fresh={key.fresh} onClose={closeKey} /> : null}
      {asked?.what === 'rename' ? (
        <Modal title="Rename" onClose={() => setAsked(null)} footer={<><Button onClick={() => setAsked(null)}>Cancel</Button><Button variant="brand" disabled={!name.trim() || busy !== null} onClick={() => void run('rename', async () => { await patch(at(asked.device), { name: name.trim() }); setAsked(null); list.reload(); return 'Saved.'; })}>Save</Button></>}>
          <Input label="Name" value={name} onChange={setName} maxLength={80} required autoFocus />
        </Modal>
      ) : null}
      {asked?.what === 'new-key' ? (
        <ConfirmModal title="Make a new key?" confirmLabel="Make a new key" busy={busy !== null} onCancel={() => setAsked(null)} onConfirm={() => void run('key', async () => { const k = await post<DeviceKey>(`${at(asked.device)}/new-key`); setAsked(null); setKey({ key: k, fresh: !asked.device.seenAt }); })}>
          <p>The old key stops working at once. "{asked.device.name}" sends nothing until you give it the new one. What waits on it isn't lost.</p>
        </ConfirmModal>
      ) : null}
      {asked?.what === 'remove' ? (
        <ConfirmModal title={`Remove "${asked.device.name}"?`} confirmLabel="Remove" destructive startOnCancel busy={busy !== null} onCancel={() => setAsked(null)} onConfirm={() => void run('remove', async () => { await del(at(asked.device)); setAsked(null); list.reload(); return 'Removed.'; })}>
          <p>Its key stops working at once, and nothing new comes from it. Everything that was copied stays in the archive.</p>
        </ConfirmModal>
      ) : null}
    </div>
  );
}
