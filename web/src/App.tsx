import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppRail, Button, GlobalHeader, GlobalSearch, SfArea, Spinner, type RailItem } from './ui';
import type { ConnectionList, GuideView, SettingsView } from '../../core/client/types.js';
import { put, SIGNED_OUT } from './lib/api';
import { useGet } from './lib/hooks';
import { go, Link, match, useHere } from './lib/router';
import { leftAs } from './lib/search-memory';
import { ArchiveContext, useSession, type Archive as ArchiveOf } from './lib/session';
import { AddService } from './pages/AddService';
import { Archive } from './pages/Archive';
import { ConnectionPage } from './pages/ConnectionPage';
import { Connections } from './pages/Connections';
import { Devices } from './pages/Devices';
import { GuidePage } from './pages/Guide';
import { ItemPage } from './pages/ItemPage';
import { NotFound } from './pages/NotFound';
import { ServicePage } from './pages/ServicePage';
import { Settings } from './pages/Settings';
import { SignInPage } from './pages/SignIn';
import { Upload } from './pages/Upload';
import { Work } from './pages/Work';
import { Guard } from './parts/broken';
import { Fault } from './parts/states';
import { useSignOut } from './parts/signout';
import { UploadLine, UploadProvider } from './parts/uploading';

const NAV: readonly RailItem[] = [
  { id: 'connections', label: 'Connections', icon: 'utility:connected_apps', href: '/connections' },
  { id: 'archive', label: 'Archive', icon: 'utility:database', href: '/archive' },
  { id: 'upload', label: 'Upload', icon: 'utility:upload', href: '/upload' },
  { id: 'devices', label: 'Devices', icon: 'utility:desktop_and_phone', href: '/devices' },
  { id: 'settings', label: 'Settings', icon: 'utility:settings', href: '/settings' },
];

export const Logo = () => <Link href="/" className="as-logo" aria-label="Archive Suite, first page"><img src="/logo.svg" alt="" />Archive Suite</Link>;

function HeaderSearch() {
  const { href, path, query } = useHere();
  const q = path === '/archive' ? query.get('q') ?? '' : '';
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q, href]);
  return <GlobalSearch value={text} onChange={setText} groups={[]} onPick={() => undefined} onSubmit={(t) => go(t.trim() ? `/archive?q=${encodeURIComponent(t.trim())}` : '/archive')} placeholder="Search the archive" moreWords="Search the archive for" />;
}

function Frame({ noZone, children }: { /** The time zone of the person couldn't be saved. */ readonly noZone: boolean; readonly children: ReactNode }) {
  const { path, href } = useHere();
  const out = useSignOut();
  const part = path.split('/')[1] || 'connections';
  // A new page starts at its top. Only the search a person comes back to stays where it was.
  const top = useRef(href);
  top.current = href;
  const before = useRef(path);
  useEffect(() => {
    const main = document.getElementById('sf-main');
    if (!leftAs(top.current)) main?.scrollTo(0, 0);
    // The keyboard and a screen reader go along to the new page.
    // Not out of a window that opened together with the page: it has taken the cursor already.
    if (before.current !== path && !main?.contains(document.activeElement) && !document.activeElement?.closest('[role=dialog]')) main?.focus({ preventScroll: true });
    before.current = path;
  }, [path]);
  return (
    <div className="sf-frame as-frame">
      <a className="as-skip" href="#sf-main" onClick={(e) => { e.preventDefault(); document.getElementById('sf-main')?.focus(); }}>Go to the content</a>
      <div id="sf-navigation" className="as-rail" tabIndex={-1}><AppRail label="Pages" current={part} items={NAV.map((n) => ({ ...n, onSelect: () => go(n.href!) }))} /></div>
      <GlobalHeader skipLinks={false} logo={<Logo />} search={<HeaderSearch />} actions={[
        { id: 'guide', label: 'Setup guide', icon: 'utility:help', onPress: () => go('/guide') },
        { id: 'out', label: 'Sign out', icon: 'utility:logout', onPress: out.press },
      ]} />
      <div className="as-main"><UploadLine />{noZone ? <p className="as-uploading" role="status"><span>Your time zone couldn't be saved, so times are shown in UTC.</span> <Link href="/settings">Choose it under Settings</Link></p> : null}<main className="sf-frame-main" id="sf-main" tabIndex={-1}>{children}</main></div>
      {out.question}
    </div>
  );
}

/** The first page: the setup guide until something is set up, then the connections. */
function First() {
  const guide = useGet<GuideView>('/api/guide');
  const list = useGet<ConnectionList>('/api/connections');
  const ready = (guide.data || guide.error) && (list.data || list.error);
  useEffect(() => { if (ready) go(guide.data && !guide.data.finished && list.data?.connections.length === 0 ? '/guide' : '/connections', true); }, [ready, guide.data, list.data]);
  return <div className="as-wait"><Spinner label="Opening your archive" /></div>;
}

const PAGES: ReadonlyArray<readonly [string, (p: Readonly<Record<string, string>>) => ReactNode]> = [
  ['/', () => <First />],
  ['/guide', () => <GuidePage />],
  ['/connections', () => <Connections />],
  ['/connections/add', () => <AddService />],
  ['/connections/add/:id', (p) => <ServicePage key={p.id} id={p.id!} />],
  ['/connections/:id', (p) => <ConnectionPage key={p.id} id={p.id!} />],
  ['/archive', () => <Archive />],
  ['/archive/work', () => <Work />],
  ['/archive/:id', (p) => <ItemPage key={p.id} id={p.id!} />],
  ['/upload', () => <Upload />],
  ['/devices', () => <Devices />],
  ['/settings', () => <Settings />],
];
export function pageFor(path: string): ReactNode {
  for (const [pattern, page] of PAGES) { const p = match(pattern, path); if (p) return page(p); }
  return <NotFound />;
}

export const Starting = ({ error, again }: { readonly error: string | null; readonly again: () => void }) => (
  <main className="as-gate"><div className="as-gate-card">{error ? <Fault text={error} again={again} /> : <div className="as-wait"><Spinner label="Opening your archive" /></div>}</div></main>
);

function Open() {
  const { path } = useHere();
  const loaded = useGet<SettingsView>('/api/settings');
  const { signOut } = useSession();
  const { data, set } = loaded;
  // The very first time, on whichever page: days are counted where the person is, not in the time zone of the server.
  const asked = useRef(false);
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    const mine = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (asked.current || !data || data.timeZoneSet || !mine) return;
    asked.current = true;
    put<SettingsView>('/api/settings', { timeZone: mine }).then(set, () => setRefused(true));
  }, [data, set]);
  const archive = useMemo<ArchiveOf | null>(() => (data ? { settings: data, setSettings: set, zone: data.timeZone || 'UTC' } : null), [data, set]);
  if (!archive) return <><Starting error={loaded.error} again={loaded.reload} />{loaded.error ? <p className="as-gate-out"><Button variant="base" onClick={() => void signOut()}>Sign out</Button></p> : null}</>;
  return (
    <ArchiveContext value={archive}>
      <SfArea className="as" timeZone={archive.zone}><UploadProvider><Frame noZone={refused && !archive.settings.timeZoneSet}><Guard at={path}>{pageFor(path)}</Guard></Frame></UploadProvider></SfArea>
    </ArchiveContext>
  );
}

/**
 * When a sign-in ends by itself, the questions of the next one lie over the page. The page below stays as it was: with what
 * was typed, and with an upload that is on its way.
 */
export function App() {
  const { step, open } = useSession();
  const asks = step.ask !== 'nothing';
  const last = useRef<Element | null>(null);
  useEffect(() => {
    const note = (): void => { if (document.activeElement?.closest('.as-below')) last.current = document.activeElement; };
    window.addEventListener(SIGNED_OUT, note);
    return () => window.removeEventListener(SIGNED_OUT, note);
  }, []);
  useEffect(() => { if (!asks && last.current instanceof HTMLElement) { last.current.focus(); last.current = null; } }, [asks]);
  return <>{open ? <div className={asks ? 'as-below as-below_hidden' : 'as-below'} inert={asks}><Open /></div> : null}{asks ? <div className={open ? 'as-over' : undefined}><SignInPage /></div> : null}</>;
}
