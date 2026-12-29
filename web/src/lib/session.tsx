// Who is signed in, and the questions of the sign-in.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { makeSignIn, SignInError, type SignIn, type SignInStep } from '../../../core/client/signin.js';
import type { PageConfig, SettingsView } from '../../../core/client/types.js';
import { readConfig, signedIn, SIGNED_OUT, useTokensOf, words } from './api';
import { forgetSearch } from './search-memory';
import { forgetShared } from './upload';

const STAY = 'archive-suite-stay';
const stays = (): boolean => { try { return window.localStorage.getItem(STAY) === 'yes'; } catch { return false; } };

export interface Session {
  readonly config: PageConfig;
  readonly step: SignInStep;
  /** Somebody signed in and didn't sign out. The page stays as it is when the sign-in ends by itself. */
  readonly open: boolean;
  /** The sign-in ended while the page was open. */
  readonly ended: boolean;
  readonly stay: boolean;
  /** Stay signed in on this device, also after the window is closed. Decided before the password is sent. */
  readonly setStay: (on: boolean) => void;
  readonly ask: (what: (s: SignIn) => Promise<SignInStep>) => Promise<void>;
  readonly restart: () => void;
  readonly signOut: () => Promise<void>;
}
const Context = createContext<Session | null>(null);
export function useSession(): Session {
  const s = useContext(Context);
  if (!s) throw new Error('No session around this page');
  return s;
}

export function SessionProvider({ children, waiting }: { readonly children: ReactNode; readonly waiting: (error: string | null, again: () => void) => ReactNode }) {
  const [config, setConfig] = useState<PageConfig | null>(null);
  const [step, setStep] = useState<SignInStep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [ended, setEnded] = useState(false);
  const [stay, setStayed] = useState(stays);
  const signIn = useRef<SignIn | null>(null);

  const start = useCallback(async () => {
    setError(null);
    try {
      const c = await readConfig();
      const s = makeSignIn(c, { storage: stays() ? window.localStorage : window.sessionStorage });
      signIn.current = s;
      useTokensOf(s);
      const first = await s.start();
      setConfig(c);
      setOpen(first.ask === 'nothing');
      setStep(first);
    } catch (e) { setError(words(e)); }
  }, []);
  useEffect(() => { void start(); }, [start]);

  useEffect(() => {
    // Asked for the first question again: the first of several failed calls is enough.
    const out = (): void => { setEnded(true); setStep((s) => (s?.ask === 'nothing' ? { ask: 'password' } : s)); };
    window.addEventListener(SIGNED_OUT, out);
    return () => window.removeEventListener(SIGNED_OUT, out);
  }, []);

  const session = useMemo<Session | null>(() => (config && step ? {
    config, step, open, ended, stay,
    setStay: (on) => {
      try { if (on) window.localStorage.setItem(STAY, 'yes'); else window.localStorage.removeItem(STAY); } catch { /* the browser keeps nothing; the sign-in then ends with the window */ }
      setStayed(on);
      signIn.current = makeSignIn(config, { storage: on ? window.localStorage : window.sessionStorage });
      useTokensOf(signIn.current);
    },
    ask: async (what) => {
      const next = await what(signIn.current!);
      if (next.ask === 'nothing') { setEnded(false); setOpen(true); signedIn(); }
      setStep(next);
    },
    restart: () => setStep({ ask: 'password' }),
    signOut: async () => {
      try { await signIn.current?.signOut(); } catch { /* without a connection the sign-in ends here only */ }
      // The next person at this browser finds nothing of this one.
      forgetSearch();
      try { if ('caches' in window) await forgetShared(window.caches); } catch { /* a browser that keeps nothing has nothing to forget */ }
      setEnded(false);
      setOpen(false);
      setStep({ ask: 'password' });
    },
  } : null), [config, step, open, ended, stay]);
  if (!session) return <>{waiting(error, () => void start())}</>;
  return <Context value={session}>{children}</Context>;
}

export const signInWords = (e: unknown): string => (e instanceof SignInError || e instanceof Error ? e.message : 'Signing in didn\'t work. Try it once more.');

/** The settings of the archive, for its time zone and addresses. */
export interface Archive { readonly settings: SettingsView; readonly setSettings: (s: SettingsView) => void; readonly zone: string }
export const ArchiveContext = createContext<Archive | null>(null);
export function useArchive(): Archive {
  const a = useContext(ArchiveContext);
  if (!a) throw new Error('No archive around this page');
  return a;
}
