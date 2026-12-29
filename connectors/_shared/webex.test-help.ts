/** The made-up Webex for tests: the sign-in and lists with a Link header. */
import { answerJson, type FakeAnswer, type FakeRequest } from '../../core/testkit.js';

export const webexValues = { clientId: 'made-up-client', clientSecret: 'made-up-secret-1' };
export const webexKeep = { 'sign-in': JSON.stringify({ refresh: 'made-up-refresh-1' }) };

/** Answers the token address, and refuses requests without a token. */
export function webexAsks(r: FakeRequest): FakeAnswer | undefined {
  if (r.at === 'webexapis.com/v1/access_token') {
    const good = r.form.grant_type === 'refresh_token' && r.form.refresh_token === 'made-up-refresh-1' && r.form.client_id === 'made-up-client' && r.form.client_secret === 'made-up-secret-1';
    return good ? answerJson({ access_token: 'webex-token-1', expires_in: 1209599, refresh_token: 'made-up-refresh-1', refresh_token_expires_in: 7776000 }) : answerJson({ message: 'invalid client', trackingId: 'T-1' }, 401);
  }
  if (r.headers.authorization !== 'Bearer webex-token-1') return answerJson({ message: 'The request requires a valid access token.', trackingId: 'T-2' }, 401);
  return undefined;
}

/** Two entries a page, or with `real` as many as were asked for; the next page's address stands in a Link header. */
export function webexList(r: FakeRequest, all: readonly object[], real = false): FakeAnswer {
  const from = Number(r.query.after ?? 0);
  const size = real ? Math.min(Number(r.query.max ?? 100), 1000) : 2;
  const next = new URL(r.url);
  next.searchParams.set('after', String(from + size));
  return { ...answerJson({ items: all.slice(from, from + size) }), headers: { 'content-type': 'application/json', ...(from + size < all.length ? { link: `<${next.href}>; rel="next"` } : {}) } } as FakeAnswer;
}
