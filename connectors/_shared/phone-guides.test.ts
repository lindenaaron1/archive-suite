import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { About } from '../../core/contract.js';

const rowOf = (id: string) => JSON.parse(readFileSync(path.join(import.meta.dirname, `../_rows/${id}.json`), 'utf8')) as About & { steps: Array<{ text: string }> };

/** Settings of the maker without which calls or messages are missing, and nothing says so. A guide has to name each of them. */
const NAMED: Readonly<Record<string, readonly string[]>> = {
  'cisco-jabber': ['Enable Outbound Message Logging', 'Cisco XCP Message Archiver', 'Cisco XCP Router', 'body_text', 'history_flag', 'UTC'],
  'cisco-cucm': ['CDR Enabled Flag', 'Resend on Failure', 'with a / at its end', 'aes256-ctr'],
  calabrio: ['Date Range to Yesterday', 'Specific Date', 'Amazon S3 (Immediate Access)', 'Test Connection'],
  avaya: ['Media Manager', 'Encrypt Recording', '180 days'],
  cloud9: ['version 2.0', 'environment for production', 'permissions', 'more than five minutes wrong'],
};

describe('the guides of phone systems', () => {
  it.each(Object.entries(NAMED))('%s: names every setting without which something is missing', (id, settings) => {
    const said = rowOf(id).steps.map((s) => s.text).join('\n');
    expect(settings.filter((s) => !said.includes(s))).toEqual([]);
  });
  it('says what Calabrio leaves out, and until when Cisco looks after release 14', () => {
    expect(rowOf('calabrio').misses).toContain('Contacts without a recording');
    for (const id of ['cisco-cucm', 'cisco-cucm-recordings', 'cisco-jabber']) expect(rowOf(id).limits, id).toContain('April 30, 2027');
  });
});
