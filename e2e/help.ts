import { expect, type Locator, type Page } from '@playwright/test';
import { signDevice } from '../core/webhook.js';

export const PASSWORD = 'a made-up password';
export const MADE_UP = 'http://127.0.0.1:4661';
export const KEY = 'made-up-key-1234';

/** Errors in the browser's window are faults of the page, also when nothing is seen. */
export function watch(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_INTERNET_DISCONNECTED/.test(m.text())) errors.push(m.text()); });
  return errors;
}

/** The box with exactly this label; a needed one has a star before it. */
export const field = (at: Page | Locator, label: string): Locator => at.getByLabel(new RegExp(`^(\\* )?${label}$`));

/** Opens a page of the archive and signs in on the way. */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  const password = field(page, 'Password');
  await expect(password.or(page.locator('#sf-main'))).toBeVisible();
  if (await password.isVisible()) {
    await password.fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.locator('#sf-main')).toBeVisible();
  }
}
export const main = (page: Page): Locator => page.locator('#sf-main');

/** Chooses an entry of a list box. */
export async function choose(page: Page, label: string, entry: string | RegExp): Promise<void> {
  await page.getByRole('combobox', { name: label }).click();
  await page.getByRole('option', { name: entry }).click();
}

/** A request with the owner's sign-in, for what the test itself has to prepare. */
export async function api<T = any>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  return page.evaluate(async ([m, p, b]) => {
    const kept = window.sessionStorage.getItem('archive-suite-token') ?? window.localStorage.getItem('archive-suite-token');
    const { token } = JSON.parse(kept ?? '{}') as { token?: string };
    const r = await fetch(p as string, { method: m as string, headers: { authorization: `Bearer ${token}`, ...(b === null ? {} : { 'content-type': 'application/json' }) }, body: b === null ? undefined : JSON.stringify(b) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${m} ${p}: ${r.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  }, [method, path, body ?? null] as const) as Promise<T>;
}

/** Looks again until the search has taken in what is new. */
export async function untilFound(page: Page, path: string, what: Locator): Promise<void> {
  await expect(async () => {
    await page.goto(path);
    await expect(what).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 75_000, intervals: [1000] });
}

/** The made-up service with its key, added through the pages. */
export async function addMadeUp(page: Page, name: string): Promise<void> {
  await open(page, '/connections/add/example');
  await page.getByLabel('Address of the service').fill(MADE_UP);
  await field(page, 'Key').fill(KEY);
  await page.getByRole('button', { name: 'Name, and how far back' }).click();
  await page.getByLabel('Name (optional)').fill(name);
  await page.getByText('This account is mine, or I have the right to archive it.').click();
  await page.getByRole('button', { name: 'Add the connection' }).click();
  await expect(page.getByText('Added. The first copy starts within a minute')).toBeVisible();
}

/** What a phone does with its key: a signed request. */
export async function asPhone(line: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const code = JSON.parse(Buffer.from(line.slice(4), 'base64url').toString('utf8')) as { a: string; d: string; k: string };
  const text = body === undefined ? '' : JSON.stringify(body);
  const time = String(Math.floor(Date.now() / 1000));
  const signature = signDevice(code.k, time, method, path, text);
  const r = await fetch(code.a + path, { method, body: text || undefined, headers: { 'x-archive-device': code.d, 'x-archive-time': time, 'x-archive-signature': signature } });
  return { status: r.status, body: await r.json().catch(() => undefined) };
}

/** Ticks the box with this number: a person clicks what is drawn, not the hidden box behind it. */
export async function tick(page: Page, n: number): Promise<string> {
  const label = main(page).locator('label.slds-checkbox__label').nth(n);
  await label.click();
  return (await label.textContent())?.trim() ?? '';
}
