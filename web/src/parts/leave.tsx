import { useEffect, useRef, useState, type ReactNode } from 'react';
import { askBefore } from '../lib/router';
import { ConfirmModal } from '../ui';

/** For a page with fields: asks before another page opens, before going back, and before the window closes. */
export function useLeavePage(typed: boolean): { readonly question: ReactNode; /** Lets the next page open without asking, after saving. */ readonly free: () => void } {
  const freed = useRef(false);
  const [move, setMove] = useState<{ readonly on: () => void } | null>(null);
  useEffect(() => {
    if (!typed) return;
    const stop = (e: BeforeUnloadEvent): void => { if (!freed.current) e.preventDefault(); };
    window.addEventListener('beforeunload', stop);
    const end = askBefore((on) => { if (freed.current) on(); else setMove({ on }); });
    return () => { window.removeEventListener('beforeunload', stop); end(); setMove(null); };
  }, [typed]);
  return {
    question: move ? <ConfirmModal title="Discard what you typed?" confirmLabel="Discard" cancelLabel="Keep typing" destructive startOnCancel onCancel={() => setMove(null)} onConfirm={() => { setMove(null); move.on(); }}><p>It is not saved yet.</p></ConfirmModal> : null,
    free: () => { freed.current = true; },
  };
}
