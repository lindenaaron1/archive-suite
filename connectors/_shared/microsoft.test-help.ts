/** The made-up Microsoft for tests: the token address, users, and lists that come in pages. */
import { answerJson, type FakeAnswer, type FakeRequest } from '../../core/testkit.js';

export const appValues = { tenant: 'example.com', clientId: 'made-up-app', clientSecret: 'made-up-secret-1' };
export const USERS = [
  { id: 'user-pat', displayName: 'Pat Example', mail: 'Pat@example.com', userPrincipalName: 'pat@example.com' },
  { id: 'user-kim', displayName: 'Kim Example', mail: null, userPrincipalName: 'kim@example.com' },
];

/** Answers the token address and /users; undefined for everything else. A request without the token is refused. */
export function microsoft(r: FakeRequest, users: readonly object[] = USERS, real = false): FakeAnswer | undefined {
  if (r.at === 'login.microsoftonline.com/example.com/oauth2/v2.0/token') {
    const good = r.form.client_secret === appValues.clientSecret && r.form.client_id === appValues.clientId && r.form.scope === 'https://graph.microsoft.com/.default' && r.form.grant_type === 'client_credentials';
    return good ? answerJson({ token_type: 'Bearer', expires_in: 3599, access_token: 'graph-token-1' }) : answerJson({ error: 'invalid_client' }, 401);
  }
  if (r.url.host !== 'graph.microsoft.com' || r.method !== 'GET') return answerJson({ error: { code: 'NotHere' } }, 500);
  if (r.headers.authorization !== 'Bearer graph-token-1') return graphError(401, 'InvalidAuthenticationToken');
  if (r.path === '/v1.0/users') return pageOf(r, /accountEnabled eq true/.test(r.query.$filter ?? '') ? users.filter((u) => (u as { accountEnabled?: boolean }).accountEnabled !== false) : users, real ? realSize(r, 100, 999) : 2);
  if (r.path === '/v1.0/directory/deletedItems/microsoft.graph.user') return answerJson({ value: [] });
  const m = /^\/v1\.0\/users\/([^/]+)$/.exec(r.path);
  if (m) {
    const u = (users as Array<{ userPrincipalName: string; id: string }>).find((x) => x.userPrincipalName === decodeURIComponent(m[1]) || x.id === m[1]);
    return u ? answerJson(u) : graphError(404, 'Request_ResourceNotFound');
  }
  return undefined;
}

export const graphError = (status: number, code: string, inner?: string): FakeAnswer => answerJson({ error: { code, message: 'made up', innerError: inner ? { code: inner } : { date: '2026-03-02T12:00:00' } } }, status);

/** As many entries a page as were asked for, as at Microsoft: its own number where nothing is asked, never more than its most. */
export const realSize = (r: FakeRequest, usual: number, most: number): number => Math.min(Number(r.query.$top ?? /maxpagesize=(\d+)/.exec(r.headers.prefer ?? '')?.[1] ?? usual), most);

/** Two entries a page, with the address of the next page as Microsoft gives it. */
export function pageOf(r: FakeRequest, all: readonly object[], size = 2): FakeAnswer {
  const from = Number(r.query.$skiptoken ?? 0);
  const next = new URL(r.url);
  next.searchParams.set('$skiptoken', String(from + size));
  return answerJson({ value: all.slice(from, from + size), ...(from + size < all.length ? { '@odata.nextLink': next.toString() } : {}) });
}
/** The two bounds of a $filter on a time. */
export function between(r: FakeRequest, field: string): (time: string) => boolean {
  const f = r.query.$filter ?? '';
  const get = (op: string) => new RegExp(`${field} ${op} ([\\dTZ:.-]+)`).exec(f)?.[1];
  const [ge, gt, lt, le] = [get('ge'), get('gt'), get('lt'), get('le')];
  return (t) => (!ge || t >= ge) && (!gt || t > gt) && (!lt || t < lt) && (!le || t <= le);
}
