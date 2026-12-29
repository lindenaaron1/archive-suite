import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The history of a browser: `go` and `back` move later and tell it with popstate, `pushState` throws away what lay in front. */
class Browser extends EventTarget {
  readonly entries: Array<{ href: string; state: unknown }>;
  at: number;
  constructor(...hrefs: string[]) { super(); this.entries = hrefs.map((href) => ({ href, state: null })); this.at = hrefs.length - 1; }
  get location() { const [pathname = '', search = ''] = this.entries[this.at]!.href.split(/(?=\?)/); return { pathname, search }; }
  readonly history = ((b: () => Browser) => ({
    get state() { return b().entries[b().at]!.state; },
    pushState(state: unknown, _: string, href: string) { const x = b(); x.entries.splice(x.at + 1); x.entries.push({ href, state }); x.at += 1; },
    replaceState(state: unknown, _: string, href: string) { const x = b(); x.entries[x.at] = { href, state }; },
    go(by: number) { setTimeout(() => { const x = b(); if (!x.entries[x.at + by]) return; x.at += by; x.dispatchEvent(new Event('popstate')); }); },
    back() { this.go(-1); },
  }))(() => this);
}
const later = () => new Promise((r) => { setTimeout(r, 60); });

describe('leaving a page with typed values', () => {
  let b: Browser;
  let router: typeof import('../src/lib/router');
  let asked: Array<() => void>;
  let end: () => void;
  /** What the page draws anew for: every address it was told about. */
  let shown: string[];
  const where = () => b.location.pathname + b.location.search;
  beforeEach(async () => {
    vi.resetModules();
    b = new Browser('/start');
    vi.stubGlobal('window', b);
    router = await import('../src/lib/router');
    router.go('/list');
    router.go('/form');
    shown = [];
    for (const name of ['popstate', 'archive:moved']) b.addEventListener(name, () => shown.push(where()));
    asked = [];
    end = router.askBefore((move) => asked.push(move));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('asks before another page opens, and opens it only after a yes', async () => {
    router.go('/archive');
    expect([where(), asked.length, shown]).toEqual(['/form', 1, []]);
    asked[0]!();
    expect([where(), asked.length, shown]).toEqual(['/archive', 1, ['/archive']]);
    // The yes counted for that one move.
    router.go('/devices');
    expect([where(), asked.length]).toEqual(['/archive', 2]);
  });
  it('asks before "Back" too: the page stays until the answer, and the history stays whole', async () => {
    b.history.back();
    await later();
    expect([where(), asked.length, shown, b.entries.length]).toEqual(['/form', 1, [], 3]);
    // "Keep typing", and "Back" once more.
    b.history.back();
    await later();
    expect([where(), asked.length]).toEqual(['/form', 2]);
    asked[1]!();
    await later();
    expect([where(), asked.length, shown, router.cameBack()]).toEqual(['/list', 2, ['/list'], true]);
  });
  it('asks before "Forward" and before two steps back, and goes that far', async () => {
    end();
    b.history.back();
    await later();
    end = router.askBefore((move) => asked.push(move));
    b.history.go(1);
    await later();
    expect([where(), asked.length]).toEqual(['/list', 1]);
    asked[0]!();
    await later();
    expect(where()).toBe('/form');
    b.history.go(-2);
    await later();
    expect([where(), asked.length]).toEqual(['/form', 2]);
    asked[1]!();
    await later();
    expect(where()).toBe('/start');
  });
  it('doesn\'t ask for another part of the same page, for what the program does by itself, or once nothing is typed', async () => {
    router.go('/form?step=2');
    b.history.back();
    await later();
    expect([where(), asked.length]).toEqual(['/form', 0]);
    router.go('/connections/new', true);
    expect([where(), asked.length]).toEqual(['/connections/new', 0]);
    end();
    router.go('/archive');
    b.history.back();
    await later();
    expect([where(), asked.length]).toEqual(['/connections/new', 0]);
  });
});
