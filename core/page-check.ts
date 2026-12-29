/** Is this the page a visitor wants to see, or a sign-in wall, a block or a fault? */
import dns from 'node:dns';
import { isIP } from 'node:net';
import type { PagePicture } from './browser-page.js';
import { isLocalAddress, type Lookup } from './net.js';
import { openTags } from './text.js';

export type PageState = 'good' | 'sign-in' | 'blocked' | 'gone' | 'fault';

// Marks that only a page "are you a person?" carries. Ordinary words count only together with an error status.
const CHALLENGE = [/cf-browser-verification/i, /_cf_chl_opt/i, /cf-challenge/i, /cf-error-details/i, /px-captcha/i, /captcha-delivery\.com/i, /id="challenge-(form|running|stage)"/i];
const CHALLENGE_WORDS = [/just a moment/i, /checking your browser/i, /verify (that )?you are (a )?human/i, /enable javascript and cookies to continue/i, /unusual traffic/i, /access denied/i];
const SIGN_IN_PATH = /(^|\/)(log[-_]?in|sign[-_]?in|signup|auth|sso|session|checkpoint)([/?.]|$)/i;
const PASSWORD_BOX = /^<input\s[^>]*?type=["']?password/i;

/** Tag by tag: a page of nothing but half-written boxes costs no more than its length. */
function hasPasswordBox(html: string): boolean {
  for (const tag of openTags(html, 'input')) if (PASSWORD_BOX.test(tag)) return true;
  return false;
}

export function checkPage(asked: string, p: Pick<PagePicture, 'address' | 'status' | 'title' | 'text' | 'rendered'>): PageState {
  const html = p.rendered.slice(0, 500_000);
  const words = `${p.title}\n${p.text.slice(0, 4000)}`;
  if (CHALLENGE.some((r) => r.test(html))) return 'blocked';
  if (p.status === 404 || p.status === 410) return 'gone';
  if (p.status === 401 || p.status === 407) return 'sign-in';
  if (p.status === 403 || p.status === 429 || p.status === 451) return 'blocked';
  if (p.status < 200 || p.status >= 400) return CHALLENGE_WORDS.some((r) => r.test(words)) ? 'blocked' : 'fault';
  const path = (a: string) => new URL(a).pathname;
  if (SIGN_IN_PATH.test(path(p.address)) && !SIGN_IN_PATH.test(path(asked))) return 'sign-in';
  // A page that is nearly nothing but a form for a password.
  if (hasPasswordBox(html) && p.text.trim().length < 800 && !SIGN_IN_PATH.test(path(asked))) return 'sign-in';
  if (p.text.trim().length < 400 && CHALLENGE_WORDS.some((r) => r.test(words))) return 'blocked';
  return 'good';
}

/** Hosts that only count visitors. They are left out, so that the archive is never counted as one. */
const COUNTERS = ['google-analytics.com', 'analytics.google.com', 'googletagmanager.com', 'doubleclick.net', 'googleadservices.com', 'googlesyndication.com', 'connect.facebook.net', 'hotjar.com', 'clarity.ms', 'bat.bing.com', 'segment.io', 'segment.com', 'mixpanel.com', 'plausible.io', 'fullstory.com', 'mouseflow.com', 'crazyegg.com', 'cloudflareinsights.com', 'hs-analytics.net', 'amplitude.com'];
const COUNTER_PATHS = [/\/collect(\?|$)/, /gtag\/js/, /gtm\.js/, /fbevents\.js/, /beacon\.min\.js/, /\/pixel(\?|\.)/i];

export function countsVisitors(address: string, siteHost: string): boolean {
  const u = new URL(address);
  const host = u.hostname.toLowerCase();
  if (COUNTERS.some((h) => host === h || host.endsWith(`.${h}`))) return true;
  return host !== siteHost && COUNTER_PATHS.some((p) => p.test(u.pathname + u.search));
}

/** Addresses the browser never opens, whatever a page asks for: other schemes, and everything that is not on the public internet. */
export function unsafeAddress(address: string): boolean {
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    return true;
  }
  if (u.protocol === 'data:' || u.protocol === 'blob:') return false;
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return true;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return isIP(host) !== 0 || isLocalAddress(host);
}

/** True for a name that leads into a private network. */
export function leadsInside(host: string, find: Lookup = dns.lookup as Lookup, inside: (address: string) => boolean = isLocalAddress): Promise<boolean> {
  return new Promise((resolve) => {
    find(host, { all: true }, (err, address) => {
      if (err) return resolve(false); // the browser finds out by itself that there is no such name
      resolve((Array.isArray(address) ? address.map((a) => a.address) : [address]).some(inside));
    });
  });
}
