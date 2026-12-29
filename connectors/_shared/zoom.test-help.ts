/** The made-up Zoom for tests: the token address and lists with pages. */
import { expect } from 'vitest';
import { answerJson, type Bench, type FakeAnswer, type FakeRequest } from '../../core/testkit.js';

export const zoomValues = { accountId: 'made-up-account', clientId: 'made-up-client', clientSecret: 'made-up-secret-1' };

/** Answers the token address, and refuses requests without a token. */
export function zoomAsks(r: FakeRequest): FakeAnswer | undefined {
  if (r.at === 'zoom.us/oauth/token') {
    const good = r.headers.authorization === `Basic ${Buffer.from('made-up-client:made-up-secret-1').toString('base64')}` && r.form.grant_type === 'account_credentials' && r.form.account_id === 'made-up-account';
    return good ? answerJson({ access_token: 'zoom-token-1', token_type: 'bearer', expires_in: 3599, api_url: 'https://api.zoom.us' }) : answerJson({ reason: 'Invalid client_id or client_secret', error: 'invalid_client' }, 400);
  }
  if (r.headers.authorization !== 'Bearer zoom-token-1') return answerJson({ code: 124, message: 'Invalid access token.' }, 401);
  return undefined;
}

/** Two entries a page, or with `real` as many as were asked for. `gone`: every mark that comes has run out. */
export function zoomList(r: FakeRequest, key: string, all: readonly object[], o: { readonly real?: boolean; readonly gone?: boolean } = {}): FakeAnswer {
  if (o.gone && r.query.next_page_token) return answerJson({ code: 300, message: 'The next page token is invalid or expired.' }, 422);
  const from = Number(r.query.next_page_token ?? 0);
  const size = o.real ? Math.min(Number(r.query.page_size ?? 30), 300) : 2;
  return answerJson({ page_size: size, next_page_token: from + size < all.length ? String(from + size) : '', [key]: all.slice(from, from + size) });
}

/**
 * Runs until the place of a page of older things is saved, and lets Zoom forget it: a mark holds again only after its
 * list was asked for from the start. Then runs to the end.
 */
export async function forgetsThePage(b: Bench<any>, id: string, path: RegExp): Promise<void> {
  // Runs with so little time that each ends between two pages.
  b.requestMs = 8000;
  const mark = () => /"next":"[^" ]+ \d+"/.test([...b.table.rows.values()].filter((r) => r.sk === 'CURSOR').map((r) => String(r.json)).join());
  for (let i = 0; i < 60 && !mark(); i++) await b.run(id, 90_000);
  expect(mark()).toBe(true);
  const begun = new Set<string>();
  let refused = 0;
  b.disturb = (r) => {
    if (!path.test(r.path)) return undefined;
    const list = `${r.path} ${r.query.from}`;
    if (!r.query.next_page_token) begun.add(list);
    if (begun.has(list)) return undefined;
    refused += 1;
    return answerJson({ code: 300, message: 'The next page token is invalid or expired.' }, 422);
  };
  b.pass(3_600_000);
  b.requestMs = 40;
  await b.runToEnd(id);
  expect(refused).toBe(1);
}

/** Zoom answers only for so many days at once. */
export function zoomTime(r: FakeRequest, days: number): ((t: string) => boolean) | undefined {
  const [from, to] = [Date.parse(r.query.from), Date.parse(r.query.to)];
  if (!(to - from <= days * 86_400_000 + 1000)) return undefined;
  const end = r.query.to.length === 10 ? to + 86_400_000 : to;
  return (t) => Date.parse(t) >= from && Date.parse(t) <= end;
}
export const zoomError = (status: number, code: number): FakeAnswer => answerJson({ code, message: 'made up' }, status);
