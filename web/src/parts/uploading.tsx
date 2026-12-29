// The upload lives above the pages: it goes on while the person looks at something else.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Job, UploadForm, UploadKind, UploadLook, UploadPlan } from '../../../core/client/types.js';
import { ApiError, del, get, post, throughSignIn, words } from '../lib/api';
import { useStay, useWork } from '../lib/hooks';
import { ConfirmModal } from '../ui';
import { plainName } from '../lib/names';
import { Link, useHere } from '../lib/router';
import { count } from '../lib/show';
import { addFiles, FileGone, newUpload, readChoices, sameFile, sendFile, startReading, withAccount, withDayFirst, workOf, type Arrived, type Chosen, type Known, type Reading } from '../lib/upload';
import { useJob } from './job';

export interface Sent { readonly bytes: number; readonly state: 'waits' | 'sends' | 'there' | 'failed'; readonly error?: string; /** It has to be chosen again. */ readonly gone?: boolean }
type Phase = 'choose' | 'send' | 'look' | 'offer' | 'keep';
const EMPTY: UploadForm = { what: 'other' };

export interface Uploading {
  readonly phase: Phase;
  readonly form: UploadForm;
  readonly setForm: (change: Partial<UploadForm>) => void;
  readonly what: UploadKind | null;
  readonly setWhat: (w: UploadKind | null) => void;
  readonly files: readonly Chosen[];
  readonly refused: readonly string[];
  /** `handed`: another app or web page sent them here. */
  readonly add: (more: readonly File[], handed?: boolean) => void;
  readonly remove: (id: number) => void;
  /** The person pressed Upload once: what is missing is said now. */
  readonly asked: boolean;
  readonly start: () => void;
  readonly sent: Readonly<Record<number, Sent>>;
  /** Files that weren't sent, once nothing is on its way any more. */
  readonly failed: readonly number[];
  /** Said beside the bar, for example that everything is sent once more. */
  readonly note: string | null;
  readonly tryAgain: () => void;
  readonly replace: (n: number, file: File) => void;
  readonly error: string | null;
  readonly setError: (e: string | null) => void;
  readonly lookAgain: () => void;
  readonly looks: readonly Known[];
  readonly reading: Readonly<Record<number, Reading>>;
  readonly setReading: (n: number, change: Partial<Reading>) => void;
  /** Said once for all files whose dates don't show it. */
  readonly setDayFirst: (on: boolean) => void;
  /** Gives the account of this file to all files of the same service. */
  readonly setAccountForAll: (n: number) => void;
  readonly keep: () => void;
  /** The archive doesn't know this upload any more. */
  readonly lost: boolean;
  /** Keep was sent. Without an answer to it the files may be in the archive. */
  readonly tried: boolean;
  readonly job: Job | null;
  readonly jobError: string | null;
  readonly busy: boolean;
  readonly cancel: () => void;
  /** Asks whether to stop. */
  readonly askToStop: () => void;
  /** Until `goOn` nothing is kept, because the person is being asked. False: the archive is taking the files up already. */
  readonly hold: () => boolean;
  readonly goOn: () => void;
  /** The archive is being told to keep the files. That can't be stopped any more. */
  readonly keeping: boolean;
  readonly again: () => void;
  /** Something would be lost now if the window closed or the person signed out. */
  readonly open: boolean;
}
const Context = createContext<Uploading | null>(null);
export function useUploading(): Uploading {
  const u = useContext(Context);
  if (!u) throw new Error('No upload around this page');
  return u;
}

export function UploadProvider({ children }: { readonly children: ReactNode }) {
  const [form, setForm] = useState<UploadForm>(EMPTY);
  const [what, setWhat] = useState<UploadKind | null>(null);
  const [files, setFiles] = useState<readonly Chosen[]>([]);
  const [refused, setRefused] = useState<readonly string[]>([]);
  const [phase, setPhase] = useState<Phase>('choose');
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const [plan, setPlan] = useState<UploadPlan | null>(null);
  const [sent, setSent] = useState<Readonly<Record<number, Sent>>>({});
  const [looks, setLooks] = useState<readonly Known[]>([]);
  const [reading, setReading] = useState<Readonly<Record<number, Reading>>>({});
  const [lost, setLost] = useState(false);
  const [tried, setTried] = useState(false);
  const [first, setFirst] = useState<Job | null>(null);
  const { job, error: jobError } = useJob(first);
  const { busy, run } = useWork();
  const [asking, setAsking] = useState(false);
  const [keeping, setKeeping] = useState(false);
  const told = useRef(false);
  /** Open while the person is asked whether to stop: files that arrive wait for the answer. */
  const gate = useRef<{ readonly wait: Promise<void>; readonly open: () => void } | null>(null);
  const goOn = useCallback((): void => { setAsking(false); gate.current?.open(); gate.current = null; }, []);
  const hold = (): boolean => {
    if (told.current) return false;
    if (!gate.current) { let done = (): void => undefined; const wait = new Promise<void>((ok) => { done = ok; }); gate.current = { wait, open: done }; }
    return true;
  };
  const arrived = useRef(new Map<number, Arrived>());
  const stop = useRef(new AbortController());
  /** The work there was before Keep was pressed; null when that isn't known. */
  const before = useRef<ReadonlySet<string> | null>(null);
  const open = !lost && (phase === 'send' || phase === 'look' || phase === 'offer');
  useStay(open);
  // Without an upload that can be stopped there is nothing to ask, and the next one begins without the question.
  useEffect(() => { if (!open) goOn(); }, [open, goOn]);
  // Only signing out takes this away.
  useEffect(() => () => stop.current.abort(), []);

  const list = useRef(files);
  list.current = files;
  const add = useCallback((more: readonly File[], handed = false) => { const r = addFiles(list.current, more, handed); list.current = r.files; setRefused(r.refused); setFiles(r.files); }, []);
  const place = (p: UploadPlan): string => `/api/uploads/${encodeURIComponent(p.id)}`;
  /** A new piece of work; what was going on before is stopped. */
  const begin = (): AbortSignal => { stop.current.abort(); stop.current = new AbortController(); return stop.current.signal; };
  // What is left over of an upload that isn't wanted is deleted by itself after some days.
  const drop = (p: UploadPlan): void => { void del(place(p)).catch(() => undefined); };

  const follow = (work: Job): void => { setFirst(work); setPhase('keep'); };
  const workNow = async (): Promise<readonly Job[]> => (await get<{ jobs: readonly Job[] }>('/api/jobs')).jobs;
  /** The work of this upload, if the archive took it up and only its answer didn't come. */
  const takenUp = async (): Promise<Job | null> => {
    const known = before.current;
    return known ? workNow().then((jobs) => workOf(jobs, known, list.current.map((c) => plainName(c.file.name))), () => null) : null;
  };
  const isGone = (e: unknown): boolean => e instanceof ApiError && e.status === 404;
  const keep = async (p: UploadPlan, known: readonly Known[], signal: AbortSignal): Promise<void> => {
    while (gate.current) await gate.current.wait;
    signal.throwIfAborted();
    told.current = true;
    setKeeping(true);
    setTried(true);
    try {
      follow(await throughSignIn(() => post<Job>(`${place(p)}/keep`, { read: readChoices(known, reading) }), signal));
    } catch (e) {
      signal.throwIfAborted();
      const work = await takenUp();
      signal.throwIfAborted();
      if (work) { follow(work); return; }
      if (isGone(e)) setLost(true);
      throw e;
    } finally { told.current = false; setKeeping(false); }
  };
  const look = async (p: UploadPlan, signal: AbortSignal): Promise<void> => {
    setPhase('look');
    setError(null);
    try {
      const work = tried ? await takenUp() : null;
      signal.throwIfAborted();
      if (work) { follow(work); return; }
      if (!tried) before.current = await throughSignIn(workNow, signal).then((jobs) => new Set(jobs.map((j) => j.id)), () => null);
      const { files: found } = await throughSignIn(() => get<{ files: readonly UploadLook[] }>(`${place(p)}/look`), signal);
      signal.throwIfAborted();
      const known = found.filter((f): f is Known => f.reader !== undefined);
      setLooks(known);
      setReading(Object.fromEntries(known.map((f) => [f.n, startReading(f)])));
      if (known.length) setPhase('offer'); else await keep(p, [], signal);
    } catch (e) { if (!signal.aborted) { if (isGone(e)) setLost(true); setError(words(e)); } }
  };
  /** Sends the files with these numbers; three small ones at a time. */
  const send = async (p: UploadPlan, all: readonly Chosen[], numbers: readonly number[]): Promise<void> => {
    const signal = begin();
    const set = (n: number, s: Partial<Sent>): void => { if (!signal.aborted) setSent((x) => ({ ...x, [n]: { ...(x[n] ?? { bytes: 0, state: 'waits' }), ...s } })); };
    for (const n of numbers) set(n, { state: 'waits', error: undefined, gone: undefined });
    setPhase('send');
    const queue = [...numbers];
    let failed = 0;
    const worker = async (): Promise<void> => {
      for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
        const at = n;
        const one = p.files.find((f) => f.n === at);
        const parts = arrived.current.get(at) ?? new Map<number, string>();
        arrived.current.set(at, parts);
        set(at, { state: 'sends' });
        try {
          if (!one) throw new Error('The archive has no place for this file. Start again.');
          await sendFile(p.id, one, all[at]!.file, parts, { signal, onSent: (bytes) => set(at, { bytes }) });
          set(at, { state: 'there' });
        } catch (e) {
          if (signal.aborted) return;
          failed += 1;
          set(at, { state: 'failed', error: words(e), gone: e instanceof FileGone });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, numbers.length) }, worker));
    if (!signal.aborted && !failed) await look(p, signal);
  };
  /** Asks for a place for all files and sends them. */
  const sendAll = async (all: readonly Chosen[], kind: UploadKind): Promise<void> => {
    const signal = begin();
    const p = await throughSignIn(() => post<UploadPlan>('/api/uploads', newUpload({ ...form, what: kind }, all)), signal);
    // Stopped while the archive made the places.
    if (signal.aborted) { drop(p); signal.throwIfAborted(); }
    setPlan(p);
    before.current = null;
    arrived.current.clear();
    setSent({});
    void send(p, all, all.map((_, n) => n));
  };
  const start = (): void => {
    setAsked(true);
    if (!what || !files.length) { if (files.length) setTimeout(() => document.querySelector<HTMLElement>('main [aria-invalid="true"]')?.focus(), 0); return; }
    setError(null);
    setNote(null);
    void run('start', () => sendAll(files, what), (e) => { setError(words(e)); return true; });
  };
  const working = Object.values(sent).some((s) => s.state === 'sends' || s.state === 'waits');
  const failed = working ? [] : Object.entries(sent).filter(([, s]) => s.state === 'failed').map(([n]) => Number(n));
  const replace = (n: number, file: File): void => {
    if (!plan || !what) return;
    const wrong = addFiles([], [file]).refused[0];
    if (wrong) { setSent((x) => ({ ...x, [n]: { ...x[n]!, error: wrong } })); return; }
    const before = files[n]!.file;
    const all = files.map((c, i) => (i === n ? { ...c, file } : c));
    setFiles(all);
    // The same file at another place goes on where it was. A changed one needs another place in the archive.
    if (sameFile(before, file)) { void send(plan, all, failed); return; }
    setNote('This file isn\'t the same as before, so all files are sent once more.');
    void run('start', async () => { const old = plan; await sendAll(all, what); drop(old); }, (e) => { setSent((x) => ({ ...x, [n]: { ...x[n]!, error: words(e) } })); return true; });
  };
  const cancel = (): void => {
    stop.current.abort();
    goOn();
    if (plan) drop(plan);
    setPlan(null); setPhase('choose'); setSent({}); setError(null); setNote(null); setLooks([]); setLost(false); setTried(false);
  };
  const again = (): void => { setPhase('choose'); setFiles([]); setRefused([]); setPlan(null); setSent({}); setLooks([]); setReading({}); setLost(false); setTried(false); setFirst(null); setError(null); setNote(null); setAsked(false); setForm(EMPTY); setWhat(null); arrived.current.clear(); };

  const value: Uploading = {
    phase, form, setForm: (change) => setForm((f) => ({ ...f, ...change })), what, setWhat, files, refused, add, remove: (id) => setFiles((f) => f.filter((x) => x.id !== id)),
    asked, start, sent, failed, note, tryAgain: () => { if (plan) void send(plan, files, failed); }, replace, error, setError, lookAgain: () => { if (plan) void look(plan, stop.current.signal); },
    looks, reading, setReading: (n, change) => setReading((all) => ({ ...all, [n]: { ...all[n]!, ...change } })), setDayFirst: (on) => setReading((all) => withDayFirst(looks, all, on)), setAccountForAll: (n) => setReading((all) => withAccount(looks, all, n)),
    keep: () => { if (plan) void run('keep', () => keep(plan, looks, stop.current.signal), isGone); }, lost, tried, job, jobError, busy: busy !== null, cancel, askToStop: () => { if (hold()) setAsking(true); }, hold, goOn, keeping, again, open,
  };
  return (
    <Context value={value}>
      {children}
      {asking && open ? <ConfirmModal title="Stop this upload?" confirmLabel="Stop the upload" cancelLabel="Go on" startOnCancel onCancel={goOn} onConfirm={cancel}><p>Nothing of it is kept, and the files would have to be sent again.</p></ConfirmModal> : null}
    </Context>
  );
}

/** How far the upload is, in one sentence; null while there is nothing to tell. */
export function uploadWords(u: Pick<Uploading, 'phase' | 'files' | 'sent' | 'failed' | 'error' | 'job'>): string | null {
  if (u.phase === 'choose') return null;
  if (u.phase === 'send') {
    if (u.failed.length) return u.failed.length === 1 ? 'One file wasn\'t sent.' : `${count(u.failed.length)} files weren't sent.`;
    const all = u.files.reduce((s, c) => s + c.file.size, 0);
    const done = Object.values(u.sent).reduce((s, x) => s + x.bytes, 0);
    return `Sending ${u.files.length === 1 ? 'one file' : `${count(u.files.length)} files`}, ${all ? Math.min(100, Math.floor((100 * done) / all)) : 0} %.`;
  }
  if (u.phase === 'look') return u.error ? 'The upload waits for you.' : 'Everything arrived.';
  if (u.phase === 'offer') return 'Everything arrived. The upload waits for you.';
  if (u.job?.state === 'failed') return 'Not everything of the upload could be kept.';
  return u.job?.state === 'done' ? 'The upload is finished.' : 'The uploaded files are being kept.';
}

/** The small line on every other page while an upload is on its way. The end is told until the person has seen it. */
export function UploadLine() {
  const u = useUploading();
  const { path } = useHere();
  const [seen, setSeen] = useState<string | null>(null);
  const here = path === '/upload';
  const ended = u.phase === 'keep' && (u.job?.state === 'done' || u.job?.state === 'failed') ? u.job.id : null;
  useEffect(() => { if (here && ended) setSeen(ended); }, [here, ended]);
  const text = uploadWords(u);
  if (here || !text || (ended !== null && ended === seen)) return null;
  return <p className="as-uploading"><span>{text}</span> <Link href="/upload">Open the upload</Link></p>;
}
