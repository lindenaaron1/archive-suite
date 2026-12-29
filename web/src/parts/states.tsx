import type { ReactNode } from 'react';
import { Badge, Button, Card, InlineAlert, Spinner } from '../ui';
import type { Mark } from '../../../core/client/types.js';
import type { Loaded } from '../lib/hooks';
import { MARK_NAMES, MARK_TONES, pieces } from '../lib/show';

export function Fault({ text, again }: { readonly text: string; readonly again?: () => void }) {
  return <InlineAlert variant="error"><span className="as-fault">{text} {again ? <Button variant="base" onClick={again}>Try again</Button> : null}</span></InlineAlert>;
}

/** Waiting, a fault with "Try again", or the content. */
export function Await<T>({ of, children, what = 'this page' }: { readonly of: Loaded<T>; readonly children: (data: T) => ReactNode; readonly what?: string }) {
  if (of.data !== null) return <>{of.error ? <Fault text={of.error} again={of.reload} /> : null}{children(of.data)}</>;
  if (of.error) return <Card><Fault text={of.error} again={of.reload} /></Card>;
  return <div className="as-wait"><Spinner label={`Loading ${what}`} /></div>;
}

export const MarkBadge = ({ mark, possible = true }: { readonly mark: Mark; readonly possible?: boolean }) => (possible ? <Badge tone={MARK_TONES[mark] ?? 'default'}>{MARK_NAMES[mark] ?? 'Not known'}</Badge> : <Badge tone="error">Not possible</Badge>);

export interface Fact { readonly label: string; readonly value: ReactNode }
export function Facts({ of }: { readonly of: ReadonlyArray<Fact | null | false | undefined> }) {
  return <dl className="as-facts">{of.filter((f): f is Fact => Boolean(f)).map((f) => <div key={f.label}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>;
}

/** A text with the found words marked. */
export const Found = ({ text }: { readonly text: string | null | undefined }) => <>{pieces(text).map((p, i) => (p.found ? <mark key={i}>{p.text}</mark> : p.text))}</>;

/** A link to another site. */
export const Out = ({ href, children }: { readonly href: string; readonly children: ReactNode }) => (/^https?:\/\//i.test(href) ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>);
