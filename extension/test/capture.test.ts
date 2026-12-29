/** Taking the pictures of a page, with a made-up browser around it. The real one is in browser.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capturePage, MOVED } from '../src/capture.js';
import type { PageCall } from '../src/page.js';

const WIDTH = 4;
const SCREEN = 200;
interface Screen {
  readonly width: number;
  readonly height: number;
  /** The first row of the page that it shows. */
  readonly from: number;
  close(): void;
}
/** What the page answers, and which rows of it each picture shows. */
let answers: Partial<Record<PageCall, (n: number) => unknown>>;
let screens: number[];
let shots: number;
let broken: boolean;

beforeEach(() => {
  shots = 0;
  broken = false;
  const asked: Partial<Record<PageCall, number>> = {};
  vi.stubGlobal('location', { href: 'https://social.example.com/pat' });
  vi.stubGlobal('archiveSuitePage', async (call: PageCall) => answers[call]?.((asked[call] = (asked[call] ?? 0) + 1)) ?? true);
  vi.stubGlobal('chrome', {
    tabs: {
      get: async () => ({ id: 7, windowId: 1, active: true, url: 'https://social.example.com/pat' }),
      onActivated: { addListener: () => undefined, removeListener: () => undefined },
      captureVisibleTab: async () => {
        shots++;
        if (broken) throw new Error('no picture');
        return 'data:,x';
      },
    },
    scripting: { executeScript: async (o: { func?: (...a: unknown[]) => unknown; args?: unknown[] }) => [{ documentId: 'd', result: await o.func?.(...(o.args ?? [])) }] },
  });
  vi.stubGlobal('createImageBitmap', async (): Promise<Screen> => ({ width: WIDTH, height: SCREEN, from: screens[Math.min(shots, screens.length) - 1], close: () => undefined }));
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      private from = 0;
      getContext = () => ({
        fillRect: () => undefined,
        drawImage: (s: Screen) => void (this.from = s.from),
        // Every row of the page has its own colour.
        getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: Uint8ClampedArray.from({ length: w * h * 4 }, (_, i) => { const y = this.from + Math.floor(i / w / 4); return [y & 255, y >> 8, 0, 255][i % 4]; }) }),
      });
      convertToBlob = async () => new Blob(['picture']);
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A page of two screens. The second shows it from row `second`, and the page says that it went up by `said`, without being sure. */
async function twoScreens(second: number, said: number) {
  const step = (o: object) => ({ end: false, moved: [0], high: SCREEN + 150, doubt: false, ...o });
  screens = [0, second];
  answers = {
    begin: () => ({ url: 'https://social.example.com/pat', title: 'Pat', width: WIDTH, height: SCREEN, box: { x: 0, y: 0, w: WIDTH, h: SCREEN }, scrolls: true, stuck: false, bars: false }),
    prepare: () => ({ x: 0, y: 0, w: WIDTH, h: SCREEN }),
    load: () => ({ done: true, high: SCREEN + 150 }),
    first: () => step({}),
    next: (n) => (n === 1 ? step({ moved: [said], doubt: true }) : step({ end: true })),
    text: () => ({ text: 'Words', title: 'Pat', full: false, frames: false }),
  };
  return capturePage(7, () => undefined);
}

describe('two screens of which the page can\'t say where they join', () => {
  it('are all of the page if the pictures prove it', async () => {
    expect(await twoScreens(150, 150)).toMatchObject({ rows: SCREEN + 150, cut: undefined });
  });
  it('are told as a page with a part missing if they don\'t', async () => {
    expect(await twoScreens(190, 150)).toMatchObject({ rows: SCREEN + 150, cut: MOVED });
  });
});

it('waits a moment between two pictures, and not for days after the clock was set back', async () => {
  vi.useFakeTimers();
  const now = Date.parse('2026-02-07T10:00:00.000Z');
  answers = { begin: () => ({ url: 'https://social.example.com/pat', title: 'Pat', width: WIDTH, height: SCREEN, box: { x: 0, y: 0, w: WIDTH, h: SCREEN }, scrolls: false, stuck: false, bars: false }) };
  broken = true;
  const click = async () => {
    let said = '';
    void capturePage(7, () => undefined).catch((err: Error) => (said = err.message));
    await vi.advanceTimersByTimeAsync(10_000);
    return said;
  };
  vi.setSystemTime(now + 5 * 86_400_000);
  expect(await click()).toMatch(/gave no picture/);
  vi.setSystemTime(now);
  shots = 0;
  expect(await click()).toMatch(/gave no picture/);
  expect(shots).toBe(5);
});
