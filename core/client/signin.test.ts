/** The sign-in against a small stand-in for Cognito that does the real password proof (SRP), so the password is never sent. */
import { createHash, createHmac, getDiffieHellman, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSignIn } from './signin.js';

const N = BigInt(`0x${getDiffieHellman('modp15').getPrime('hex')}`);
const g = 2n;
const big = (h: string) => BigInt(`0x${h}`);
/** As Cognito writes numbers: an even count of digits, and never with the first bit set. */
const pad = (n: bigint) => {
  let h = n.toString(16);
  if (h.length % 2) h = `0${h}`;
  return /^[89a-f]/.test(h) ? `00${h}` : h;
};
const H = (hex: string) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const pow = (b: bigint, e: bigint) => {
  let r = 1n;
  for (b %= N; e > 0n; e >>= 1n, b = (b * b) % N) if (e & 1n) r = (r * b) % N;
  return r;
};
const jwt = (o: object) => `x.${Buffer.from(JSON.stringify(o)).toString('base64url')}.x`;

class StandIn {
  password = 'Made-up-1234';
  temporary = true;
  authenticator = false;
  loggedIn = true;
  /** What Cognito says instead of looking at the password. */
  refusal = '';
  seconds = 3600;
  readonly sent: Array<{ call: string; text: string }> = [];
  private b = 0n;
  private A = 0n;
  private readonly salt = big(randomBytes(16).toString('hex'));
  private readonly block = randomBytes(40).toString('base64');

  private tokens() {
    const now = Math.floor(Date.now() / 1000);
    return { AccessToken: jwt({ iat: now, exp: now + this.seconds, origin_jti: 'made-up', n: Math.random() }), IdToken: jwt({ iat: now, exp: now + this.seconds }), RefreshToken: 'refresh', ExpiresIn: this.seconds, TokenType: 'Bearer' };
  }
  private no(name: string, message = name) {
    return { status: 400, body: { __type: name, message } };
  }
  private after(): { status: number; body: object } {
    if (this.temporary) return { status: 200, body: { ChallengeName: 'NEW_PASSWORD_REQUIRED', Session: 's1', ChallengeParameters: { userAttributes: '{}', requiredAttributes: '[]' } } };
    if (!this.authenticator) return { status: 200, body: { ChallengeName: 'MFA_SETUP', Session: 's2', ChallengeParameters: { MFAS_CAN_SETUP: '["SOFTWARE_TOKEN_MFA"]' } } };
    return { status: 200, body: { ChallengeName: 'SOFTWARE_TOKEN_MFA', Session: 's3', ChallengeParameters: {} } };
  }
  answer(call: string, input: any): { status: number; body: object } {
    const a = input.ChallengeResponses ?? {};
    if (call === 'InitiateAuth' && input.AuthFlow === 'USER_SRP_AUTH') {
      const { USERNAME, SRP_A } = input.AuthParameters;
      this.A = big(SRP_A);
      const x = big(H(pad(this.salt) + createHash('sha256').update(`madeup${USERNAME}:${this.password}`).digest('hex')));
      this.b = big(randomBytes(32).toString('hex'));
      const B = (big(H(pad(N) + pad(g))) * pow(g, x) + pow(g, this.b)) % N;
      const u = big(H(pad(this.A) + pad(B)));
      const S = pow((this.A * pow(pow(g, x), u)) % N, this.b);
      const prk = createHmac('sha256', Buffer.from(pad(u), 'hex')).update(Buffer.from(pad(S), 'hex')).digest();
      this.key = createHmac('sha256', prk).update(Buffer.from('Caldera Derived Key\x01', 'latin1')).digest().subarray(0, 16);
      return { status: 200, body: { ChallengeName: 'PASSWORD_VERIFIER', ChallengeParameters: { SALT: pad(this.salt), SRP_B: B.toString(16), SECRET_BLOCK: this.block, USER_ID_FOR_SRP: USERNAME, USERNAME } } };
    }
    if (call === 'InitiateAuth') return this.loggedIn ? { status: 200, body: { AuthenticationResult: { ...this.tokens(), RefreshToken: undefined } } } : this.no('NotAuthorizedException');
    if (call === 'RespondToAuthChallenge' && input.ChallengeName === 'PASSWORD_VERIFIER') {
      if (this.refusal) return this.no('NotAuthorizedException', this.refusal);
      const right = createHmac('sha256', this.key).update('madeup').update(a.USERNAME).update(Buffer.from(this.block, 'base64')).update(a.TIMESTAMP).digest('base64');
      return right === a.PASSWORD_CLAIM_SIGNATURE ? this.after() : this.no('NotAuthorizedException');
    }
    if (call === 'RespondToAuthChallenge' && input.ChallengeName === 'NEW_PASSWORD_REQUIRED') {
      if (a.NEW_PASSWORD.length < 12) return this.no('InvalidPasswordException');
      this.password = a.NEW_PASSWORD;
      this.temporary = false;
      return this.after();
    }
    if (call === 'AssociateSoftwareToken') return { status: 200, body: { SecretCode: 'MADEUPSECRET', Session: 's4' } };
    if (call === 'VerifySoftwareToken') {
      if (input.UserCode !== '123456') return this.no('EnableSoftwareTokenMFAException');
      this.authenticator = true;
      return { status: 200, body: { Status: 'SUCCESS', Session: 's5' } };
    }
    if (call === 'RespondToAuthChallenge' && input.ChallengeName === 'MFA_SETUP') return { status: 200, body: { AuthenticationResult: this.tokens() } };
    if (call === 'RespondToAuthChallenge' && input.ChallengeName === 'SOFTWARE_TOKEN_MFA') return a.SOFTWARE_TOKEN_MFA_CODE === '654321' ? { status: 200, body: { AuthenticationResult: this.tokens() } } : this.no('CodeMismatchException');
    if (call === 'ForgotPassword') return { status: 200, body: { CodeDeliveryDetails: { DeliveryMedium: 'EMAIL' } } };
    if (call === 'ConfirmForgotPassword') {
      if (input.ConfirmationCode !== '111222') return this.no('CodeMismatchException');
      this.password = input.Password;
      return { status: 200, body: {} };
    }
    if (call === 'RevokeToken') return { status: 200, body: {} };
    throw new Error(`not made up: ${call}`);
  }
  private key: Buffer = Buffer.alloc(0);
}

class Tab {
  readonly all = new Map<string, string>();
  getItem = (k: string) => this.all.get(k) ?? null;
  setItem = (k: string, v: string) => void this.all.set(k, String(v));
  removeItem = (k: string) => void this.all.delete(k);
  clear = () => this.all.clear();
}

let world: StandIn;
let tab: Tab;
const config = { mode: 'aws' as const, version: '1.0.0', region: 'eu-central-1', userPoolId: 'eu-central-1_madeup', clientId: 'madeupclient' };
const signIn = () => makeSignIn(config, { storage: tab as unknown as Storage });
beforeEach(() => {
  world = new StandIn();
  tab = new Tab();
  vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string>; body: string }) => {
    if (!String(url).startsWith('https://cognito-idp.eu-central-1.amazonaws.com')) throw new Error(`asked ${String(url)}`);
    const headers = new Headers(init.headers);
    const call = headers.get('x-amz-target')!.split('.')[1];
    world.sent.push({ call, text: init.body });
    const { status, body } = world.answer(call, JSON.parse(init.body));
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/x-amz-json-1.1' } });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('sign-in in AWS', () => {
  it('goes the whole way the first time: own password, authenticator app, signed in', async () => {
    const s = signIn();
    expect(await s.start()).toEqual({ ask: 'password' });
    await expect(s.password({ email: 'owner@example.com', password: 'wrong' })).rejects.toThrow('wrong');
    expect(await s.password({ email: ' Owner@Example.com ', password: 'Made-up-1234' })).toEqual({ ask: 'new-password' });
    await expect(s.newPassword('short')).rejects.toThrow('too weak');
    const setup = await s.newPassword('My-own-password-1');
    expect(setup).toEqual({ ask: 'setup-code', key: 'MADEUPSECRET', uri: 'otpauth://totp/Archive%20Suite%3Aowner%40example.com?secret=MADEUPSECRET&issuer=Archive%20Suite' });
    await expect(s.code('000000')).rejects.toThrow('This code is wrong');
    await expect(s.code('12')).rejects.toThrow('six digits');
    expect(await s.code('123 456')).toEqual({ ask: 'nothing' });
    expect(await s.token()).toMatch(/^x\..+\.x$/);
    expect(await signIn().start(), 'the same tab opened again').toEqual({ ask: 'nothing' });
    expect(world.sent.filter((x) => x.call === 'InitiateAuth').map((x) => x.text).join()).not.toContain('Made-up-1234');
  });

  it('asks for the code every time, renews by itself, and signs out', async () => {
    Object.assign(world, { temporary: false, authenticator: true, seconds: 1 });
    const s = signIn();
    expect(await s.password({ email: 'owner@example.com', password: 'Made-up-1234' })).toEqual({ ask: 'code' });
    await expect(s.code('111111')).rejects.toThrow('This code is wrong');
    expect(await s.code('654321')).toEqual({ ask: 'nothing' });
    await new Promise((r) => setTimeout(r, 1100));
    world.seconds = 3600;
    expect(await s.token()).toBeDefined();
    expect(world.sent.at(-1)!.text).toContain('REFRESH_TOKEN');
    await s.signOut();
    expect(world.sent.at(-1)!.call).toBe('RevokeToken');
    expect(await s.token()).toBeUndefined();
    expect(await s.start()).toEqual({ ask: 'password' });
  });

  it('is over when it can\'t be renewed', async () => {
    Object.assign(world, { temporary: false, authenticator: true, seconds: 1 });
    const s = signIn();
    await s.password({ email: 'owner@example.com', password: 'Made-up-1234' });
    await s.code('654321');
    await new Promise((r) => setTimeout(r, 1100));
    world.loggedIn = false;
    expect(await s.token()).toBeUndefined();
  });

  it('sets a forgotten password with a code from an e-mail', async () => {
    Object.assign(world, { temporary: false, authenticator: true });
    const s = signIn();
    expect(await s.forgot('owner@example.com')).toEqual({ ask: 'reset-code' });
    await expect(s.reset({ code: '000000', password: 'Another-password-1' })).rejects.toThrow('This code is wrong');
    expect(await s.reset({ code: '111222', password: 'Another-password-1' })).toEqual({ ask: 'password' });
    expect(await s.password({ email: 'owner@example.com', password: 'Another-password-1' })).toEqual({ ask: 'code' });
  });

  it('tells a locked sign-in and a first password that is too old from a wrong password', async () => {
    const tried = async (refusal: string) => {
      world.refusal = refusal;
      return signIn().password({ email: 'owner@example.com', password: 'Made-up-1234' }).then(() => '', (e: Error) => e.message);
    };
    expect(await tried('Incorrect username or password.')).toBe('The e-mail address or the password is wrong.');
    expect(await tried('Password attempts exceeded')).toMatch(/^Too many wrong tries.*Wait 15 minutes/);
    expect(await tried('Temporary password has expired and must be reset by an administrator.')).toMatch(/7 days.*--new-sign-in/);
  });

  it('says when there is no connection', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(signIn().password({ email: 'owner@example.com', password: 'Made-up-1234' })).rejects.toThrow('There is no connection');
  });
});

describe('sign-in in the local mode', () => {
  const local = () => makeSignIn({ mode: 'local', version: '1.0.0' }, { storage: tab as unknown as Storage });
  const answers = (body: string, status = 200) => vi.stubGlobal('fetch', async () => new Response(body, { status }));
  it('takes a damaged saved sign-in for none', async () => {
    answers('{"first":false}');
    for (const damaged of ['{"token":', '"text"', '{"token":5,"until":99999999999999}', '{}']) {
      tab.setItem('archive-suite-token', damaged);
      expect(await local().start(), damaged).toEqual({ ask: 'password' });
    }
  });
  it('says in a sentence that an answer can\'t be read', async () => {
    answers('<html>not JSON</html>', 502);
    await expect(local().start()).rejects.toThrow('The program sent an answer this page can\'t read.');
    await expect(local().password({ password: 'made up' })).rejects.toThrow('The program sent an answer this page can\'t read.');
  });
});
