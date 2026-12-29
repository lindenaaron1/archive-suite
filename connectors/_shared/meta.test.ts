import { expect, it } from 'vitest';
import { metaOwn, nextMark } from './meta.js';

it('knows the addresses of Meta, and takes one that can\'t be read for a foreign one', () => {
  expect(metaOwn('https://scontent.xx.fbcdn.net/v/a.jpg')).toBe(true);
  for (const bad of ['', 'no address', 'http://scontent.xx.fbcdn.net/a', 'https://fbcdn.net.example.com/a']) expect(metaOwn(bad), bad).toBe(false);
});

it('finds the mark of the next page', () => {
  expect(nextMark({ next: 'https://graph.facebook.com/x?after=a2' })).toBe('a2');
  expect(nextMark({ next: 'no address' })).toBeUndefined();
  expect(nextMark({ cursors: { after: 'a2' } })).toBeUndefined();
});
