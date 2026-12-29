import { useEffect, useMemo, useState } from 'react';
import { Badge, Button, Card, InlineAlert, MenuButton, Modal, RecordHeader, Section, Spinner, Tabs, fileIcon, fileSize, Icon, type IconName } from '../ui';
import type { CheckAnswer, Item, ItemView, Job } from '../../../core/client/types.js';
import { get, post } from '../lib/api';
import { useGet, useTitle, useWork } from '../lib/hooks';
import { remarksOf, versionName } from '../lib/item';
import { mailPage } from '../lib/mail';
import { Link, openedFrom, returnTo } from '../lib/router';
import { lastSearch } from '../lib/search-memory';
import { useArchive } from '../lib/session';
import { count, kindName, labelOf, person, sentWhen, wayName, when } from '../lib/show';
import { Guard } from '../parts/broken';
import { JobLine, useJob } from '../parts/job';
import { Await, Facts, Fault, Out } from '../parts/states';
import { NotFound } from './NotFound';

type File = Item['files'][number];
interface FileLink { readonly url: string; readonly name: string; readonly type: string; readonly download: boolean }
const fileAt = (id: string, path: string, download: boolean): string => `/api/items/${id}/file?path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`;

/** Gets a fresh address and hands the file to the browser. */
export async function saveFile(id: string, path: string): Promise<void> {
  const l = await get<FileLink>(fileAt(id, path, true));
  const a = document.createElement('a');
  a.href = l.url;
  a.download = l.name;
  document.body.append(a);
  a.click();
  a.remove();
}

const shown = (type: string): boolean => /^(image|audio|video)\/|^application\/pdf$/.test(type.split(';')[0]!.trim());

function Viewer({ id, file, onClose }: { readonly id: string; readonly file: File; readonly onClose: () => void }) {
  const link = useGet<FileLink>(fileAt(id, file.path, false));
  const [bad, setBad] = useState(false);
  const { run } = useWork();
  const save = (): void => { void run('save', () => saveFile(id, file.path)); };
  const type = link.data?.type ?? file.type;
  const no = <InlineAlert variant="info">{link.data?.download ? 'The archive opens this kind of file only as a download.' : 'This browser can\'t show this file. Download it to open it.'}</InlineAlert>;
  return (
    <Modal title={file.name || 'File'} size="large" onClose={onClose} footer={<><Button onClick={onClose}>Close</Button><Button variant="brand" onClick={save}>Download</Button></>}>
      {link.error ? <Fault text={link.error} again={link.reload} /> : !link.data ? <div className="as-wait"><Spinner label="Opening the file" /></div>
        : bad || link.data.download ? no
          : type.startsWith('image/') ? <img className="as-view" src={link.data.url} alt={file.name} onError={() => setBad(true)} />
            : type.startsWith('audio/') ? <audio className="as-view" src={link.data.url} controls onError={() => setBad(true)} />
              : type.startsWith('video/') ? <video className="as-view" src={link.data.url} controls onError={() => setBad(true)} />
                : <iframe className="as-view as-view_page" src={link.data.url} title={file.name} />}
    </Modal>
  );
}

function Files({ item, onOpen }: { readonly item: Item; readonly onOpen: (f: File) => void }) {
  const { busy, run } = useWork();
  const files = item.files ?? [];
  return (
    <Card title="Files">
      <ul className="as-file-list">
        {files.map((f) => (
          <li key={f.path}>
            <Icon name={fileIcon(f.name)} />
            <div className="as-file-text">
              {shown(f.type) ? <Button variant="base" className="as-left" onClick={() => onOpen(f)}>{f.name || f.path}</Button> : <strong>{f.name || f.path}</strong>}
              <span className="as-weak as-small">{f.role === 'original' ? 'Original, exactly as it came' : 'Attachment'}, {fileSize(f.size)}{f.typeAsSent ? `. The sender called its type "${f.typeAsSent}"` : ''}</span>
              <span className="as-weak as-hash">SHA-256 {f.sha256}</span>
            </div>
            <Button disabled={busy !== null} onClick={() => void run(f.path, () => saveFile(item.id, f.path))} aria-label={`Download ${f.name || f.path}`}>Download</Button>
          </li>
        ))}
      </ul>
      {item.missing?.length ? <InlineAlert variant="warning"><p>The service no longer had {item.missing.length === 1 ? 'this file' : 'these files'}:</p><ul className="as-list">{item.missing.map((m, i) => <li key={i}><strong>{m.name}</strong>: {m.reason}</li>)}</ul></InlineAlert> : null}
    </Card>
  );
}

function CheckCard({ item }: { readonly item: Item }) {
  const [answer, setAnswer] = useState<CheckAnswer | null>(null);
  const [started, setStarted] = useState<Job | null>(null);
  const { job, error } = useJob(started);
  const { busy, run } = useWork();
  const bad = answer?.files.filter((f) => !f.ok) ?? [];
  return (
    <Card title="Check" actions={<Button disabled={busy !== null} onClick={() => void run('check', async () => {
      setAnswer(null); setStarted(null);
      const r = await post<CheckAnswer | { job: Job }>(`/api/items/${item.id}/check`);
      if ('job' in r) setStarted(r.job); else setAnswer(r);
    })}>{busy === 'check' ? 'Checking' : 'Check'}</Button>}>
      <div className="as-form">
        <p>When a file was stored, its fingerprint (the SHA-256 value) was written down. This makes it anew and compares: if one letter had changed, it would differ. It is no proof for others: an administrator of your AWS account could change both.</p>
        {answer ? (answer.ok ? <InlineAlert variant="success"><span role="status">The item is exactly as stored. {answer.files.length === 1 ? 'Its file was' : `All ${count(answer.files.length)} files were`} compared.</span></InlineAlert>
          : <InlineAlert variant="error"><p>The item is not as it was stored:</p><ul className="as-list">{bad.map((f) => <li key={f.path}><strong>{f.name}</strong>: {f.found === null ? 'the file is missing' : 'its content changed'}</li>)}</ul></InlineAlert>) : null}
        {job ? <JobLine job={job} error={error} /> : null}
      </div>
    </Card>
  );
}

function Formatted({ id }: { readonly id: string }) {
  const mail = useGet<{ html: string | null }>(`/api/items/${id}/html`);
  const shown = useMemo(() => (mail.data?.html ? mailPage(mail.data.html) : null), [mail.data]);
  const [open, setOpen] = useState(false);
  if (mail.error) return <Fault text={mail.error} again={mail.reload} />;
  if (!mail.data) return <div className="as-wait"><Spinner label="Opening the e-mail" /></div>;
  if (!shown) return <p className="as-weak">This e-mail has no formatted text, or it is too large to be shown. Download the original to see all of it.</p>;
  return <><iframe className="as-mail" sandbox="" srcDoc={shown.page} title="The e-mail as it was formatted" /><p className="as-weak as-small">Links and pictures from outside are switched off here. The stored e-mail is unchanged.</p>
    {shown.links.length ? <Section title={shown.links.length === 1 ? 'Where its link leads' : `Where its ${count(shown.links.length)} links lead`} open={open} onToggle={setOpen}><ul className="as-list as-fault">{shown.links.map((l, i) => <li key={i}><strong>{l.words}</strong>: {l.address}</li>)}</ul></Section> : null}</>;
}

const isMail = (item: Item): boolean => (item.files ?? []).some((f) => f.role === 'original' && f.type.startsWith('message/rfc822'));

function Content({ view }: { readonly view: ItemView }) {
  const { item, pictures } = view;
  const [tab, setTab] = useState('text');
  const plain = (
    <>
      {item.text ? <div className="as-text">{item.text}</div> : pictures.texts.length ? null : <p className="as-weak">{item.kind === 'deletion' ? 'The service said that this was deleted. The copies made before stay in the archive.' : 'It has no text of its own. Its files stand below.'}</p>}
      {item.textCut ? <p className="as-weak">The text is longer than what is shown here. The original holds all of it.</p> : null}
    </>
  );
  return (
    <Card title={item.kind !== 'file' ? 'Text' : item.byHand && item.text ? 'Note' : 'Words'}>
      {isMail(item) ? <Tabs label="Text" value={tab} onChange={setTab} tabs={[{ id: 'text', label: 'Plain text', content: plain }, { id: 'mail', label: 'As it was formatted', content: tab === 'mail' ? <Formatted id={item.id} /> : null }]} /> : plain}
      {pictures.texts.length ? <div className="as-read">{pictures.texts.map((t) => <div key={t.path}><h3>Words in {t.name}</h3><div className="as-text">{t.text}</div></div>)}<p className="as-weak as-small">{pictures.note}</p></div> : null}
      {view.unread === undefined ? <p className="as-weak">Which files of this item the search could read isn't known at the moment, because a file of the search can't be read. If it stays so, choose Settings, then Make the search new.</p> : view.unread.length ? <ul className="as-list as-weak as-gap-top">{view.unread.map((u, i) => <li key={i}>{u.name}: {u.reason}</li>)}</ul> : null}
    </Card>
  );
}

function Versions({ view }: { readonly view: ItemView }) {
  const { zone } = useArchive();
  if (view.versions.length < 2 && !view.deletedAt && !view.backAt) return null;
  return (
    <Card title="Versions"><ol className="as-log">{view.versions.map((v, i) => {
      const own = view.item.onDay !== undefined || (view.item.byHand && v.kind === 'file');
      const name = versionName(view.versions, i, view.item.byHand);
      return <li key={v.id}>{own ? null : <span className="as-weak as-small">{when(v.sentAt, zone)}</span>}<span>{v.id === view.item.id ? <strong>{name} (this one)</strong> : <Link href={`/archive/${v.id}`}>{name}</Link>}<span className="as-weak as-small"> copied on {when(v.capturedAt, zone, 'a day that is not known')}</span></span></li>;
    })}</ol></Card>
  );
}

const ICONS: Readonly<Record<string, IconName>> = { call: 'standard:call', recording: 'standard:call_history', post: 'standard:post', file: 'standard:file', deletion: 'standard:record_delete', edit: 'standard:record_update' };
const value = (name: string, v: string | number | boolean, zone: string) => (typeof v === 'boolean' ? (v ? 'Yes' : 'No') : name === 'fromUpload' && /^[0-9a-f]{64}$/.test(String(v)) ? <Link href={`/archive/${v}`}>The uploaded file</Link> : typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? when(v, zone, v) : /^https?:\/\//i.test(String(v)) ? <Out href={String(v)}>{String(v)}</Out> : String(v));

function Page({ view }: { readonly view: ItemView }) {
  const { zone } = useArchive();
  const { item } = view;
  const [open, setOpen] = useState<File | null>(null);
  const [started, setStarted] = useState<Job | null>(null);
  const { job, error } = useJob(started);
  const { busy, run } = useWork();
  const remarks = remarksOf(item.extra);
  const title = item.title?.trim() || (item.sender?.name || item.sender?.address ? `${kindName(item.kind)} from ${item.sender.name || item.sender.address}` : `${kindName(item.kind)} without a title`);
  const kind = view.versions.find((v) => v.id === item.id)?.completes ? 'Complete now' : kindName(item.kind);
  return (
    <>
      <RecordHeader icon={ICONS[item.kind] ?? 'standard:messaging_session'} objectLabel={item.service} title={title}
        afterTitle={<span className="as-row"><Badge>{kind}</Badge>{item.byHand ? <Badge tone="warning">Uploaded by hand</Badge> : null}{view.deletedAt ? <Badge tone="error">Deleted at the service</Badge> : null}{remarks.doubt ? <Badge tone="warning">Sender not certain</Badge> : null}</span>}
        actions={<div className="as-row"><Button variant="brand" icon="utility:download" disabled={busy !== null} onClick={() => void run('zip', async () => { setStarted(null); setStarted(await post<Job>('/api/exports', { ids: [item.id] })); })}>Download</Button>
          <MenuButton icon="utility:down" label="Download single files" items={[...(item.files ?? []).map((f) => ({ id: f.path, label: f.name || f.path, onSelect: () => void run(f.path, () => saveFile(item.id, f.path)) })), { id: 'json', label: 'item.json', onSelect: () => void run('json', () => saveFile(item.id, 'item.json')) }]} /></div>} />
      {view.deletedAt ? <InlineAlert variant="warning">This was deleted at the service on {when(view.deletedAt, zone, 'a day that is not known')}. The copy stays here.</InlineAlert> : null}
      {view.backAt && !view.deletedAt ? <InlineAlert variant="info">This was deleted at the service, and is there again since {when(view.backAt, zone, 'a day that is not known')}.</InlineAlert> : null}
      {remarks.doubt ? <InlineAlert variant="warning">{remarks.doubt}</InlineAlert> : null}
      {remarks.unread !== undefined ? <InlineAlert variant="info">This is kept whole, exactly as it came. It couldn't be read into single messages.{remarks.unread ? ` ${remarks.unread}` : ''}</InlineAlert> : null}
      {job ? <Card title="Download"><JobLine job={job} error={error} /></Card> : null}
      <div className="as-cols">
        <div className="as-stack"><Guard at={item.id} small="This text can't be shown. Download the item to read it."><Content view={view} /></Guard><Files item={item} onOpen={setOpen} /></div>
        <div className="as-stack">
          <Card title="Details"><Facts of={[
            { label: item.sentAtKnown ? (item.kind === 'file' ? 'Date' : 'Sent') : 'Date', value: item.sentAtKnown ? sentWhen(item, zone) : item.byHand ? 'Not known' : 'The service gives none' },
            { label: item.byHand ? 'Uploaded by hand' : 'Copied', value: when(item.capturedAt, zone) },
            item.sender ? { label: 'From', value: person(item.sender) } : null,
            item.recipients?.length ? { label: 'To', value: <ul className="as-plain">{item.recipients.map((p, i) => <li key={i}>{person(p)}</li>)}</ul> } : null,
            item.direction ? { label: 'Direction', value: { in: 'Received', out: 'Sent', internal: 'Inside' }[item.direction] ?? 'Not known' } : null,
            item.conversation ? { label: 'Conversation', value: <>{item.conversation.name ? `${item.conversation.name}. ` : ''}<Link href={`/archive?conversation=${encodeURIComponent(item.conversation.id)}&service=${encodeURIComponent(item.connector)}&order=oldest`}>Show all of it</Link></> } : null,
            { label: 'Account', value: item.account || 'Not known' },
            { label: 'Connection', value: item.connection?.id && item.connection.id !== 'upload' ? <Link href={`/connections/${item.connection.id}`}>{item.connection.name}</Link> : item.connection?.name ?? 'Not known' },
            { label: 'How it came in', value: wayName(item.way) },
            ...remarks.facts.map(([k, v]) => ({ label: labelOf(k), value: value(k, v, zone) })),
          ]} /></Card>
          <Versions view={view} />
          <CheckCard item={item} />
          <Card title="Where it lies"><Facts of={[{ label: 'Folder in the archive bucket', value: <span className="as-hash">{view.folder}</span> }, { label: 'SHA-256 of item.json', value: <span className="as-hash">{view.itemJsonSha256}</span> }, { label: item.byHand ? 'Number' : 'Number at the service', value: <span className="as-hash">{item.sourceId}</span> }]} /></Card>
        </div>
      </div>
      {open ? <Viewer id={item.id} file={open} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

export function ItemPage({ id }: { readonly id: string }) {
  const of = useGet<ItemView>(`/api/items/${encodeURIComponent(id)}`);
  useTitle(of.data?.item.title || 'Item');
  useEffect(() => { document.getElementById('sf-main')?.scrollTo(0, 0); }, [id]);
  if (of.status === 404) return <NotFound what="item" back="/archive" />;
  // The search this item was opened from; without one the whole archive.
  const from = openedFrom();
  const search = from && /^\/archive(\?|$)/.test(from) ? from : lastSearch();
  return <div className="as-page"><p><Link href={search ?? '/archive'} onClick={(e) => { if (search && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.button === 0) { e.preventDefault(); returnTo(search); } }}>{search ? 'Back to the results' : 'Go to the archive'}</Link></p><Await of={of} what="the item">{(v) => <Page key={v.item.id} view={v} />}</Await></div>;
}
