/** The made-up Google for tests: the token address and the directory. */
import { generateKeyPairSync } from 'node:crypto';
import { jwtClaims } from '../../core/oauth.js';
import { answerJson, type FakeAnswer, type FakeRequest } from '../../core/testkit.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
export const KEY = JSON.stringify({ type: 'service_account', client_email: 'archive@example.iam.gserviceaccount.com', client_id: '123456789', private_key_id: 'made-up', private_key: privateKey });
const PEOPLE: Record<string, { name: string; address: string }> = { '101': { name: 'Pat Example', address: 'pat@example.com' }, '102': { name: 'Kim Example', address: 'kim@example.com' } };

export const googleError = (status: number, reason: string): FakeAnswer => answerJson({ error: { code: status, status: reason, errors: [{ reason }] } }, status);

/** Who asks, or an answer for the token address and for requests without a token. */
export function googleAsks(r: FakeRequest, scopes: readonly string[]): FakeAnswer | string {
  if (r.at === 'oauth2.googleapis.com/token') {
    const c = jwtClaims(r.form.assertion) as { sub: string; scope: string; iss: string };
    if (c.scope !== scopes.join(' ') || c.iss !== 'archive@example.iam.gserviceaccount.com') return answerJson({ error: 'unauthorized_client' }, 401);
    if (!Object.values(PEOPLE).some((p) => p.address === c.sub)) return answerJson({ error: 'invalid_grant' }, 400);
    return answerJson({ access_token: `token of ${c.sub}`, expires_in: 3599, token_type: 'Bearer' });
  }
  const who = /^Bearer token of (\S+@\S+)$/.exec(r.headers.authorization ?? '')?.[1];
  if (!who) return googleError(401, 'UNAUTHENTICATED');
  if (r.at === 'people.googleapis.com/v1/people:batchGet') {
    const ids = r.url.searchParams.getAll('resourceNames').map((n) => n.replace('people/', ''));
    return answerJson({ responses: ids.map((i) => (PEOPLE[i] ? { requestedResourceName: `people/${i}`, person: { names: [{ displayName: PEOPLE[i].name }], emailAddresses: [{ value: PEOPLE[i].address }] } } : { requestedResourceName: `people/${i}`, httpStatusCode: 404 })) });
  }
  return who;
}
