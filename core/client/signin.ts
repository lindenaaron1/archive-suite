/**
 * Signing in, for the web page. In AWS: the owner's Cognito user pool, with a password that never leaves the browser (SRP)
 * and an authenticator app. In the local mode: one password. Both look the same to the page:
 *
 *   const s = makeSignIn(config);
 *   let step = await s.start();            // signed in already, or which question comes first
 *   step = await s.password({ email, password });   // may ask for a new password, the app's code, or setting the app up
 *   const token = await s.token();         // for the header "Authorization: Bearer ..."; undefined: sign in again
 *
 * A page built with Vite needs `define: { global: 'globalThis' }` for the Cognito library.
 */
import { AuthenticationDetails, CognitoUser, CognitoUserPool, type CognitoUserSession, type IAuthenticationCallback } from 'amazon-cognito-identity-js';
import type { PageConfig } from './types.js';

export type SignInStep =
  | { readonly ask: 'nothing' }
  /** E-mail (not in the local mode) and password. */
  | { readonly ask: 'password' }
  /** The local mode, the very first time: choose a password. */
  | { readonly ask: 'first-password' }
  /** The password from the setup is good for one sign-in; choose your own. */
  | { readonly ask: 'new-password' }
  /** Six digits from the authenticator app. */
  | { readonly ask: 'code' }
  /** Set the authenticator app up: show `uri` as a QR code and `key` as text, then ask for the first six digits. */
  | { readonly ask: 'setup-code'; readonly key: string; readonly uri: string }
  /** A code for a new password was sent by e-mail. */
  | { readonly ask: 'reset-code' };

/** A sentence for the person. */
export class SignInError extends Error {
  override readonly name = 'SignInError';
}

export interface SignIn {
  start(): Promise<SignInStep>;
  password(input: { readonly email?: string; readonly password: string }): Promise<SignInStep>;
  newPassword(password: string): Promise<SignInStep>;
  code(digits: string): Promise<SignInStep>;
  /** Sends a code by e-mail. Not in the local mode. */
  forgot(email: string): Promise<SignInStep>;
  reset(input: { readonly code: string; readonly password: string }): Promise<SignInStep>;
  token(): Promise<string | undefined>;
  signOut(): Promise<void>;
}

export interface SignInParts {
  /** Where the sign-in is kept. Default: this browser tab. */
  readonly storage?: Storage;
}
type Kept = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const WORDS: Readonly<Record<string, string>> = {
  NotAuthorizedException: 'The e-mail address or the password is wrong.',
  UserNotFoundException: 'The e-mail address or the password is wrong.',
  CodeMismatchException: 'This code is wrong. Wait for the next one and try again.',
  EnableSoftwareTokenMFAException: 'This code is wrong. Wait for the next one and try again.',
  ExpiredCodeException: 'This code is no longer good. Ask for a new one.',
  InvalidPasswordException: 'This password is too weak. Use at least 12 characters, with small and capital letters and a digit.',
  LimitExceededException: 'Too many tries. Wait a few minutes.',
  TooManyRequestsException: 'Too many tries. Wait a few minutes.',
  TooManyFailedAttemptsException: 'Too many tries. Wait a few minutes.',
  NetworkError: 'There is no connection. Check your internet and try again.',
};

/** Cognito gives several refusals the same name and tells them apart only in its message. */
const BY_MESSAGE: ReadonlyArray<readonly [RegExp, string]> = [
  [/attempts exceeded/i, 'Too many wrong tries. For a while AWS refuses the right password too. Wait 15 minutes, then try again.'],
  [/temporary password has expired/i, 'The first password from the e-mail was good for 7 days, and they are over. Paste the setup line of the AWS guide with " --new-sign-in" at its end: AWS then sends you a new first password.'],
];

export function makeSignIn(config: PageConfig, parts: SignInParts = {}): SignIn {
  const storage: Kept = parts.storage ?? globalThis.sessionStorage;
  return config.mode === 'local' ? new LocalSignIn(storage) : new CognitoSignIn(config, storage);
}

class CognitoSignIn implements SignIn {
  private readonly pool: CognitoUserPool;
  private user: CognitoUser | undefined;
  private asked: SignInStep['ask'] = 'password';
  constructor(config: Extract<PageConfig, { mode: 'aws' }>, private readonly storage: Kept) {
    this.pool = new CognitoUserPool({ UserPoolId: config.userPoolId, ClientId: config.clientId, Storage: storage as Storage });
  }

  private person(email: string): CognitoUser {
    return new CognitoUser({ Username: email.trim().toLowerCase(), Pool: this.pool, Storage: this.storage as Storage });
  }
  private next(step: SignInStep): SignInStep {
    this.asked = step.ask;
    return step;
  }
  /** Turns the library's callbacks into the next question. */
  private ask(run: (user: CognitoUser, back: IAuthenticationCallback) => void): Promise<SignInStep> {
    const user = this.user;
    if (!user) return Promise.reject(new SignInError('Start again with your e-mail address and password.'));
    return new Promise<SignInStep>((resolve, reject) => {
      const no = (err: unknown) => reject(plain(err, this.asked));
      run(user, {
        onSuccess: () => resolve({ ask: 'nothing' }),
        onFailure: no,
        newPasswordRequired: () => resolve({ ask: 'new-password' }),
        totpRequired: () => resolve({ ask: 'code' }),
        mfaSetup: () =>
          user.associateSoftwareToken({
            onFailure: no,
            associateSecretCode: (key) => resolve({ ask: 'setup-code', key, uri: `otpauth://totp/${encodeURIComponent(`Archive Suite:${user.getUsername()}`)}?secret=${key}&issuer=${encodeURIComponent('Archive Suite')}` }),
          }),
      });
    }).then((s) => this.next(s));
  }

  async start(): Promise<SignInStep> {
    return this.next({ ask: (await this.token()) ? 'nothing' : 'password' });
  }
  async password(o: { email?: string; password: string }): Promise<SignInStep> {
    const Username = (o.email ?? '').trim().toLowerCase();
    if (!Username || !o.password) throw new SignInError('Enter your e-mail address and your password.');
    this.asked = 'password';
    this.user = this.person(Username);
    return this.ask((user, back) => user.authenticateUser(new AuthenticationDetails({ Username, Password: o.password }), back));
  }
  newPassword(password: string): Promise<SignInStep> {
    return this.ask((user, back) => user.completeNewPasswordChallenge(password, {}, back));
  }
  code(digits: string): Promise<SignInStep> {
    const d = digits.replace(/\D/g, '');
    if (d.length !== 6) return Promise.reject(new SignInError('The code has six digits.'));
    return this.ask((user, back) => (this.asked === 'setup-code' ? user.verifySoftwareToken(d, 'Authenticator app', back) : user.sendMFACode(d, back, 'SOFTWARE_TOKEN_MFA')));
  }
  forgot(email: string): Promise<SignInStep> {
    if (!email.trim()) return Promise.reject(new SignInError('Enter your e-mail address.'));
    const user = (this.user = this.person(email));
    return new Promise<SignInStep>((resolve, reject) => {
      const sent = () => resolve(this.next({ ask: 'reset-code' }));
      user.forgotPassword({ onSuccess: sent, inputVerificationCode: sent, onFailure: (err) => reject(plain(err, 'reset-code')) });
    });
  }
  reset(o: { code: string; password: string }): Promise<SignInStep> {
    const user = this.user;
    if (!user) return Promise.reject(new SignInError('Ask for a new code first.'));
    return new Promise((resolve, reject) => user.confirmPassword(o.code.trim(), o.password, { onSuccess: () => resolve(this.next({ ask: 'password' })), onFailure: (err) => reject(plain(err, 'reset-code')) }));
  }
  /** The library renews the sign-in by itself when it is about to end. */
  token(): Promise<string | undefined> {
    const user = this.pool.getCurrentUser();
    if (!user) return Promise.resolve(undefined);
    return new Promise((resolve, reject) =>
      user.getSession((err: Error | null, session: CognitoUserSession | null) => {
        if (err && nameOf(err) === 'NetworkError') return reject(plain(err, 'password'));
        resolve(!err && session?.isValid() ? session.getAccessToken().getJwtToken() : undefined);
      }),
    );
  }
  async signOut(): Promise<void> {
    // Ends the sign-in at Cognito too, not only in this browser.
    const user = this.pool.getCurrentUser();
    if (user) await new Promise<void>((done) => user.getSession((err: Error | null) => (err ? (user.signOut(), done()) : user.signOut(() => done()))));
    this.user = undefined;
    this.asked = 'password';
  }
}

function nameOf(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown; message?: unknown };
  if (e?.message === 'Network error' || e?.name === 'TypeError') return 'NetworkError';
  return String(e?.code ?? e?.name ?? '');
}
function plain(err: unknown, asked: SignInStep['ask']): SignInError {
  const name = nameOf(err);
  const known = name === 'NotAuthorizedException' && BY_MESSAGE.find(([words]) => words.test(String((err as { message?: unknown })?.message ?? '')));
  if (known) return new SignInError(known[1]);
  // A few minutes after the password the whole sign-in has to begin again.
  if (name === 'NotAuthorizedException' && asked !== 'password') return new SignInError('This took too long. Start again with your e-mail address and password.');
  if (name === 'PasswordResetRequiredException') return new SignInError('Choose "Forgot password" to set a new one.');
  return new SignInError(WORDS[name] ?? 'Signing in didn\'t work. Try it once more.');
}

const KEY = 'archive-suite-token';
function parsed(text: string): object | undefined {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' ? v : undefined;
  } catch {
    return undefined;
  }
}

class LocalSignIn implements SignIn {
  constructor(private readonly storage: Kept) {}

  private async call(path: string, password?: string): Promise<{ status: number; body: { error?: string; token?: string; expiresIn?: number; first?: boolean } }> {
    let r: Response;
    let text: string;
    try {
      r = await fetch(`/api/local/${path}`, password === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
      text = await r.text();
    } catch {
      throw new SignInError(WORDS.NetworkError);
    }
    const body = parsed(text);
    if (!body) throw new SignInError('The program sent an answer this page can\'t read. Look whether it still runs in its window, then try again.');
    return { status: r.status, body };
  }
  async start(): Promise<SignInStep> {
    if (await this.token()) return { ask: 'nothing' };
    return { ask: (await this.call('signin')).body.first ? 'first-password' : 'password' };
  }
  private async enter(path: string, password: string): Promise<SignInStep> {
    const { status, body } = await this.call(path, password);
    if (status !== 200 || !body.token) throw new SignInError(body.error ?? 'Signing in didn\'t work. Try it once more.');
    this.storage.setItem(KEY, JSON.stringify({ token: body.token, until: Date.now() + (body.expiresIn ?? 0) * 1000 }));
    return { ask: 'nothing' };
  }
  password(o: { password: string }): Promise<SignInStep> {
    return this.enter('signin', o.password);
  }
  newPassword(password: string): Promise<SignInStep> {
    return this.enter('first', password);
  }
  code(): Promise<SignInStep> {
    return Promise.reject(new SignInError('The local mode has no authenticator app.'));
  }
  forgot(): Promise<SignInStep> {
    return Promise.reject(new SignInError('The local mode can\'t send e-mail. Delete the folder of the local mode to start again.'));
  }
  reset(): Promise<SignInStep> {
    return this.forgot();
  }
  async token(): Promise<string | undefined> {
    // One that is damaged counts as none.
    const have = parsed(this.storage.getItem(KEY) ?? '') as { token?: unknown; until?: unknown } | undefined;
    return typeof have?.token === 'string' && typeof have.until === 'number' && have.until > Date.now() ? have.token : undefined;
  }
  async signOut(): Promise<void> {
    const token = await this.token();
    this.storage.removeItem(KEY);
    if (token) await fetch('/api/local/signout', { method: 'POST', headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
  }
}
