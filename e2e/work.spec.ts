import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openZip } from '../core/zip.js';
import { addMadeUp, api, asPhone, choose, field, KEY, MADE_UP, main, open, untilFound, watch } from './help';
import { five, mail, table } from './files';

const sha = (d: Uint8Array): string => createHash('sha256').update(d).digest('hex');
/** Says which column of `table()` is what. */
async function pickColumns(page: Page, at: Locator): Promise<void> {
  for (const [label, column] of [['Date and time', 'Datum'], ['Sender', 'Wer'], ['Recipients', 'An wen'], ['Text', 'Was']] as const) {
    await at.getByRole('combobox', { name: new RegExp(`^\\W*${label}$`) }).first().click();
    await page.getByRole('option', { name: column, exact: true }).click();
  }
}
let errors: string[] = [];
test.beforeEach(({ page }) => { errors = watch(page); });
test.afterEach(() => expect(errors).toEqual([]));

test('find a service by the words people use, narrow the list, and see why some are not possible', async ({ page }) => {
  await open(page, '/connections/add');
  const status = main(page).getByRole('status').first();
  await expect(status).toContainText('services');
  await page.getByRole('searchbox').last().fill('home page');
  await expect(main(page).getByRole('link', { name: /Automatic picture of a public page/ })).toBeVisible();
  await page.getByRole('searchbox').last().fill('nothing is called like this');
  await expect(status).toContainText('0 services');
  await page.goto('/connections/add?mark=not-possible');
  const no = main(page).locator('.as-way').first();
  await expect(no.getByText('Not possible')).toBeVisible();
  await no.click();
  await expect(page.getByText('This is not possible')).toBeVisible();
  await expect(main(page).getByText('What is copied')).toBeVisible();
  await expect(main(page).getByText('Tested', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Archive it with pictures')).toBeVisible();
  await expect(main(page).getByRole('link', { name: 'Open Upload' })).toBeVisible();
  await expect(main(page)).not.toContainText(/undefined|null|NaN|\[object/);
});

test('Gmail: says that a private address does not work, before the first step and in the guide', async ({ page }) => {
  await open(page, '/connections/add/gmail');
  const no = main(page).getByText(/not for a private @gmail\.com address.*takeout\.google\.com/);
  await expect(no).toBeVisible();
  expect(await no.evaluate((e) => { const first = document.querySelector('.as-steps')!; return Boolean(e.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING); })).toBe(true);
  await page.goto('/guide?step=choose');
  await expect(no).toBeVisible();
});

test('add a connection: fields, wrong key in plain words, test, first copy', async ({ page }) => {
  await open(page, '/connections/add/example');
  await page.getByLabel('Address of the service').fill(MADE_UP);
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(page.getByText('Fill this in.')).toBeVisible();
  await field(page, 'Key').fill('a wrong key');
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(main(page).getByRole('alert').or(main(page).locator('.slds-notify, .slds-scoped-notification')).first()).toContainText(/key/i);
  await field(page, 'Key').fill(KEY);
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(main(page).getByText(/7 messages/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Add the connection' }).click();
  await expect(page.getByText('Confirm this first.')).toBeVisible();
  await page.getByRole('button', { name: 'Name, and how far back' }).click();
  await page.getByLabel('Name (optional)').fill('Garden chat');
  await page.getByText('This account is mine, or I have the right to archive it.').click();
  await page.getByRole('button', { name: 'Add the connection' }).click();
  await expect(page.getByText('Added. The first copy starts within a minute')).toBeVisible();
  await expect(page.getByLabel('Webhook address', { exact: true })).toContainText('/hook/');
  await page.getByRole('button', { name: 'Show the key' }).click();
  await expect(page.getByLabel('Webhook key', { exact: true })).toBeVisible();
  // The count comes by itself, without loading the page again.
  await expect(main(page).locator('.sf-highlights-field', { hasText: 'Items' }).getByRole('link')).toHaveText('7', { timeout: 60_000 });
  await page.goto('/connections');
  const row = page.getByRole('row', { name: /Garden chat/ });
  await expect(row).toContainText('Works');
  await expect(row.getByText('Automatic', { exact: true })).toBeVisible();
  const { sentence } = await api(page, 'GET', '/api/connections');
  expect(sentence).toMatch(/^\d+ of \d+ connections? (is|are) automatic\.$/);
  await expect(main(page).getByText(sentence)).toBeVisible();
});

test('pause and go on, change it, and a problem in plain words', async ({ page }) => {
  await open(page, '/connections');
  await page.getByRole('link', { name: 'Garden chat', exact: true }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(main(page).getByText('Paused', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Go on', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Test', exact: true }).first().click();
  await expect(main(page).getByText(/7 messages/).first()).toBeVisible();

  const save = page.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled();
  await choose(page, 'How often to look', 'Every 5 minutes');
  await save.click();
  await expect(page.getByText('Saved.').first()).toBeVisible();
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'How often to look' })).toHaveValue('Every 5 minutes');
  await page.getByRole('button', { name: 'Look now' }).click();
  await expect(page.getByText('The archive looks for new messages now.')).toBeVisible();

  // One with a wrong key says what is wrong, now and in the list of earlier problems.
  const c = await api(page, 'POST', '/api/connections', { service: 'example', name: 'Kitchen chat', fields: { address: MADE_UP, key: 'a wrong key' }, allowed: true });
  await page.goto(`/connections/${c.id}`);
  await expect(async () => expect((await api(page, 'GET', `/api/connections/${c.id}`)).status).toBe('failing')).toPass({ timeout: 60_000 });
  await page.reload();
  const { statusText, lastError } = await api(page, 'GET', `/api/connections/${c.id}`);
  await expect(main(page).getByText(statusText, { exact: true }).first()).toBeVisible();
  const earlier = main(page).locator('article, .slds-card', { hasText: 'Earlier problems' }).last();
  await expect(earlier.getByText(lastError.message).first()).toBeVisible();
  await api(page, 'DELETE', `/api/connections/${c.id}`);
});

test('search by word, person, service and day, and open what was found', async ({ page }) => {
  await open(page, '/archive');
  // Only this service: the tests before this one left files of their own in the archive.
  await untilFound(page, '/archive?service=example', page.getByText('7 items found'));
  await page.goto('/archive');
  const find = page.getByRole('searchbox', { name: 'Words' });
  await find.fill('umbrellas');
  await find.press('Enter');
  await expect(page.getByText('1 item found')).toBeVisible();
  await expect(main(page).locator('mark').first()).toHaveText(/umbrella/i);
  await page.getByLabel('Person').fill('Nobody Here');
  await page.getByLabel('Person').press('Enter');
  await expect(page.getByText('Nothing was found')).toBeVisible();
  await page.goBack();
  await expect(page.getByText('1 item found')).toBeVisible();
  await page.goto('/archive?person=pat%40example.com');
  await expect(main(page).getByText(/^\d items? found$/)).toBeVisible();
  await page.goto('/archive?from=2001-01-01&to=2001-01-02');
  await expect(page.getByText('Nothing was found')).toBeVisible();
  await page.goto('/archive');
  await page.getByRole('combobox', { name: 'Service' }).click();
  await page.getByRole('option', { name: /Made-up Messages \(7\)/ }).click();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/service=example/);
  await expect(page.getByText('7 items found')).toBeVisible();

  // From the search at the top of every page.
  const top = page.getByPlaceholder('Search the archive');
  await top.fill('bread');
  await expect(page.getByRole('option', { name: 'Search the archive for "bread"' })).toBeVisible();
  await top.fill('lighthouse');
  await top.press('Enter');
  await main(page).locator('.as-hit a').first().click();
  await expect(page.getByText('Here is the picture of the lighthouse.')).toBeVisible();
  await expect(main(page).getByText('lighthouse.txt').first()).toBeVisible();
  await expect(main(page)).toContainText('SHA-256');
  await expect(main(page)).not.toContainText(/undefined|NaN|\[object/);
});

test('download one file and check it, then take everything as a ZIP with its list of SHA-256 values', async ({ page }) => {
  await open(page, '/archive?q=lighthouse');
  await main(page).locator('.as-hit a').first().click();
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download lighthouse.txt' }).click()]);
  expect(file.suggestedFilename()).toBe('lighthouse.txt');
  const data = readFileSync(await file.path());
  expect(data.toString()).toContain('A drawing of a lighthouse');
  await expect(main(page)).toContainText(sha(data));
  await page.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(page.getByText('The item is exactly as stored.')).toBeVisible();

  await page.goto('/archive?service=example');
  await main(page).locator('.as-hit').first().locator('.slds-checkbox_faux').click();
  await expect(page.getByRole('button', { name: 'Download the 1 chosen as a ZIP' })).toBeVisible();
  await page.getByRole('button', { name: 'Choose none' }).click();
  await page.getByRole('button', { name: 'Download all 7 as a ZIP' }).click();
  const link = main(page).getByRole('link', { name: /^Download .*\.zip$/ });
  await expect(link).toBeVisible({ timeout: 60_000 });
  const [zip] = await Promise.all([page.waitForEvent('download'), link.click()]);
  const inside = await openZip(readFileSync(await zip.path()));
  const names = inside.map((e) => e.name);
  expect(names.some((n) => n.endsWith('SHA256SUMS.txt'))).toBe(true);
  expect(names.some((n) => n.endsWith('list.csv'))).toBe(true);
  expect(names.filter((n) => n.endsWith('item.json'))).toHaveLength(7);

  await page.getByRole('button', { name: 'Check all 7' }).click();
  await expect(main(page).getByRole('status').getByText('All 7 items are exactly as stored.')).toBeVisible({ timeout: 60_000 });
  await page.goto('/archive/work');
  await expect(page.getByText('Download as a ZIP').first()).toBeVisible();
  await expect(page.getByText('All 7 items are exactly as stored.')).toBeVisible();
});

test('a changed file is found by the check', async ({ page }) => {
  await open(page, '/archive?q=postcard&service=example');
  await main(page).locator('.as-hit a').first().click();
  await expect(page.getByRole('heading', { name: 'Versions' })).toHaveCount(0);
  const { folder, item } = await api(page, 'GET', `/api/items/${page.url().split('/').pop()}`);
  // The archive's own bucket is a folder in the local mode. A byte more in a stored file is what a check has to find.
  appendFileSync(path.join(process.env.E2E_FOLDER!, 'archive', folder, item.files[0].path), ' ');
  await page.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(page.getByText('The item is not as it was stored:')).toBeVisible();
});

test('an edited and a deleted message keep their versions', async ({ page }) => {
  await open(page, '/connections');
  const post = (what: string, body: object) => fetch(`${MADE_UP}/control/${what}`, { method: 'POST', body: JSON.stringify(body) });
  await post('edit', { id: 'm6', text: 'The bakery has fresh pretzels today.' });
  await post('delete', { id: 'm5' });
  await page.getByRole('link', { name: 'Garden chat', exact: true }).click();
  await page.getByRole('button', { name: 'Look now' }).click();
  await untilFound(page, '/archive?q=pretzels', page.getByText('1 item found'));
  await main(page).locator('.as-hit a').first().click();
  await expect(page.getByText('Versions')).toBeVisible();
  await page.getByRole('link', { name: 'First copy' }).click();
  await expect(page.getByText('The bakery has fresh bread today.')).toBeVisible();
  await page.goto('/archive?kind=deletion');
  await main(page).locator('.as-hit a').first().click();
  await expect(page.getByText('Deleted at the service').first()).toBeVisible();
});

test('upload five files of different kinds, read a table, and find a word in the screenshot', async ({ page }) => {
  test.setTimeout(180_000);
  await open(page, '/upload');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  await expect(page.getByText('Choose at least one file.')).toBeVisible();
  await expect(page.getByText('Choose what it is.')).toBeVisible();
  await page.locator('input[type=file]').setInputFiles([...(await five(page, 'violin')), { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) }]);
  await expect(page.getByText('"empty.txt" is empty')).toBeVisible();
  await expect(page.getByText('5 files,')).toBeVisible();
  await choose(page, 'What it is', 'Text message');
  await page.getByLabel('With whom').fill('Robin Example');
  await page.getByLabel('Day it happened').fill('Feb 2, 2026');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  // Sound without a list of calls is only kept.
  await expect(page.getByText('Everything arrived. 2 files can be read')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/can be read into single messages/).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('This looks like:').first()).toBeVisible();
  const chat = page.locator('.slds-card, article', { hasText: 'messages.csv' }).last();
  await chat.getByLabel('Your names in it').fill('Pat');
  await expect(chat.getByRole('combobox', { name: 'Date' }).or(chat.getByRole('combobox').first()).first()).toBeVisible();
  await page.getByRole('button', { name: 'Keep', exact: true }).click();
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText('2 messages read out of it')).toBeVisible();
  await untilFound(page, '/archive?q="bring the violin"', page.getByText('1 item found'));
  await expect(page.getByText('Words read out of a picture, may hold mistakes')).toBeVisible();
  await main(page).locator('.as-hit a').first().click();
  await expect(page.getByText('Uploaded by hand').first()).toBeVisible();
  await expect(page.getByText('Words in chat violin.png')).toBeVisible();
  // Only what the person said: the day without a time, and "With" instead of a sender or a recipient.
  const fact = (label: string) => main(page).locator('.as-facts > div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${label}$`) }) }).locator('dd');
  await expect(fact('Date')).toHaveText('Feb 2, 2026');
  await expect(fact('With')).toHaveText('Robin Example');
  await expect(fact('Account')).toHaveText('Upload');
  await expect(fact('To')).toHaveCount(0);
  await page.getByRole('button', { name: 'chat violin.png', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('img', { name: 'chat violin.png' })).toBeVisible();
  await expect(async () => expect(await page.getByRole('dialog').getByRole('img', { name: 'chat violin.png' }).evaluate((i) => (i as HTMLImageElement).naturalWidth)).toBe(700)).toPass();
  await page.goto('/archive?person=Robin%20Example&kind=file');
  await expect(page.getByText('5 items found')).toBeVisible();
  await expect(page.locator('.as-hit-head').getByText('Feb 2, 2026', { exact: true })).toHaveCount(5);
  await page.locator('.as-hit').filter({ hasText: 'call.wav' }).getByRole('link').click();
  await expect(fact('Date')).toHaveText('Feb 2, 2026');
});

test('a kind of file that could do harm is only handed out as a download', async ({ page }) => {
  await open(page, '/upload');
  await page.locator('input[type=file]').setInputFiles([{ name: 'drawing.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><script>document.title = "ran"</script></svg>') }]);
  await choose(page, 'What it is', 'Other');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  await page.getByRole('link', { name: 'drawing.svg' }).click({ timeout: 60_000 });
  await page.getByRole('button', { name: 'drawing.svg', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('The archive opens this kind of file only as a download.')).toBeVisible();
  await expect(dialog.locator('img, iframe, object, embed')).toHaveCount(0);
  await expect(page).not.toHaveTitle('ran');
});

test('the words in a file are found also when a note was written with it', async ({ page }) => {
  await open(page, '/upload');
  await page.locator('input[type=file]').setInputFiles([{ name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('The harpsichord goes into the hall.') }]);
  await choose(page, 'What it is', 'Letter');
  await page.getByLabel('Note').fill('A clavichord note.');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });
  await untilFound(page, '/archive?q=clavichord', page.getByText('1 item found'));
  await page.goto('/archive?q=harpsichord');
  await expect(page.getByText('1 item found')).toBeVisible({ timeout: 5000 });
  // Nobody said when it was written, so the list must not show the day of the copy as if it were that.
  await expect(page.locator('.as-hit').getByText(/^Copied /)).toBeVisible();
});

test('a table whose columns nobody can guess asks which column is what', async ({ page }) => {
  await open(page, '/upload');
  await page.locator('input[type=file]').setInputFiles([{ name: 'strange.csv', mimeType: 'text/csv', buffer: table('trumpet') }]);
  await choose(page, 'What it is', 'Other');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  await expect(page.getByText('its headings don\'t say what is in it')).toBeVisible({ timeout: 60_000 });
  const yes = page.getByText('Yes, read it into single messages');
  const keep = page.getByRole('button', { name: 'Keep', exact: true });
  // Without a yes it is only kept as a file.
  await expect(page.getByRole('region', { name: 'First lines of the table' })).toHaveCount(0);
  await expect(keep).toBeEnabled();
  await yes.click();
  await expect(page.getByRole('region', { name: 'First lines of the table' })).toContainText('trumpet');
  await expect(keep).toBeDisabled();
  await pickColumns(page, main(page));
  await keep.click();
  await expect(page.getByText('2 messages read out of it')).toBeVisible({ timeout: 60_000 });
  await untilFound(page, '/archive?q=trumpet&byHand=1&kind=message', page.getByText('2 items found'));
});

test('a formatted e-mail is shown without running or fetching anything', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (r) => { if (r.url().includes('example.com') && !r.url().includes('127.0.0.1')) asked.push(r.url()); });
  await open(page, '/upload');
  await page.locator('input[type=file]').setInputFiles([{ name: 'offer.eml', mimeType: 'message/rfc822', buffer: mail('An accordion offer', 'The accordion is for sale.') }]);
  await choose(page, 'What it is', 'E-mail');
  await page.getByRole('button', { name: 'Upload', exact: true }).last().click();
  await page.getByRole('button', { name: 'Keep', exact: true }).click({ timeout: 60_000 });
  await expect(page.getByText('Kept in the archive')).toBeVisible({ timeout: 60_000 });
  await untilFound(page, '/archive?q=accordion&kind=message', main(page).locator('.as-hit a').first());
  await main(page).locator('.as-hit a').first().click();
  await page.getByRole('tab', { name: 'As it was formatted' }).click();
  const frame = page.frameLocator('iframe.as-mail');
  await expect(frame.getByText('The accordion is for sale.')).toBeVisible();
  await expect(frame.locator('#ran, form, input, script, [onclick], a[href]')).toHaveCount(0);
  await expect(frame.getByText('An offer')).toBeVisible();
  // Nothing may run in it, whatever slips through the cleaning.
  await expect(page.locator('iframe.as-mail')).toHaveAttribute('sandbox', '');
  // Its link leads nowhere, but a person can read where it would lead.
  await page.getByRole('button', { name: 'Where its link leads' }).click();
  await expect(main(page).getByText('https://www.example.com/offer')).toBeVisible();
  expect(asked).toEqual([]);
});

test('add a phone: leave somebody out first, show the code once, take the key back', async ({ page }) => {
  await open(page, '/devices');
  await page.getByRole('button', { name: 'Add a phone' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Go on' }).click();
  await expect(dialog.getByText('Confirm this first.')).toBeVisible();
  await dialog.getByLabel('Name').fill('My phone');
  await dialog.getByText('These messages are mine, or I have the right to archive them.').click();
  await dialog.getByRole('button', { name: 'Go on' }).click();
  await expect(dialog.getByText('Nobody is left out.')).toBeVisible();
  await dialog.getByLabel('Number or address').fill('(555) 555-0122');
  // What was typed is never dropped: a person who only presses "Go on" is told.
  await dialog.getByRole('button', { name: 'Go on' }).click();
  await expect(dialog.getByRole('alert')).toContainText('This number isn\'t left out yet.');
  await expect(dialog.getByLabel('Line to paste', { exact: true })).toHaveCount(0);
  await dialog.getByLabel('Name').fill('Dr. Sample');
  await dialog.getByRole('button', { name: 'Leave out' }).click();
  await expect(dialog.getByText('Dr. Sample, (555) 555-0122')).toBeVisible();
  // The next number is typed in peace: the reminder belonged to the first one.
  await dialog.getByLabel('Number or address').fill('555');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await dialog.getByLabel('Number or address').fill('');
  await dialog.getByRole('button', { name: 'Go on' }).click();
  await expect(dialog.getByRole('img', { name: 'Code for the app on the phone' })).toBeVisible();
  await expect(dialog.getByText('A phone can\'t reach it there.')).toBeVisible();
  const line = (await dialog.getByLabel('Line to paste', { exact: true }).textContent())!;
  expect(line).toMatch(/^AS1\./);
  await dialog.getByRole('button', { name: /Copy/ }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(line);
  const report = await asPhone(line, 'POST', '/device/v1/report', { version: '1.0.0', os: 'Android 16', waiting: 3, problems: ['RCS chats are switched on.'] });
  expect(report.body.leftOut).toHaveLength(1);
  await expect(dialog.getByText('It is connected.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('RCS chats are switched on.')).toBeVisible();

  // Archiving somebody again asks first, and the answer that is ready is no.
  await main(page).getByRole('button', { name: 'Details' }).first().click();
  await main(page).getByRole('button', { name: 'Archive Dr. Sample again' }).click();
  await expect(dialog).toContainText('New messages with Dr. Sample are copied from now on, and the archive never deletes them. The older ones stay out.');
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(main(page).getByText('Dr. Sample, (555) 555-0122')).toBeVisible();

  // A second one starts with the same numbers left out, and says so.
  await page.getByRole('button', { name: 'Add a computer' }).click();
  await dialog.getByText('These messages are mine').click();
  await dialog.getByRole('button', { name: 'Go on' }).click();
  await expect(dialog.getByText('These numbers are left out on your other devices')).toBeVisible();
  // A computer can bring the older messages too, if the person wants that.
  await dialog.getByRole('button', { name: 'Archive Dr. Sample again' }).click();
  const question = page.getByRole('dialog', { name: 'Archive Dr. Sample again?' });
  await question.getByText('Also the older messages that were left out').click();
  await question.getByRole('button', { name: 'Archive again' }).click();
  await expect(page.getByText('Messages with Dr. Sample are archived again.')).toBeVisible();
  await expect(dialog.getByText('Nobody is left out.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Go on' }).click();
  await dialog.getByRole('button', { name: 'Close' }).last().click();

  await page.getByRole('button', { name: 'Actions for My phone' }).click();
  await page.getByRole('menuitem', { name: 'Make a new key' }).click();
  await dialog.getByRole('button', { name: 'Make a new key' }).click();
  await expect(dialog.getByLabel('Line to paste', { exact: true })).toBeVisible();
  expect((await asPhone(line, 'GET', '/device/v1/settings')).status).toBe(401);
  await dialog.getByRole('button', { name: 'Close' }).last().click();
  await page.getByRole('button', { name: 'Actions for My phone' }).click();
  await page.getByRole('menuitem', { name: 'Remove' }).click();
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByText('My phone', { exact: true })).toHaveCount(0);
});

test('"Archive again" sends the older messages only when the box is ticked', async ({ page }) => {
  await open(page, '/devices');
  const sent: unknown[] = [];
  page.on('request', (r) => { if (r.method() === 'PUT' && r.url().endsWith('/left-out')) sent.push(r.postDataJSON()); });
  const question = page.getByRole('dialog');
  for (const type of ['iphone', 'android'] as const) {
    const { device, line } = await api(page, 'POST', '/api/devices', { type, name: `Of the test, ${type}`, allowed: true });
    const numbers = type === 'iphone' ? ['+15555550151', '+15555550152'] : ['+15555550153'];
    for (const number of numbers) await api(page, 'PUT', `/api/devices/${device.id}/left-out`, { number, out: true });
    // It has been at work, so older messages can be missing.
    expect((await asPhone(line, 'POST', '/device/v1/report', { version: '1.0.0' })).status).toBe(200);
    sent.length = 0;
    await page.goto(`/devices?open=${device.id}`);
    for (const [i, number] of numbers.entries()) {
      await main(page).getByRole('button', { name: `Archive ${number} again` }).click();
      const box = question.getByText('Also the older messages that were left out');
      await expect(box).toHaveCount(type === 'iphone' ? 1 : 0);
      if (i === 1) await box.click();
      await question.getByRole('button', { name: 'Archive again' }).click();
      await expect(question).toHaveCount(0);
    }
    expect(sent, type).toEqual(numbers.map((number, i) => ({ number, out: false, older: i === 1 })));
    await api(page, 'DELETE', `/api/devices/${device.id}`);
  }
});

test('a check of many names what is wrong by its title', async ({ page }) => {
  await open(page, '/archive?q=postcard&service=example');
  await main(page).getByRole('button', { name: /^Check / }).click();
  const wrong = main(page).locator('.as-take li').first();
  await expect(wrong).toBeVisible({ timeout: 60_000 });
  await expect(wrong).toContainText('Made-up Messages');
  await expect(wrong).not.toContainText(/[0-9a-f]{16}/);
  await page.goto('/archive/work');
  await expect(main(page).locator('li', { hasText: 'Made-up Messages' }).first()).toBeVisible();
});

test('columns: files that come in by themselves wait for the choice on their connection', async ({ page }) => {
  await open(page, '/connections/add/cisco-jabber');
  await page.getByText('This account is mine, or I have the right to archive it.').click();
  await page.getByRole('button', { name: 'Add the connection' }).click();
  await expect(page.getByText(/^Added\./)).toBeVisible();
  const c = await api(page, 'GET', `/api/connections/${new URL(page.url()).pathname.split('/').pop()}`);
  const folder = c.addresses.folder as string;
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'strange.csv'), table('trumpet'));
  await page.getByRole('button', { name: 'Look now' }).click();
  await expect(async () => {
    await page.reload();
    await expect(page.getByText('Files wait here until you have said which column is what.')).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 80_000 });
  await page.locator('#columns input[type=file]').setInputFiles([{ name: 'strange.csv', mimeType: 'text/csv', buffer: table('trumpet') }]);
  await expect(page.getByRole('region', { name: 'First lines of the table' })).toContainText('trumpet');
  await expect(page.getByRole('button', { name: 'Save the columns' })).toBeDisabled();
  await pickColumns(page, page.locator('#columns'));
  await page.getByRole('button', { name: 'Save the columns' }).click();
  await expect(page.getByText('The columns are saved.').first()).toBeVisible();
  await untilFound(page, '/archive?q=trumpet&service=cisco-jabber&kind=message', page.getByText('2 items found'));
});

test('a message that is there again after its deletion, and a file that came later, are no edits', async ({ page }) => {
  await open(page, '/devices');
  const phone = await api(page, 'POST', '/api/devices', { type: 'android', name: 'Second phone', allowed: true });
  const me = '+15555550100';
  const text = (id: string, words: string, more: object = {}) => ({ id, account: me, from: { address: '+15555550133', name: 'Lee Sample' }, to: [{ address: me }], direction: 'in', sentAt: '2026-03-05T10:00:00Z', text: words, conversation: { id: 'c9' }, ...more });
  const send = async (item: object): Promise<string> => (await asPhone(phone.line, 'POST', '/device/v1/items', { items: [item] })).body.results[0].result;
  const data = Buffer.from('A list of made-up plants.');
  expect(await send(text('b1', 'The marigolds are planted.'))).toBe('stored');
  expect(await send(text('b2', 'Here is the list of the tulips.'))).toBe('stored');
  expect(await send(text('b2', 'Here is the list of the tulips.', { files: [{ name: 'plants.txt', type: 'text/plain', sha256: sha(data), data: data.toString('base64') }], extra: { fileCameLater: true } }))).toBe('stored');
  expect(await send(text('b1', 'The marigolds are planted.', { kind: 'deletion', sentAt: '2026-03-05T11:00:00Z' }))).toBe('stored');
  await untilFound(page, '/archive?q=marigolds&kind=message', page.getByText('1 item found'));
  await main(page).locator('.as-hit a').first().click();
  await expect(page.getByText('This was deleted at the service on')).toBeVisible();
  // The same state once more, without a word on the deletion, may be a first look at an old copy: the mark stays.
  expect(await send(text('b1', 'The marigolds are planted.'))).toBe('known');
  await page.reload();
  await expect(page.getByText('This was deleted at the service on')).toBeVisible();
  await expect(page.getByText('and is there again since')).toHaveCount(0);
  // The device had noted the deletion itself, and now the message is there again.
  expect(await send(text('b1', 'The marigolds are planted.', { backAgain: true }))).toBe('known');
  await page.reload();
  await expect(page.getByText('This was deleted at the service, and is there again since')).toBeVisible();
  await expect(main(page).getByText('Deleted at the service', { exact: true })).toHaveCount(1); // only among its versions
  await untilFound(page, '/archive?q=tulips&person=Lee', main(page).locator('.as-hit a').nth(1));
  await main(page).locator('.as-hit a').first().click();
  await expect(page.getByText('Complete now: a missing file came later')).toBeVisible();
  await expect(main(page).getByText('Edited')).toHaveCount(0);
});

test('a file that could not be read says why, and an uncertain sender is named', async ({ page }) => {
  await open(page, '/connections');
  const c = await api(page, 'POST', '/api/connections', { service: 'hcl-sametime', name: 'Old chats', fields: { door: 's3' }, allowed: true });
  mkdirSync(c.addresses.folder, { recursive: true });
  writeFileSync(path.join(c.addresses.folder, 'broken-chats.zip'), 'this is no ZIP');
  await api(page, 'POST', `/api/connections/${c.id}/run`);
  await untilFound(page, `/archive?connection=${c.id}`, page.getByText('broken-chats.zip').first());
  await main(page).locator('.as-hit a').first().click();
  await expect(page.getByText("This is kept whole, exactly as it came. It couldn't be read into single messages.")).toBeVisible();
  // Only AWS says something about the sender of a mail, so here these two facts are put into the real answer.
  await page.route((u) => /^\/api\/items\/[0-9a-f]{64}$/.test(u.pathname), async (route) => {
    const r = await route.fetch();
    const view = await r.json();
    view.item.extra = { senderChecks: 'SPF fail, DKIM fail', senderDoubt: 'Nothing vouches for the sender of this e-mail.' };
    view.item.files[0].typeAsSent = 'made-up type';
    await route.fulfill({ response: r, json: view });
  });
  await page.reload();
  await expect(page.getByText('Nothing vouches for the sender of this e-mail.')).toBeVisible();
  await expect(page.getByText('Sender not certain')).toBeVisible();
  await expect(page.getByText('SPF fail, DKIM fail')).toBeVisible();
  await expect(page.getByText('The sender called its type "made-up type"')).toBeVisible();
});

test('settings are saved, the time zone changes the page, and the search is made new', async ({ page }) => {
  await open(page, '/settings');
  await choose(page, 'How often to look', 'Every 30 minutes');
  await expect(page.getByText('Saved.').first()).toBeVisible();
  await page.getByRole('combobox', { name: 'Time zone' }).click();
  await page.keyboard.type('Tokyo');
  await page.getByRole('option', { name: 'Asia/Tokyo' }).click();
  await expect(page.getByText('Saved.').first()).toBeVisible();
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'How often to look' })).toHaveValue('Every 30 minutes');
  expect((await api(page, 'GET', '/api/settings')).timeZone).toBe('Asia/Tokyo');
  const told = (): string => { try { return readFileSync(path.join(process.env.E2E_FOLDER!, 'notices.jsonl'), 'utf8'); } catch { return ''; } };
  const before = told().split('this is a test').length;
  await page.getByRole('button', { name: 'Send a test notice' }).click();
  await expect(page.getByText('Written into the file notices.jsonl.')).toBeVisible();
  expect(told().split('this is a test')).toHaveLength(before + 1);
  await page.getByRole('button', { name: 'Make the search new' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Make the search new' }).click();
  await expect(main(page).getByText(/\d+ items were found in the archive/)).toBeVisible({ timeout: 60_000 });
  await untilFound(page, '/archive?q=umbrella&service=example', page.getByText('1 item found'));
  await api(page, 'PUT', '/api/settings', { timeZone: 'America/New_York' });
});

test('remove a connection: its copies stay', async ({ page }) => {
  await addMadeUp(page, 'To be removed');
  await page.getByRole('button', { name: 'Show more actions' }).click();
  await page.getByRole('menuitem', { name: 'Remove' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await expect(page).toHaveURL(/\/connections$/);
  await expect(page.getByText('To be removed')).toHaveCount(0);
  await page.goto('/archive?q=umbrella');
  await expect(main(page).locator('.as-hit').first()).toBeVisible();
});

test('a connection for any files: its columns can be chosen before the first one, and what waits is told before it goes', async ({ page }) => {
  await open(page, '/connections');
  const c = await api(page, 'POST', '/api/connections', { service: 'file-folder', name: 'Any folder', fields: { door: 's3' }, allowed: true });
  await api(page, 'POST', `/api/connections/${c.id}/pause`);
  await page.goto(`/connections/${c.id}`);
  await page.locator('#columns input[type=file]').setInputFiles([{ name: 'strange.csv', mimeType: 'text/csv', buffer: table('trumpet') }]);
  await pickColumns(page, page.locator('#columns'));
  await page.getByRole('button', { name: 'Save the columns' }).click();
  await expect(page.getByText('The columns are saved.').first()).toBeVisible();

  mkdirSync(c.addresses.folder, { recursive: true });
  writeFileSync(path.join(c.addresses.folder, 'waits.csv'), table('trumpet'));
  await page.getByRole('button', { name: 'Show more actions' }).click();
  await page.getByRole('menuitem', { name: 'Remove' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(dialog.getByText('Not in the archive yet: 1 file in the folder of this connection.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Remove and lose them' }).click();
  await expect(page).toHaveURL(/\/connections$/);
  await expect(page.getByText('Any folder')).toHaveCount(0);
});
