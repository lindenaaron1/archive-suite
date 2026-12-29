/** The sign-in of a made-up RingCentral. */
import { expect } from 'vitest';
import { answerJson, type FakeAnswer, type FakeRequest } from '../../core/testkit.js';

const JWT = `made-up.${Buffer.from(JSON.stringify({ sub: '1', exp: 1798761600 })).toString('base64url')}.signature-123`;
export const ringCentralValues = { clientId: 'made-up-client', clientSecret: 'made-up-secret', jwt: JWT };

/** The answer to a sign-in or to a request without a token; undefined if the request is fine. */
export function ringCentralAsks(r: FakeRequest): FakeAnswer | undefined {
  if (r.at === 'platform.ringcentral.com/restapi/oauth/token') {
    expect(r.headers.authorization).toBe(`Basic ${Buffer.from('made-up-client:made-up-secret').toString('base64')}`);
    return r.form.assertion === JWT ? answerJson({ access_token: 'token-123456', expires_in: 3600 }) : answerJson({ error: 'invalid_grant' }, 400);
  }
  if (r.headers.authorization !== 'Bearer token-123456') return answerJson({ errorCode: 'TokenInvalid' }, 401);
  return undefined;
}
