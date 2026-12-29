/** The search by date: the days are those of the archive's own time zone, from their first moment to their last. */
import { expect, it } from 'vitest';
import { Problem } from '../contract.js';
import { filtersOf } from './archive.js';

const days = (from: string, to: string, timeZone: string) => {
  const { from: a, to: b } = filtersOf((n) => ({ from: [from], to: [to] })[n] ?? [], timeZone);
  return [a, b];
};

it('a day begins and ends in the time zone of the archive', () => {
  expect(days('2026-03-02', '2026-03-02', 'UTC')).toEqual(['2026-03-02T00:00:00.000Z', '2026-03-03T00:00:00.000Z']);
  expect(days('2026-03-02', '2026-03-02', 'America/New_York')).toEqual(['2026-03-02T05:00:00.000Z', '2026-03-03T05:00:00.000Z']);
  expect(days('2026-03-02', '2026-03-02', 'Pacific/Auckland')).toEqual(['2026-03-01T11:00:00.000Z', '2026-03-02T11:00:00.000Z']);
});
it('also on the days on which the clock changes, and over the end of a month and a year', () => {
  expect(days('2026-03-08', '2026-03-08', 'America/New_York')).toEqual(['2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z']);
  expect(days('2026-11-01', '2026-11-01', 'America/New_York')).toEqual(['2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z']);
  expect(days('2026-12-31', '2026-12-31', 'Europe/Berlin')).toEqual(['2026-12-30T23:00:00.000Z', '2026-12-31T23:00:00.000Z']);
});
it('a moment stays what it is, and what is none is refused', () => {
  expect(days('2026-03-02T10:00:00-05:00', '', 'Europe/Berlin')).toEqual(['2026-03-02T15:00:00.000Z', undefined]);
  expect(() => days('yesterday', '', 'UTC')).toThrow(Problem);
});
