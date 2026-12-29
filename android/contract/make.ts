/**
 * Writes down what the app and the archive have to agree on, for the tests of the Android app: a line for a phone and
 * signatures, as the archive's own code makes them, and the rule for comparing phone numbers with its examples. Run
 * `npx tsx android/contract/make.ts` after a change of the protocol.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deviceLine } from '../../core/devices.js';
import { signDevice } from '../../core/webhook.js';

export const DEVICE = 'madeupphone1';
export const KEY = 'madeupkeyoffortyletters0123456789abcdefg';
export const RESOURCES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../app/src/test/resources');

/** When two addresses are the same. The app and the archive both follow it; each is tested against the examples below. */
export const RULE = [
  'Spaces at both ends are dropped and letters are made small. Two addresses that are equal then are the same, unless both are empty.',
  'An address with a letter of any alphabet or with an @ is a name or an e-mail address. It is the same only letter for letter.',
  'Of a number only the digits 0 to 9 count, without the zeros in front.',
  'A number with fewer than 7 such digits is the same only letter for letter.',
  'Two numbers with the same digits are the same.',
  'If the longer number ends with all digits of the shorter one, they are the same: one is written with the code of its country or town, the other without.',
  'Otherwise both need more than 10 digits and the same last 10. In front of those 10 there must be 7 in one and 8 in the other, or the front of the longer one must be the front of the shorter one with one more digit behind it.',
];

/** Made-up numbers in many spellings. No country is assumed: the phone and the archive may stand in different ones. */
export const PAIRS: Array<[string, string, boolean]> = [
  ['+1 (555) 555-0100', '5555550100', true],
  ['+15555550100', '1-555-555-0100', true],
  ['5550100', '555-0100', true],
  ['5550100', '+15555550100', true],
  ['555-0100', '555-0101', false],
  ['+15555550100', '+15555550101', false],
  ['550100', '+15555550100', false],
  ['22395', '22395', true],
  ['22395', '22396', false],
  ['22395', '122395', false],
  ['22395', '+15555522395', false],
  ['Bank', 'bank', true],
  ['Bank 5555550100', '5555550100', false],
  ['Банк 5555550100', '5555550100', false],
  ['a@example.com', 'A@Example.com ', true],
  ['a@example.com', 'b@example.com', false],
  ['', '', false],
  // Two countries, the same last ten digits.
  ['+44 5555 550100', '+1 555 555 0100', false],
  // Inside a country: with a zero in front, with two zeros and the code of the country, or with nothing.
  ['05555 550100', '+44 5555 550100', true],
  ['0044 5555 550100', '+44 5555 550100', true],
  ['+45 55 55 01 00', '55 55 01 00', true],
  ['+33 5 55 55 01 00', '05 55 55 01 00', true],
  ['+39 06 5555 0100', '06 5555 0100', true],
  ['8 555 555 01 00', '+7 555 555 01 00', true],
  ['8 555 555 01 00', '+1 555 555 0100', false],
  ['+52 1 55 5555 0100', '+52 55 5555 0100', true],
  ['+52 55 5555 0100', '+1 55 5555 0100', false],
];

export async function contract(): Promise<string> {
  const address = 'https://archive.example.com';
  const bodies: Array<[string, string, string]> = [
    ['GET', '/device/v1/settings', ''],
    ['POST', '/device/v1/items', '{"items":[]}'],
    ['POST', '/device/v1/report', JSON.stringify({ os: 'Größe ÄÖÜ 👋', n: '\u0000\n' })],
  ];
  return `${JSON.stringify(
    {
      line: { address, device: DEVICE, key: KEY, text: await deviceLine({ address: async () => address }, { id: DEVICE, type: 'android' }, KEY) },
      signatures: bodies.map(([method, at, body], n) => ({ key: KEY, time: 1772452800 + n, method, path: at, body: Buffer.from(body).toString('base64'), signature: signDevice(KEY, 1772452800 + n, method, at, body) })),
      numbers: { rule: RULE, pairs: PAIRS.map(([a, b, same]) => ({ a, b, same })) },
    },
    null,
    1,
  )}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  mkdirSync(RESOURCES, { recursive: true });
  writeFileSync(path.join(RESOURCES, 'contract.json'), await contract());
}
