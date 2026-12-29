import type { Page } from '@playwright/test';

/** The sign-in of AWS, answered by a stand-in: the page thinks it runs in AWS. The password proof itself is tested in core/client/signin.test.ts. */
export async function likeInAws(page: Page): Promise<{ readonly calls: string[] }> {
  const calls: string[] = [];
  const state = { temporary: true, app: false };
  await page.route((u) => u.pathname === '/config.json', (r) => r.fulfill({ json: { mode: 'aws', version: '1.0.0', region: 'us-east-1', userPoolId: 'us-east-1_madeup', clientId: 'madeup' } }));
  // The page of the local mode may not talk to AWS; the one in AWS may.
  await page.route((u) => u.pathname === '/', async (r) => { const a = await r.fetch(); const { 'content-security-policy': _csp, ...headers } = a.headers(); await r.fulfill({ response: a, headers }); });
  const jwt = (o: object): string => `x.${Buffer.from(JSON.stringify(o)).toString('base64url')}.x`;
  await page.route(/cognito-idp\.us-east-1\.amazonaws\.com/, async (r) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
    const call = (r.request().headers()['x-amz-target'] ?? '').split('.').pop()!;
    const input = r.request().postDataJSON() as any;
    calls.push(call);
    const say = (json: object, status = 200) => r.fulfill({ status, headers: cors, json });
    const next = () => (state.temporary ? say({ ChallengeName: 'NEW_PASSWORD_REQUIRED', Session: 's', ChallengeParameters: { userAttributes: '{}', requiredAttributes: '[]' } })
      : !state.app ? say({ ChallengeName: 'MFA_SETUP', Session: 's', ChallengeParameters: { MFAS_CAN_SETUP: '["SOFTWARE_TOKEN_MFA"]' } }) : say({ ChallengeName: 'SOFTWARE_TOKEN_MFA', Session: 's', ChallengeParameters: {} }));
    if (call === 'InitiateAuth') return say({ ChallengeName: 'PASSWORD_VERIFIER', ChallengeParameters: { SALT: 'ab12', SRP_B: 'ab'.repeat(200), SECRET_BLOCK: 'bWFkZSB1cA==', USER_ID_FOR_SRP: 'owner', USERNAME: 'owner' } });
    if (call === 'AssociateSoftwareToken') return say({ SecretCode: 'MADEUPSECRETMADEUPSECRET', Session: 's' });
    if (call === 'VerifySoftwareToken') { if (input.UserCode !== '123456') return say({ __type: 'EnableSoftwareTokenMFAException', message: 'no' }, 400); state.app = true; return say({ Status: 'SUCCESS', Session: 's' }); }
    if (call === 'ForgotPassword') return say({ CodeDeliveryDetails: { DeliveryMedium: 'EMAIL' } });
    if (call === 'ConfirmForgotPassword') return input.ConfirmationCode === '111222' ? say({}) : say({ __type: 'CodeMismatchException', message: 'no' }, 400);
    if (input.ChallengeName === 'PASSWORD_VERIFIER') return next();
    if (input.ChallengeName === 'NEW_PASSWORD_REQUIRED') { state.temporary = false; return next(); }
    const now = Math.floor(Date.now() / 1000);
    return say({ AuthenticationResult: { AccessToken: jwt({ iat: now, exp: now + 3600 }), IdToken: jwt({ iat: now, exp: now + 3600 }), RefreshToken: 'r', ExpiresIn: 3600, TokenType: 'Bearer' } });
  });
  return { calls };
}
