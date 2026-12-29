/** Builds the button's window and its settings. Everything from outside goes in as text, never as HTML. */

type Attributes = Readonly<Record<string, string | boolean | ((e: Event) => void) | undefined>>;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Attributes = {}, inside: ReadonlyArray<Node | string | false | undefined> = []): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attributes)) {
    if (typeof v === 'function') e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else if (typeof v === 'string') e.setAttribute(k, v);
  }
  e.append(...inside.filter((i): i is Node | string => i !== false && i !== undefined));
  return e;
}
export const main = (): HTMLElement => document.getElementById('main')!;
/** Draws the page anew. What doesn't apply now is left out. */
export const fill = (parts: ReadonlyArray<Node | false | null | undefined>): void => main().replaceChildren(...parts.filter((p): p is Node => p instanceof Node));
export const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
