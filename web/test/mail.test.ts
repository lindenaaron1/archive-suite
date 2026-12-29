import { describe, expect, it } from 'vitest';
import { calmCss, ownPicture } from '../src/lib/mail';

// The cleaning as a whole needs a browser: e2e/work.spec.ts shows a hostile e-mail in a real one.
describe('a formatted e-mail', () => {
  it('keeps only pictures that lie in the message', () => {
    expect(ownPicture('data:image/png;base64,AAAA')).toBe(true);
    for (const src of ['https://track.example.com/open.png', '//track.example.com/a.gif', 'data:image/svg+xml;base64,AAAA', 'data:text/html,hi', 'cid:1', '']) expect(ownPicture(src), src).toBe(false);
  });
  it('takes every outside address out of styles', () => {
    expect(calmCss('@import url(https://a.example.com/x.css); p { color: red; background: url("https://b.example.com/y.png") no-repeat }')).toBe(' p { color: red; background: none no-repeat }');
    expect(calmCss('div{position : fixed;top:0}')).toBe('div{position:static;top:0}');
  });
});
