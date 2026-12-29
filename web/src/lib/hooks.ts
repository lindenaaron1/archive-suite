import { useCallback, useEffect, useRef, useState } from 'react';
import { useToast } from '../ui';
import { ApiError, get, SIGNED_IN, waitsForSignIn, words } from './api';

export interface Loaded<T> {
  readonly data: T | null;
  readonly error: string | null;
  readonly status: number | null;
  readonly loading: boolean;
  readonly reload: () => void;
  readonly set: (data: T) => void;
}

/** What failed because the sign-in had ended is asked again after the next one. */
export function useAfterSignIn(failed: boolean, again: () => void): void {
  const now = useRef(again);
  now.current = again;
  useEffect(() => {
    if (!failed) return;
    const go = (): void => now.current();
    window.addEventListener(SIGNED_IN, go);
    return () => window.removeEventListener(SIGNED_IN, go);
  }, [failed]);
}

/**
 * Asks for an address and keeps the last answer on the page while asking again. A null address asks for nothing. `every`:
 * again so many seconds after the last answer came, while the window is seen. A slow archive is never asked twice at once.
 */
export function useGet<T>(path: string | null, every?: number | ((data: T | null) => number | null)): Loaded<T> {
  const [state, setState] = useState<{ path: string | null; data: T | null; error: string | null; status: number | null; loading: boolean }>({ path, data: null, error: null, status: null, loading: path !== null });
  const [turn, setTurn] = useState(0);
  /** Counts the questions: only the answer to the newest one counts. */
  const newest = useRef(0);
  useEffect(() => {
    const mine = ++newest.current;
    if (path === null) { setState({ path, data: null, error: null, status: null, loading: false }); return; }
    setState((s) => (s.path === path ? { ...s, loading: true } : { path, data: null, error: null, status: null, loading: true }));
    get<T>(path).then(
      (data) => { if (mine === newest.current) setState({ path, data, error: null, status: 200, loading: false }); },
      (e: unknown) => { if (mine === newest.current) setState((s) => ({ ...s, error: words(e), status: e instanceof ApiError ? e.status : 0, loading: false })); },
    );
    return () => { newest.current += 1; };
  }, [path, turn]);
  const reload = useCallback(() => setTurn((t) => t + 1), []);
  // What was asked before a change knows nothing of the change.
  const set = useCallback((data: T) => { newest.current += 1; setState((s) => ({ ...s, data, error: null, loading: false })); }, []);
  const seconds = path === null ? null : typeof every === 'function' ? every(state.data) : every ?? null;
  useEffect(() => {
    if (!seconds || state.loading) return;
    let t: ReturnType<typeof setTimeout>;
    const next = (): void => { t = setTimeout(() => { if (document.visibilityState === 'visible') setTurn((x) => x + 1); else next(); }, seconds * 1000); };
    next();
    return () => clearTimeout(t);
  }, [seconds, state]);
  useAfterSignIn(state.error !== null, reload);
  const now = state.path === path ? state : { data: null, error: null, status: null, loading: path !== null };
  return { data: now.data, error: now.error, status: now.status, loading: now.loading, reload, set };
}

/** What to say after work: a sentence, or one that the person should not miss. */
export type SaidAfter = void | string | { readonly warning: string };
export interface Work { readonly busy: string | null; readonly run: (id: string, work: () => Promise<SaidAfter>, wrong?: (e: unknown) => boolean) => Promise<boolean> }

/** Runs one piece of work at a time, shows how it went as a message, and says what is busy. `wrong` may take an error itself (fields of a form). */
export function useWork(): Work {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const now = useRef(false);
  const undone = useRef(false);
  useEffect(() => {
    const tell = (): void => {
      if (undone.current) toast({ title: 'You are signed in again.', message: 'What you did last was not done. Do it once more.', variant: 'info', hasLink: true });
      undone.current = false;
    };
    window.addEventListener(SIGNED_IN, tell);
    return () => window.removeEventListener(SIGNED_IN, tell);
  }, [toast]);
  const run = useCallback<Work['run']>(async (id, work, wrong) => {
    if (now.current) return false;
    now.current = true;
    setBusy(id);
    try {
      const said = await work();
      if (typeof said === 'string') toast({ title: said, variant: 'success' });
      else if (said) toast({ title: said.warning, variant: 'warning' });
      return true;
    } catch (e) {
      // The person stopped it themselves.
      if (e instanceof DOMException && e.name === 'AbortError') return false;
      // The next sign-in is asked for over the page. After it nothing red may say "Sign in" any more.
      if (waitsForSignIn(e)) { undone.current = true; return false; }
      if (!wrong?.(e)) toast({ title: 'That did not work.', message: words(e), variant: 'error' });
      return false;
    } finally { now.current = false; setBusy(null); }
  }, [toast]);
  return { busy, run };
}

export function useTitle(title: string): void {
  useEffect(() => { document.title = `${title} | Archive Suite`; }, [title]);
}

/** Asks before the window closes while something would be lost. */
export function useStay(on: boolean): void {
  useEffect(() => {
    if (!on) return;
    const stop = (e: BeforeUnloadEvent): void => e.preventDefault();
    window.addEventListener('beforeunload', stop);
    return () => window.removeEventListener('beforeunload', stop);
  }, [on]);
}
