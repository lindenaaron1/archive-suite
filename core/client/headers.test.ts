/** What the browser lets the page do: run its own files only, and talk to the archive's own places only. */
import { expect, it } from 'vitest';
import { pageHeaders } from './headers.js';

const files = ['https://archive.s3.example.com', 'https://intake.s3.example.com'];
const signIn = ['https://cognito-idp.example.com'];
const rules = (o: Parameters<typeof pageHeaders>[0]) => Object.fromEntries(pageHeaders(o)['content-security-policy'].split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1).filter(Boolean)]));

it('the page runs nothing but its own files, and no page of others holds it in a frame', () => {
  const r = rules({ files, signIn });
  expect(r['default-src']).toEqual(["'none'"]);
  expect(r['script-src']).toEqual(["'self'"]);
  expect(r['worker-src']).toEqual(["'self'"]);
  expect(r['base-uri']).toEqual(["'none'"]);
  expect(r['frame-ancestors']).toEqual(["'none'"]);
  expect(r['object-src'] ?? r['default-src']).toEqual(["'none'"]);
});
it('the page sends to and loads from the archive\'s own places only', () => {
  const r = rules({ files, signIn });
  expect(r['connect-src']).toEqual(["'self'", ...signIn, ...files]);
  expect(r['form-action']).toEqual(["'self'"]);
  const own = new Set(["'self'", "'none'", "'unsafe-inline'", 'data:', 'blob:', ...signIn, ...files]);
  for (const [name, places] of Object.entries(r)) for (const p of places) expect(own.has(p), `${name} ${p}`).toBe(true);
  // On one's own computer there are no other places at all.
  for (const places of Object.values(rules({ files: [], signIn: [] }))) for (const p of places) expect(p).not.toMatch(/https?:/);
});
