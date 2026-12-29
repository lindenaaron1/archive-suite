// The addresses inside the page: /connections/abc?signin=done. Small enough to need no package.
import { useCallback, useMemo, useSyncExternalStore, type AnchorHTMLAttributes, type ReactNode } from 'react';

const MOVED = 'archive:moved';
/** Whether the last move went back (or forward) to a place that was open before. */
let back = false;
export const cameBack = (): boolean => back;

// --- Typed values that would be lost with the page ------------------------------------------------------------------------

/** Asks the person before another page opens. `move`: does it after all. */
export type Ask = (move: () => void) => void;
const asks: Ask[] = [];
/** From now on another page of the program opens only after `ask` said so. Gives the way to end that. */
export function askBefore(ask: Ask): () => void { asks.push(ask); return () => { const i = asks.indexOf(ask); if (i >= 0) asks.splice(i, 1); }; }
/** The move of a person who was asked and said yes. */
let agreed = false;
const agree = (move: () => void) => (): void => { agreed = true; move(); };
const pathOf = (href: string): string => href.split(/[?#]/)[0]!;

/** Which entry of the browser's history is open, counted from the first one of this page: it tells "Back" from "Forward". */
const entry = (): number => { const s = window.history.state as { readonly n?: unknown } | null; return typeof s?.n === 'number' ? s.n : 0; };
let at = typeof window === 'undefined' ? 0 : entry();
/** The place that stays on the page while the browser is sent back to it. */
let kept: string | null = null;
let shown = '';
if (typeof window !== 'undefined') {
  shown = window.location.pathname + window.location.search;
  // The first listener: the browser has moved already, so a move that has to wait for an answer is taken back at once.
  window.addEventListener('popstate', (e) => {
    if (kept !== null) { kept = null; e.stopImmediatePropagation(); return; }
    const by = entry() - at;
    const ask = agreed ? undefined : asks.at(-1);
    agreed = false;
    if (ask && by !== 0 && window.location.pathname !== pathOf(shown)) {
      e.stopImmediatePropagation();
      kept = shown;
      window.history.go(-by);
      ask(agree(() => window.history.go(by)));
      return;
    }
    at += by;
    back = true;
    shown = window.location.pathname + window.location.search;
  });
}

const listen = (on: () => void): (() => void) => {
  window.addEventListener('popstate', on);
  window.addEventListener(MOVED, on);
  return () => { window.removeEventListener('popstate', on); window.removeEventListener(MOVED, on); };
};
const place = (): string => kept ?? window.location.pathname + window.location.search;
const push = (state: object, href: string): void => { at += 1; window.history.pushState({ ...state, n: at }, '', href); };

/** Opens an address of this page. `replace`: "Back" doesn't come here again; the program goes on by itself, so nobody is asked. The new place knows which one it was opened from. */
export function go(href: string, replace = false): void {
  const ask = agreed || replace || pathOf(href) === pathOf(place()) ? undefined : asks.at(-1);
  agreed = false;
  if (ask) { ask(agree(() => go(href))); return; }
  back = false;
  if (href !== place()) { if (replace) window.history.replaceState(window.history.state, '', href); else push({ from: place() }, href); }
  shown = place();
  window.dispatchEvent(new Event(MOVED));
}
/** The place this one was opened from inside this page. An address that was typed or opened in a new window has none. */
export function openedFrom(): string | null {
  const s = window.history.state as { readonly from?: unknown } | null;
  return typeof s?.from === 'string' ? s.from : null;
}
/** Returns to a place as it was left. */
export function returnTo(href: string): void {
  if (openedFrom() === href) { window.history.back(); return; }
  push({}, href);
  back = true;
  shown = place();
  window.dispatchEvent(new Event(MOVED));
}

export interface Here { readonly path: string; readonly query: URLSearchParams; readonly href: string }
export function useHere(): Here {
  const href = useSyncExternalStore(listen, place);
  return useMemo(() => { const [path, search = ''] = href.split('?'); return { path: path!, query: new URLSearchParams(search), href }; }, [href]);
}

/** Changes parts of the address behind the question mark; null takes one away. */
export function useQuery(): readonly [URLSearchParams, (change: Readonly<Record<string, string | null>>, replace?: boolean) => void] {
  const { path, query } = useHere();
  const set = useCallback((change: Readonly<Record<string, string | null>>, replace = true) => {
    const next = new URLSearchParams(window.location.search);
    for (const [k, v] of Object.entries(change)) { if (v === null || v === '') next.delete(k); else next.set(k, v); }
    const s = next.toString();
    go(s ? `${path}?${s}` : path, replace);
  }, [path]);
  return [query, set];
}

export function Link({ href, children, ...rest }: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & { readonly href: string; readonly children: ReactNode }) {
  return <a href={href} {...rest} onClick={(e) => { rest.onClick?.(e); if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); go(href); }}>{children}</a>;
}

/** "/connections/:id" against "/connections/abc": { id: 'abc' }, or null. */
export function match(pattern: string, path: string): Readonly<Record<string, string>> | null {
  const want = pattern.split('/').filter(Boolean);
  const have = path.split('/').filter(Boolean);
  if (want.length !== have.length) return null;
  const out: Record<string, string> = {};
  for (const [i, w] of want.entries()) {
    if (w.startsWith(':')) { try { out[w.slice(1)] = decodeURIComponent(have[i]!); } catch { return null; } }
    else if (w !== have[i]) return null;
  }
  return out;
}
