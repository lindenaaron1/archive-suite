// Made-up files of different kinds, as a person would upload them.
import type { Browser, Page } from '@playwright/test';

export interface MadeUpFile { readonly name: string; readonly mimeType: string; readonly buffer: Buffer }

/** A picture of a chat on a phone, with real words in it. */
export async function screenshot(page: Page, words: string): Promise<Buffer> {
  const other = await page.context().browser()!.newPage({ viewport: { width: 700, height: 420 } });
  try {
    await other.setContent(`<body style="margin:0;padding:40px;background:#fff;font:34px/1.5 Arial,sans-serif;color:#000"><p>Robin Example</p><p>${words}</p><p>See you at the station.</p></body>`);
    return await other.screenshot();
  } finally { await other.close(); }
}
export async function pdf(browser: Browser, words: string): Promise<Buffer> {
  const page = await browser.newPage();
  try { await page.setContent(`<h1>A made-up letter</h1><p>${words}</p>`); return await page.pdf(); } finally { await page.close(); }
}
export const mail = (subject: string, words: string): Buffer => Buffer.from([
  'From: Pat Sample <pat@example.com>', 'To: Kim Muster <kim@example.net>', `Subject: ${subject}`, 'Date: Mon, 02 Feb 2026 10:00:00 +0000', `Message-ID: <${subject.replace(/\W+/g, '-')}@example.com>`, 'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="b1"', '',
  '--b1', 'Content-Type: text/plain; charset=utf-8', '', words, '',
  '--b1', 'Content-Type: text/html; charset=utf-8', '', `<html><head><style>@import url(https://track.example.com/a.css); p { color: rgb(0, 80, 0); background: url(https://track.example.com/b.png) }</style></head><body><p id="hello">${words}</p><script>document.body.id = "ran"; parent.postMessage("ran", "*")</script><img src="https://track.example.com/open.png" alt=""><img src="data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=" alt="own"><a href="https://www.example.com/offer" onclick="alert(1)">An offer</a><form action="https://www.example.com"><input name="password"></form></body></html>`, '', '--b1--', '',
].join('\r\n'));
/** A second of a quiet tone. */
export function sound(): Buffer {
  const rate = 8000;
  const b = Buffer.alloc(44 + rate * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + rate * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(rate * 2, 40);
  for (let i = 0; i < rate; i++) b.writeInt16LE(Math.round(3000 * Math.sin((i * 2 * Math.PI * 440) / rate)), 44 + i * 2);
  return b;
}
export const table = (word: string): Buffer => Buffer.from(`Datum;Wer;An wen;Was\n2026-02-01 10:00;Kim Muster;Pat Sample;The ${word} is ready\n2026-02-02 11:00;Pat Sample;Kim Muster;Thank you for the ${word}\n`);
export const messages = (word: string): Buffer => Buffer.from(`date,from,to,message\n2026-02-01 10:00,Kim,Pat,The ${word} is ready\n2026-02-02 11:00,Pat,Kim,Thank you\n`);

/** Five files of different kinds; every one holds `word` where it can. */
export async function five(page: Page, word: string): Promise<MadeUpFile[]> {
  return [
    { name: `chat ${word}.png`, mimeType: 'image/png', buffer: await screenshot(page, `Please bring the ${word}`) },
    { name: 'letter.pdf', mimeType: 'application/pdf', buffer: await pdf(page.context().browser()!, `The ${word} stands behind the door.`) },
    { name: 'mail.eml', mimeType: 'message/rfc822', buffer: mail(`About the ${word}`, `The ${word} is in the garden house.`) },
    { name: 'call.wav', mimeType: 'audio/wav', buffer: sound() },
    { name: 'messages.csv', mimeType: 'text/csv', buffer: messages(word) },
  ];
}
