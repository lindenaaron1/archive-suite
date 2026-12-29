/**
 * Sign-ins that need nobody after the setup: client credentials, a refresh token that renews itself, and signed JWT for
 * service accounts. Each gives an `Auth` for ctx.http, which asks for a new token by itself after a refusal.
 */
import { constants, createHash, createHmac, createPrivateKey, randomBytes, sign } from 'node:crypto';
import { Problem, type Connector, type Ctx, type SignIn } from './contract.js';
import type { Explained, Http } from './http.js';

type Token = { readonly access: string; readonly until: number };
type TokenAuth = (fresh: boolean) => Promise<string>;

/** Asked again this long before a token runs out. */
const EARLY = 5 * 60_000;

const inMemory = new WeakMap<object, Map<string, Token>>();

async function remembered(ctx: Ctx, name: string, fresh: boolean, get: () => Promise<Token>): Promise<string> {
  let tokens = inMemory.get(ctx);
  if (!tokens) inMemory.set(ctx, (tokens = new Map()));
  const have = tokens.get(name);
  if (!fresh && have && have.until - EARLY > ctx.now().getTime()) return have.access;
  const token = await get();
  tokens.set(name, token);
  return token.access;
}

/** What a token address says when it refuses, in words a person can use. */
function explainToken(a: Explained): Problem | undefined {
  const code = String(a.json?.error ?? a.json?.code ?? '');
  const more = { status: a.status, code: code.slice(0, 60) };
  if (a.status === 429 || a.status >= 500) return undefined;
  if (code === 'invalid_grant') return new Problem('key', 'The sign-in at the service has ended or was taken back. Sign in again, or make a new key.', more);
  if (code === 'invalid_client' || code === 'unauthorized_client') return new Problem('key', 'The service refused the app id or the app secret. Check both.', more);
  if (code === 'invalid_scope' || code === 'access_denied' || code === 'consent_required') return new Problem('permission', 'The app is missing a right at the service. Check the rights in the setup steps.', more);
  if (a.status >= 400) return new Problem('key', `The service refused the sign-in${code ? ` (${code.slice(0, 60)})` : ''}. Check the key.`, more);
  return undefined;
}

interface TokenAnswer {
  access_token?: string;
  expires_in?: number | string;
  refresh_token?: string;
  [k: string]: unknown;
}

async function askToken(http: Http, url: string, form: Record<string, string>, basic?: readonly [string, string], body: 'form' | 'json' = 'form'): Promise<TokenAnswer> {
  const answer = await http.with({ explain: explainToken }).json<TokenAnswer>(url, { ...(body === 'json' ? { json: form } : { form }), ...(basic ? { auth: { basic } } : {}) });
  if (!answer || typeof answer.access_token !== 'string') throw new Problem('format', 'The service answered the sign-in without a token.');
  return answer;
}

const lives = (ctx: Pick<Ctx, 'now'>, a: TokenAnswer): number => ctx.now().getTime() + (Number(a.expires_in) > 0 ? Number(a.expires_in) : 3600) * 1000;

export interface ClientCredentials {
  readonly tokenUrl: string;
  readonly id: string;
  readonly secret: string;
  readonly scope?: string;
  /** Default "body". */
  readonly clientAuth?: 'body' | 'basic';
  /** More for the request: resource, audience, account_id; `grant_type` may be replaced. */
  readonly extra?: Readonly<Record<string, string>>;
  /** How the token address wants its request. Default "form". */
  readonly body?: 'form' | 'json';
  /** What the service calls the app's id in the request. Default "client_id". */
  readonly idName?: string;
}

/** The app signs in for itself, without a person. */
export function clientCredentials(ctx: Ctx, c: ClientCredentials): TokenAuth {
  return async (fresh) =>
    `Bearer ${await remembered(ctx, `cc ${c.tokenUrl} ${c.id} ${c.scope ?? ''} ${JSON.stringify(c.extra ?? {})}`, fresh, async () => {
      const basic = c.clientAuth === 'basic';
      const a = await askToken(
        ctx.http,
        c.tokenUrl,
        { grant_type: 'client_credentials', ...(basic ? {} : { [c.idName ?? 'client_id']: c.id, client_secret: c.secret }), ...(c.scope ? { scope: c.scope } : {}), ...c.extra },
        basic ? [c.id, c.secret] : undefined,
        c.body,
      );
      return { access: a.access_token!, until: lives(ctx, a) };
    })}`;
}

// --- JWT -----------------------------------------------------------------------------------------------------------------

export type JwtAlgorithm = 'RS256' | 'RS384' | 'RS512' | 'PS256' | 'PS384' | 'PS512' | 'ES256' | 'ES384' | 'ES512' | 'HS256' | 'HS384' | 'HS512' | 'EdDSA';

/** Line breaks of a pasted private key come as "\n" in many files. */
export const tidyKey = (key: string): string => key.replace(/\\n/g, '\n').trim();

export function signJwt(j: { readonly algorithm?: JwtAlgorithm; readonly key: string; readonly claims: object; readonly header?: object }): string {
  const algorithm = j.algorithm ?? 'RS256';
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const text = `${part({ alg: algorithm, typ: 'JWT', ...j.header })}.${part(j.claims)}`;
  // The number in the name is the length of the hash: RS512 signs with SHA-512.
  const hash = `sha${algorithm.slice(2)}`;
  if (algorithm.startsWith('HS')) return `${text}.${createHmac(hash, j.key).update(text).digest('base64url')}`;
  let signature: Buffer;
  try {
    const key = createPrivateKey(tidyKey(j.key));
    const data = Buffer.from(text);
    if (algorithm === 'EdDSA') signature = sign(null, data, key);
    else if (algorithm.startsWith('ES')) signature = sign(hash, data, { key, dsaEncoding: 'ieee-p1363' });
    else if (algorithm.startsWith('PS')) signature = sign(hash, data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: Number(algorithm.slice(2)) / 8 });
    else signature = sign(hash, data, key);
  } catch {
    throw new Problem('setup', 'The private key can\'t be read. Paste the whole key, with its first and last line.');
  }
  return `${text}.${signature.toString('base64url')}`;
}

/** The claims of a JWT, unchecked; {} if it is none. Good for showing when a key runs out. */
export function jwtClaims(jwt: string): Record<string, unknown> {
  try {
    const o = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as unknown;
    return o && typeof o === 'object' ? (o as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface JwtBearer {
  readonly tokenUrl: string;
  /** The signed JWT: a fixed one from the service, or a function that signs a new one. */
  readonly assertion: string | (() => string);
  readonly basic?: readonly [string, string];
  readonly extra?: Readonly<Record<string, string>>;
  /** Tells apart several sign-ins of one connection, such as one for each mailbox. */
  readonly name?: string;
  /** How the token address wants its request. Default "form". */
  readonly body?: 'form' | 'json';
}

/** A JWT is changed for a token (RFC 7523). */
export function jwtBearer(ctx: Ctx, c: JwtBearer): TokenAuth {
  const name = `jwt ${c.tokenUrl} ${c.name ?? (typeof c.assertion === 'string' ? c.assertion.slice(-16) : '')} ${JSON.stringify(c.extra ?? {})}`;
  return async (fresh) =>
    `Bearer ${await remembered(ctx, name, fresh, async () => {
      const assertion = typeof c.assertion === 'string' ? c.assertion : c.assertion();
      const a = await askToken(ctx.http, c.tokenUrl, { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion, ...c.extra }, c.basic, c.body);
      return { access: a.access_token!, until: lives(ctx, a) };
    })}`;
}

export interface GoogleKey {
  readonly client_email: string;
  readonly private_key: string;
  readonly private_key_id?: string;
  readonly token_uri?: string;
  readonly client_id?: string;
}

/** Reads the JSON key file of a Google service account; says what is wrong in plain words. */
export function googleKey(text: string): GoogleKey {
  let k: Partial<GoogleKey> | undefined;
  try {
    k = JSON.parse(text) as Partial<GoogleKey>;
  } catch {
    k = undefined;
  }
  if (!k || typeof k.client_email !== 'string' || typeof k.private_key !== 'string') {
    throw new Problem('setup', 'This is not the key file of a service account. It is a JSON file with "client_email" and "private_key" in it. Paste the whole file.');
  }
  return k as GoogleKey;
}

/** A Google service account that acts for one person of the workspace (domain-wide delegation). */
export function googleServiceAccount(ctx: Ctx, c: { readonly key: GoogleKey; readonly scopes: readonly string[]; readonly subject?: string }): TokenAuth {
  const tokenUrl = 'https://oauth2.googleapis.com/token';
  return jwtBearer(ctx, {
    tokenUrl,
    name: `${c.subject ?? ''} ${c.scopes.join(' ')}`,
    assertion: () => {
      const now = Math.floor(ctx.now().getTime() / 1000);
      return signJwt({
        key: c.key.private_key,
        header: c.key.private_key_id ? { kid: c.key.private_key_id } : {},
        claims: { iss: c.key.client_email, scope: c.scopes.join(' '), aud: tokenUrl, iat: now, exp: now + 3600, ...(c.subject ? { sub: c.subject } : {}) },
      });
    },
  });
}

// --- Sign-in on the service's page -----------------------------------------------------------------------------------------

/** Kept in the secret store under this name. */
const SIGN_IN = 'sign-in';
type Kept = { refresh?: string; access?: string; until?: number };

export function signInOf(connector: Pick<Connector, 'signIn' | 'name'>, field: (id: string) => string): SignIn {
  const s = typeof connector.signIn === 'function' ? connector.signIn(field) : connector.signIn;
  if (!s) throw new Problem('setup', `${connector.name} has no sign-in page.`);
  return s;
}

/** The address the person is sent to. Keep `verifier` until they come back. */
export function startSignIn(s: SignIn, o: { readonly field: (id: string) => string; readonly state: string; readonly returnAddress: string }): { url: string; verifier?: string } {
  const u = new URL(s.authorizeUrl);
  const verifier = s.proofKey === false ? undefined : randomBytes(48).toString('base64url');
  const query: Record<string, string> = {
    response_type: 'code',
    [s.clientIdName ?? 'client_id']: o.field(s.clientId),
    redirect_uri: o.returnAddress,
    scope: s.scopes.join(s.scopeSeparator ?? ' '),
    state: o.state,
    ...(verifier ? { code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' } : {}),
    ...s.extra,
  };
  for (const [k, v] of Object.entries(query)) if (v !== '') u.searchParams.set(k, v);
  return { url: u.toString(), verifier };
}

const clientOf = (s: SignIn, field: (id: string) => string): { form: Record<string, string>; basic?: readonly [string, string] } => {
  const id = field(s.clientId);
  const secret = s.clientSecret ? field(s.clientSecret) : '';
  return s.clientAuth === 'basic' ? { form: {}, basic: [id, secret] } : { form: { [s.clientIdName ?? 'client_id']: id, ...(secret ? { client_secret: secret } : {}) } };
};

/** Changes the code for tokens and keeps them. */
export async function finishSignIn(ctx: Ctx, s: SignIn, code: string, verifier: string | undefined): Promise<void> {
  const client = clientOf(s, ctx.field.bind(ctx));
  const a = await askToken(
    ctx.http,
    s.tokenUrl,
    { grant_type: 'authorization_code', code, redirect_uri: ctx.addresses.signInReturn, ...client.form, ...(verifier ? { code_verifier: verifier } : {}) },
    client.basic,
    s.tokenBody,
  );
  const kept: Kept = { refresh: a.refresh_token, access: a.access_token, until: a.refresh_token || a.expires_in ? lives(ctx, a) : undefined };
  await ctx.keep.set(SIGN_IN, JSON.stringify(kept));
}

/** For ctx.http: a token of the person's sign-in, renewed when needed. A new refresh token is kept before it is used. */
export function accessToken(ctx: Ctx, connector: Pick<Connector, 'signIn' | 'name'>): TokenAuth {
  return async (fresh) => {
    const kept = JSON.parse((await ctx.keep.get(SIGN_IN)) ?? '{}') as Kept;
    if (!kept.access && !kept.refresh) throw new Problem('key', `Not signed in yet. Press "Sign in with ${connector.name}" on this connection.`);
    const good = kept.access && (kept.until === undefined || kept.until - EARLY > ctx.now().getTime());
    if (good && !fresh) return `Bearer ${kept.access}`;
    if (!kept.refresh) throw new Problem('key', `The sign-in at ${connector.name} has run out. Sign in again on this connection.`);
    // Many services take a renewal only once. A test from the page and a run can meet here, so before the renewal, and
    // after one that was refused, the store is read again: if the other one was faster, its token is the one to use.
    const latest = async (): Promise<Kept> => JSON.parse((await (ctx.keep.latest ?? ctx.keep.get)(SIGN_IN)) ?? '{}') as Kept;
    const newer = (now: Kept): string | undefined => (now.access && now.access !== kept.access && (now.until === undefined || now.until - EARLY > ctx.now().getTime()) ? `Bearer ${now.access}` : undefined);
    const before = await latest();
    const already = newer(before);
    if (already) return already;
    const refresh = before.refresh ?? kept.refresh;
    const s = signInOf(connector, ctx.field.bind(ctx));
    const client = clientOf(s, ctx.field.bind(ctx));
    let a: Awaited<ReturnType<typeof askToken>>;
    try {
      a = await askToken(ctx.http, s.tokenUrl, { grant_type: 'refresh_token', refresh_token: refresh, ...client.form }, client.basic, s.tokenBody);
    } catch (err) {
      const other = err instanceof Problem && err.kind === 'key' ? newer(await latest()) : undefined;
      if (other) return other;
      throw err;
    }
    await ctx.keep.set(SIGN_IN, JSON.stringify({ refresh: a.refresh_token ?? refresh, access: a.access_token, until: lives(ctx, a) } satisfies Kept));
    return `Bearer ${a.access_token}`;
  };
}
