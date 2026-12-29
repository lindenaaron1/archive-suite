// Makes the app icons for phones and computers out of web/public/logo.svg: the unchanged logo in the middle of a white square.
//   node web/build/icons.mjs
import { chromium } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const place = path.join(import.meta.dirname, '../public');
const logo = `data:image/svg+xml;base64,${readFileSync(path.join(place, 'logo.svg')).toString('base64')}`;
// A round icon is cut to a circle by the phone, so the logo stays inside its inner four fifths.
const ICONS = [['icon-192', 192, 0.8], ['icon-512', 512, 0.8], ['icon-512-round', 512, 0.6], ['apple-touch-icon', 180, 0.76]];
mkdirSync(path.join(place, 'icons'), { recursive: true });
const browser = await chromium.launch({ channel: process.env.CI ? undefined : 'chrome' });
try {
  for (const [name, size, part] of ICONS) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(`<body style="margin:0;display:grid;place-items:center;height:100vh;background:#fff"><img src="${logo}" style="width:${Math.round(size * part)}px;height:auto"></body>`);
    await page.locator('img').evaluate((i) => i.decode());
    await page.screenshot({ path: path.join(place, 'icons', `${name}.png`) });
    await page.close();
  }
} finally { await browser.close(); }
