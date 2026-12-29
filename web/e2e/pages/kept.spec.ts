import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { table } from '../../../e2e/files';
import { addMadeUp, api, choose, field, main, MADE_UP, open, PASSWORD, tick, untilFound, watch } from '../../../e2e/help';

// What a person chose or sent isn't lost, and the pages say how things really are.
let errors: string[] = [];
test.beforeEach(({ page }) => { errors = watch(page); });
test.afterEach(() => expect(errors).toEqual([]));

const COLUMNS = [['Date and time', 'Datum'], ['Sender', 'Wer'], ['Recipients', 'An wen'], ['Text', 'Was']] as const;
const box = (at: Locator, label: string): Locator => at.getByRole('combobox', { name: new RegExp(`^\\W*${label}$`) }).first();
async function pickColumns(page: Page, at: Locator): Promise<void> {
  for (const [label, column] of COLUMNS) {
    await box(at, label).click();
    await page.getByRole('option', { name: column, exact: true }).click();
  }
}
const csv = (name: string, text: Buffer | string) => ({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });
const note = (name: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.from('Made-up words.') });
async function send(page: Page, files: Array<ReturnType<typeof csv>>): Promise<void> {
  await page.locator('input[type=file]').setInputFiles(files);
  await choose(page, 'What it is', 'Other');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
}
const keep = (page: Page): Locator => page.getByRole('button', { name: 'Keep', exact: true });
const isKeep = (u: URL): boolean => /^\/api\/uploads\/[^/]+\/keep$/.test(u.pathname);

test('the columns, the meaning of the dates and the time zone are still chosen after a look at another page', async ({ page }) => {
  await open(page, '/upload');
  await send(page, [csv('strange.csv', 'Datum;Wer;An wen;Was\n03/04/2026 10:00;Kim Muster;Pat Sample;The bassoon is ready\n')]);
  await page.getByText('Yes, read it into single messages').click({ timeout: 60_000 });
  await expect(page.getByRole('region', { name: 'First lines of the table' })).toContainText('bassoon');
  await pickColumns(page, main(page));
  await page.getByRole('button', { name: 'More columns, dates and time zone' }).click();
  await page.getByText('3 April', { exact: true }).click();
  await page.getByLabel('Time zone of the times').fill('Asia/Tokyo');

  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page.getByText('The upload waits for you.')).toBeVisible();
  await page.getByRole('link', { name: 'Open the upload' }).click();
  await expect(page.getByRole('region', { name: 'First lines of the table' })).toContainText('bassoon');
  for (const [label, column] of COLUMNS) await expect(box(main(page), label)).toHaveValue(column);
  await expect(page.getByLabel('3 April')).toBeChecked();
  await expect(page.getByLabel('Time zone of the times')).toHaveValue('Asia/Tokyo');
  await keep(page).click();
  await expect(page.getByText('1 message read out of it')).toBeVisible({ timeout: 60_000 });
  await untilFound(page, '/archive?q=bassoon&kind=message', page.getByText('1 item found'));
  const { items } = await api(page, 'GET', '/api/items?q=bassoon&kind=message');
  expect(new Date(items[0].sentAt).toISOString()).toBe('2026-04-03T01:00:00.000Z');
});

test('chats whose dates may mean two days are kept only once the person has said which', async ({ page }) => {
  await open(page, '/upload');
  const chat = (name: string, text: string) => ({ name: `WhatsApp Chat with ${name}.txt`, mimeType: 'text/plain', buffer: Buffer.from(text) });
  await page.locator('input[type=file]').setInputFiles([
    chat('Kim', '3/4/26, 10:05 - Kim: The piccolo is here\n3/4/26, 10:06 - Pat: piccolo.jpg (file attached)\n'),
    chat('Lee', '5/6/26, 10:05 - Lee: Another piccolo\n5/6/26, 10:06 - Pat: Thank you\n'),
    { name: 'piccolo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('a made-up picture') },
  ]);
  await choose(page, 'What it is', 'Other');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  const first = page.getByRole('group', { name: /Is 3\/4\/2026 April 3 or March 4\?/ });
  const second = page.getByRole('group', { name: /Is 5\/6\/2026 June 5 or May 6\?/ });
  await expect(first).toBeVisible({ timeout: 60_000 });
  await expect(main(page).getByText('1 picture or other file came with the files of this kind.').first()).toBeVisible();
  await expect(main(page).getByText('the chats of two people under one name are mixed, and the same one for all parts of one export').first()).toBeVisible();
  await expect(main(page).getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(keep(page)).toBeDisabled();
  await expect(page.getByText(/^First say what the dates in WhatsApp Chat with Kim\.txt, WhatsApp Chat with Lee\.txt mean/)).toBeVisible();

  // Without an answer both can still be kept as files.
  const asFile = 'I don\'t know. Keep the file as it is.';
  for (const g of [first, second]) await g.getByText(asFile).click();
  await expect(keep(page)).toBeEnabled();
  await expect(main(page).getByRole('checkbox', { name: 'Read it into single messages', checked: true })).toHaveCount(0);

  // One answer counts for both; the second file is still only kept until the person wants it read too.
  await first.getByText('April 3', { exact: true }).click();
  await expect(second.getByLabel(asFile)).toBeChecked();
  await main(page).getByText('Read it into single messages').nth(1).click();
  await expect(second.getByLabel('June 5')).toBeChecked();
  await keep(page).click();
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });
  await untilFound(page, '/archive?q=piccolo&kind=message&service=whatsapp-export', main(page).locator('.as-hit').nth(2));
  const { items } = await api(page, 'GET', '/api/items?q=piccolo&kind=message');
  expect(new Set(items.map((i: { sentAt: string }) => new Date(Date.parse(i.sentAt) - 12 * 3600_000).getUTCMonth() + 1))).toEqual(new Set([4, 6]));
});

test('a connection that was changed outside the page can be saved as it is, with all its settings', async ({ page }) => {
  await addMadeUp(page, 'Changed outside');
  const at = new URL(page.url()).pathname.split('/').pop()!;
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled();
  await page.route((u) => u.pathname === `/api/connections/${at}`, async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const c = await (await r.fetch()).json();
    return r.fulfill({ json: { ...c, status: 'failing', statusText: 'The settings of this connection were changed outside this page.', changedOutside: true } });
  });
  await page.goto(`/connections/${at}`);
  await expect(page.getByText('Someone or something changed this connection outside this page.')).toBeVisible();
  await expect(main(page).getByRole('link', { name: 'Look at the settings' })).toBeVisible();
  const sent = page.waitForRequest((r) => r.method() === 'PATCH');
  await save.click();
  const { fields } = (await sent).postDataJSON() as { fields: Record<string, string> };
  expect(Object.values(fields)).toContain(MADE_UP);
  expect(fields).not.toHaveProperty('key');
  await expect(page.getByText('Saved.')).toBeVisible();
  await expect(page.getByText('Someone or something changed this connection outside this page.')).toHaveCount(0);
});

test('a connection sends only what was changed, and all of it once the archive has told of a change from outside', async ({ page }) => {
  await addMadeUp(page, 'Changed meanwhile');
  const at = new URL(page.url()).pathname.split('/').pop()!;
  let outside = false;
  const sent: unknown[] = [];
  const text = 'The settings of this connection were changed outside this page. Open it, check the address, and save it again.';
  await page.route((u) => u.pathname === `/api/connections/${at}`, async (r) => {
    if (r.request().method() === 'PATCH') {
      sent.push(r.request().postDataJSON());
      if (sent.length === 2) { outside = true; return r.fulfill({ status: 400, json: { error: text } }); }
      return r.continue();
    }
    const c = await (await r.fetch()).json();
    return r.fulfill({ json: outside ? { ...c, status: 'failing', statusText: text, changedOutside: true } : c });
  });
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await field(page, 'Name').fill('Another name');
  await save.click();
  await expect(page.getByText('Saved.')).toBeVisible();
  // Nobody knew of the change when this page was opened.
  await field(page, 'Key').fill('made-up-key-1234');
  await save.click();
  await expect(page.getByText('Someone or something changed this connection outside this page.')).toBeVisible();
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => sent.length).toBe(3);
  expect(sent.slice(0, 2)).toEqual([{ name: 'Another name' }, { fields: { key: 'made-up-key-1234' } }]);
  expect(sent[2]).toEqual({ fields: { ...(sent[2] as { fields: object }).fields, address: MADE_UP, key: 'made-up-key-1234' } });
});

test('when the answer to Keep gets lost, the page finds the work and tells how it ended', async ({ page }) => {
  await open(page, '/upload');
  let kept = 0;
  // The archive takes it up, and only its answer doesn't arrive.
  await page.route(isKeep, async (r) => { kept += 1; await r.fetch(); await r.abort(); });
  await send(page, [note('lost answer.txt')]);
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('link', { name: 'lost answer.txt' })).toBeVisible();
  await expect(page.getByText('This upload is no longer there')).toHaveCount(0);
  expect(kept).toBe(1);
});

test('when the work can\'t be found either, the page says where the files may be, and lets the person go on', async ({ page }) => {
  await open(page, '/upload');
  await page.route(isKeep, async (r) => { await r.fetch(); await r.abort(); });
  await page.route((u) => u.pathname === '/api/jobs', (r) => r.abort());
  await send(page, [note('gone answer.txt')]);
  const again = page.getByRole('button', { name: 'Try again' });
  await expect(again).toBeVisible({ timeout: 60_000 });
  // The upload itself is thrown away once everything is kept.
  await expect(async () => {
    if (await again.isVisible()) await again.click();
    await expect(page.getByRole('heading', { name: 'This upload is no longer there' })).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 60_000 });
  await expect(page.getByText('Its files may be in the archive already')).toBeVisible();
  await expect(main(page).getByRole('link', { name: 'ZIPs and checks' })).toHaveAttribute('href', '/archive/work');
  await expect(page.getByRole('button', { name: 'Show what was uploaded' })).toBeVisible();
  await page.getByRole('button', { name: 'Back to the files' }).click();
  await expect(main(page).getByText('gone answer.txt', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Upload', exact: true }).last()).toBeEnabled();
});

test('a search that failed because the sign-in had ended is there after the next one', async ({ page }) => {
  await open(page, '/settings');
  let ended = true;
  await page.route((u) => u.pathname === '/api/items', (r) => (ended ? r.fulfill({ status: 401, json: { error: 'Sign in first.' } }) : r.continue()));
  await page.getByRole('link', { name: 'Archive', exact: true }).click();
  await expect(page.getByText('Your sign-in has ended. Sign in again to go on where you were.')).toBeVisible();
  ended = false;
  await field(page, 'Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(main(page).locator('.as-hit').first()).toBeVisible();
  await expect(page.getByText('Sign in first.')).toHaveCount(0);
});

test('work that was refused because the sign-in had ended leaves nothing red behind', async ({ page }) => {
  await open(page, '/connections/add/example');
  await field(page, 'Key').fill('typed before');
  let ended = true;
  await page.route((u) => u.pathname === '/api/connections/try', (r) => (ended ? r.fulfill({ status: 401, json: { error: 'Sign in first.' } }) : r.continue()));
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(page.getByText('Your sign-in has ended.')).toBeVisible();
  ended = false;
  await field(page, 'Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('What you did last was not done. Do it once more.')).toBeVisible();
  await expect(page.getByText('That did not work.')).toHaveCount(0);
  await expect(page.getByText('Sign in first.')).toHaveCount(0);
});

test('the head of the archive names days, and no time that nobody knows', async ({ page }) => {
  await open(page, '/archive');
  const head = page.getByText(/^\d+ items?, from /);
  await expect(head).toHaveText(/^\d+ items?, from [A-Z][a-z]+ \d+, \d{4} to [A-Z][a-z]+ \d+, \d{4}$/);
});

test('ticks belong to one search', async ({ page }) => {
  await open(page, '/archive');
  await expect(main(page).locator('.as-hit').first()).toBeVisible();
  // The first box chooses all, the second one the first row.
  await tick(page, 1);
  await expect(page.getByRole('button', { name: 'Check the 1 chosen' })).toBeAttached();
  const find = page.getByRole('searchbox', { name: 'Words' });
  await find.fill('bassoon');
  await find.press('Enter');
  await expect(page.getByText(/^\d+ items? found$/)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Check the \d+ chosen$/ })).toHaveCount(0);
  await expect(main(page).locator('.as-hit input[type=checkbox]:checked')).toHaveCount(0);
});

test('a sign in a file name that turns the writing direction is nowhere on the pages', async ({ page }) => {
  const plain = 'invoicegpj.exe.txt';
  await open(page, '/upload');
  await page.locator('input[type=file]').setInputFiles([note('invoice\u202egpj.exe.txt')]);
  await expect(main(page).getByText(plain, { exact: true })).toBeVisible();
  await choose(page, 'What it is', 'Other');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  const link = page.getByRole('link', { name: plain, exact: true });
  await expect(link).toBeVisible({ timeout: 60_000 });
  await link.click();
  await expect(main(page).getByRole('button', { name: `Download ${plain}` })).toBeVisible();
  expect(await page.content()).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
});

test('the guide calls a computer done only once it has sent something', async ({ page }) => {
  await open(page, '/connections');
  await api(page, 'PUT', '/api/guide', { answers: { phone: ['iPhone: iMessage and texts'], names: ['iPhone: iMessage and texts'] }, finished: false });
  await page.goto('/devices');
  await page.getByRole('button', { name: 'Add a computer' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('These messages are mine').click();
  await dialog.getByRole('button', { name: 'Go on' }).click();
  await dialog.getByRole('button', { name: 'Go on' }).click();
  await dialog.getByRole('button', { name: 'Close' }).last().click();
  await page.goto('/guide?step=list');
  const line = main(page).getByRole('listitem').filter({ hasText: 'iPhone: iMessage and texts' });
  await expect(line.getByText('Waiting for the device')).toBeVisible();
  await expect(line.getByText('Done', { exact: true })).toHaveCount(0);
  await expect(page.getByText(/0 of 1 (is|are) set up/)).toBeVisible();
  await line.getByRole('button', { name: 'Open Devices' }).click();
  await expect(page).toHaveURL(/\/devices\?open=/);
});

test('a folder for any files says which of its tables nobody could read', async ({ page }) => {
  await open(page, '/connections/add/file-folder');
  await page.getByText('This account is mine, or I have the right to archive it.').click();
  await page.getByRole('button', { name: 'Add the connection' }).click();
  await expect(page.getByText(/^Added\./)).toBeVisible();
  const c = await api(page, 'GET', `/api/connections/${new URL(page.url()).pathname.split('/').pop()}`);
  mkdirSync(c.addresses.folder, { recursive: true });
  writeFileSync(path.join(c.addresses.folder, 'strange.csv'), table('oboe'));
  await page.getByRole('button', { name: 'Look now' }).click();
  const words = page.getByText('1 table was kept only as a file, because its columns aren\'t known.');
  await untilFound(page, `/connections/${c.id}`, words);
  await expect(main(page).getByRole('link', { name: 'Choose the columns' })).toBeVisible();
  await page.getByRole('link', { name: 'Show the files' }).click();
  await expect(main(page).locator('.as-hit').getByRole('link', { name: 'strange.csv' })).toBeVisible();
});
