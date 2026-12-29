/** The file for the release: always the same bytes, a whole ZIP, and no more rights than the guide names. */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { inMemory, openZip } from '../../core/zip.js';

const here = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const packed = () => readFileSync(path.join(here, 'dist', 'archive-suite-extension.zip'));
const build = () => execFileSync(process.execPath, [path.join(here, 'build.mjs')], { cwd: path.join(here, '..'), stdio: 'pipe' });
const files = new Map<string, Buffer>();

beforeAll(async () => {
  build();
  for (const e of await openZip(inMemory(packed()))) files.set(e.name, Buffer.from(await e.bytes()));
});

describe('the ZIP', () => {
  it('has the same bytes each time it is built', () => {
    const first = packed();
    build();
    expect(packed().equals(first)).toBe(true);
  });

  it('holds what was built, and every file that is named in it', () => {
    const unpacked = path.join(here, 'dist', 'unpacked');
    const names = readdirSync(unpacked, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(unpacked, path.join(e.parentPath, e.name)).replaceAll('\\', '/'));
    expect([...files.keys()].sort()).toEqual(names.sort());
    for (const n of names) expect(files.get(n)!.equals(readFileSync(path.join(unpacked, n))), n).toBe(true);
    const manifest = JSON.parse(files.get('manifest.json')!.toString());
    for (const n of [manifest.background.service_worker, manifest.action.default_popup, manifest.options_ui.page, ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon), 'page.js']) expect(files.has(n as string), n as string).toBe(true);
    for (const page of ['popup.html', 'setup.html']) for (const [, n] of files.get(page)!.toString().matchAll(/(?:src|href)="([^"]+)"/g)) expect(files.has(n), n).toBe(true);
  });

  it('asks for the rights in the guide and for no page', () => {
    const m = JSON.parse(files.get('manifest.json')!.toString());
    expect(m.manifest_version).toBe(3);
    expect(m.permissions).toEqual(['activeTab', 'scripting', 'storage', 'unlimitedStorage', 'alarms', 'notifications']);
    expect(m.optional_host_permissions).toEqual(['https://*/*', 'http://127.0.0.1/*', 'http://localhost/*']);
    for (const no of ['host_permissions', 'content_scripts', 'externally_connectable', 'web_accessible_resources', 'optional_permissions']) expect(m).not.toHaveProperty(no);
    // Private windows are no place for the button.
    expect(m.incognito).toBe('not_allowed');
    expect(m.content_security_policy).toEqual({
      extension_pages: "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src https: http://127.0.0.1:* http://localhost:* data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
  });

  it('loads no code from elsewhere and builds none from text', () => {
    for (const [name, data] of files) if (name.endsWith('.js')) expect(data.toString(), name).not.toMatch(/\beval\(|new Function\(|innerHTML|importScripts|import\(/);
  });

  it('has the version of the program', () => {
    expect(JSON.parse(files.get('manifest.json')!.toString()).version).toBe(JSON.parse(readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version);
    expect(existsSync(path.join(here, '..', 'LICENSE'))).toBe(files.has('LICENSE.txt'));
  });
});
