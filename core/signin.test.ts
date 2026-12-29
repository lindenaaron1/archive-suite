import { constants, createPublicKey, createVerify, generateKeyPairSync, sign, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { defineConnector, WrongSignature, type Connector } from './contract.js';
import { makeCtx } from './context.js';
import { answerJson, type FakeRequest, type World } from './fake.js';
import { accessToken, clientCredentials, finishSignIn, googleKey, googleServiceAccount, jwtClaims, signJwt, startSignIn } from './oauth.js';
import { allServices } from './services.js';
import { Bench } from './testkit.js';
import { checkEd25519, checkHmac, checkOwnSignature, checkTime, hmac, signBody, signDevice } from './webhook.js';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

const connector: Connector = defineConnector({
  id: 'signs-in',
  name: 'Acme',
  group: 'chat',
  fields: [{ id: 'app', label: 'App', kind: 'text' }, { id: 'secret', label: 'Secret', kind: 'secret' }],
  setup: [{ text: 'x' }],
  signIn: { authorizeUrl: 'https://acme.example.com/authorize', tokenUrl: 'https://acme.example.com/token', scopes: ['read', 'offline'], clientId: 'app', clientSecret: 'secret' },
  test: async () => ({ ok: true, message: 'ok' }),
});

async function ctxFor(answer: (r: FakeRequest) => ReturnType<World['answer']>) {
  const b = new Bench({ connector, fields: { app: 'app-1', secret: 'app-secret-1' } }, { answer });
  const c = await b.connect();
  return { b, c, ctx: (await makeCtx(b.deps, { ...b.entry, connector }, c, b.deps.now().getTime() + 24 * 3_600_000)).ctx };
}

describe('sign-ins that need nobody', () => {
  it('client credentials: one token for many calls, a new one when it is old', async () => {
    let n = 0;
    const { b, ctx } = await ctxFor((r) => {
      expect(r.form).toMatchObject({ grant_type: 'client_credentials', client_id: 'i', client_secret: 's-e-c-r-e-t', scope: 'x' });
      return answerJson({ access_token: `t${++n}`, expires_in: 1000 });
    });
    const auth = clientCredentials(ctx, { tokenUrl: 'https://acme.example.com/token', id: 'i', secret: 's-e-c-r-e-t', scope: 'x' });
    expect(await auth(false)).toBe('Bearer t1');
    expect(await auth(false)).toBe('Bearer t1');
    expect(await auth(true)).toBe('Bearer t2');
    b.pass(900_000);
    expect(await auth(false)).toBe('Bearer t3');
  });

  it('a Google service account signs for each person of its own', async () => {
    const seen: string[] = [];
    const { ctx } = await ctxFor((r) => {
      const jwt = r.form.assertion;
      const [h, p, s] = jwt.split('.');
      expect(createVerify('sha256').update(`${h}.${p}`).verify(rsa.publicKey, Buffer.from(s, 'base64url'))).toBe(true);
      const claims = jwtClaims(jwt);
      expect(claims).toMatchObject({ iss: 'robot@example.com', aud: 'https://oauth2.googleapis.com/token', scope: 'a b' });
      seen.push(String(claims.sub));
      return answerJson({ access_token: `for ${String(claims.sub)}`, expires_in: 3600 });
    });
    const key = googleKey(JSON.stringify({ client_email: 'robot@example.com', private_key: pem }));
    for (const who of ['pat@example.com', 'kim@example.com', 'pat@example.com']) expect(await googleServiceAccount(ctx, { key, scopes: ['a', 'b'], subject: who })(false)).toBe(`Bearer for ${who}`);
    expect(seen).toEqual(['pat@example.com', 'kim@example.com']);
    expect(() => googleKey('{"type":"x"}')).toThrow(/key file of a service account/);
  });

  it('a sign-in on the service\'s page renews itself and keeps the new refresh token', async () => {
    const forms: Array<Record<string, string>> = [];
    let n = 0;
    const { b, c, ctx } = await ctxFor((r) => {
      forms.push({ ...r.form });
      return answerJson({ access_token: `access-token-${++n}`, refresh_token: `refresh-token-${n}`, expires_in: 3600 });
    });
    const s = connector.signIn as Exclude<Connector['signIn'], ((...a: never[]) => unknown) | undefined>;
    await expect(accessToken(ctx, connector)(false)).rejects.toMatchObject({ kind: 'key' });
    const start = startSignIn(s, { field: ctx.field, state: 'st', returnAddress: ctx.addresses.signInReturn });
    const u = new URL(start.url);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ client_id: 'app-1', response_type: 'code', scope: 'read offline', state: 'st', redirect_uri: 'https://archive.example.com/signin/return', code_challenge_method: 'S256' });
    await finishSignIn(ctx, s, 'the-code', start.verifier);
    expect(forms[0]).toMatchObject({ grant_type: 'authorization_code', code: 'the-code', client_secret: 'app-secret-1', code_verifier: start.verifier });
    expect(await accessToken(ctx, connector)(false)).toBe('Bearer access-token-1');
    b.pass(3_600_000);
    expect(await accessToken(ctx, connector)(false)).toBe('Bearer access-token-2');
    expect(forms[1]).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'refresh-token-1' });
    expect(b.secrets.all.get(`connection/${c.id}`)!['keep.sign-in']).toContain('refresh-token-2');
  });

  it('two that renew at the same time don\'t lose the sign-in: the slower one takes what the faster one got', async () => {
    // The service takes each refresh token once, as many do.
    let n = 1;
    let valid = 'refresh-token-1';
    const asked: string[] = [];
    const b = new Bench({ connector, fields: { app: 'app-1', secret: 'app-secret-1' } }, {
      answer: (r: FakeRequest) => {
        asked.push(r.form.refresh_token);
        if (r.form.refresh_token !== valid) return answerJson({ error: 'invalid_grant' }, 400);
        valid = `refresh-token-${++n}`;
        return answerJson({ access_token: `access-token-${n}`, refresh_token: valid, expires_in: 3600 });
      },
    });
    const c = await b.connect();
    const ctx = async () => (await makeCtx(b.deps, { ...b.entry, connector }, c, b.deps.now().getTime() + 24 * 3_600_000)).ctx;
    await (await ctx()).keep.set('sign-in', JSON.stringify({ refresh: 'refresh-token-1', access: 'access-token-1', until: b.deps.now().getTime() + 60_000 }));
    const run = await ctx();
    const page = await ctx();
    b.pass(3_600_000);
    // Both saw the old token. The run renews first.
    expect(await accessToken(run, connector)(false)).toBe('Bearer access-token-2');
    // The page reads the store before it asks, and finds the new one: the service isn't asked a second time.
    expect(await accessToken(page, connector)(false)).toBe('Bearer access-token-2');
    expect(asked).toEqual(['refresh-token-1']);

    // Really at the same moment: the second one had looked into the store before the first one wrote. It asks with the
    // old token, is refused, looks again and takes what the first one got.
    b.pass(3_600_000);
    const one = await ctx();
    const two = await ctx();
    const old = await two.keep.get('sign-in');
    let looks = 0;
    const early = { ...two, keep: { ...two.keep, latest: async (name: string) => (looks++ === 0 ? old : two.keep.latest!(name)) } };
    expect(await accessToken(one, connector)(false)).toBe('Bearer access-token-3');
    expect(await accessToken(early, connector)(false)).toBe('Bearer access-token-3');
    expect(asked).toEqual(['refresh-token-1', 'refresh-token-2', 'refresh-token-2']);
    expect(JSON.parse(b.secrets.all.get(`connection/${c.id}`)!['keep.sign-in'])).toMatchObject({ refresh: 'refresh-token-3', access: 'access-token-3' });
  });

  it('says that a sign-in was taken back', async () => {
    const { ctx } = await ctxFor(() => answerJson({ error: 'invalid_grant', error_description: 'app-secret-1' }, 400));
    await ctx.keep.set('sign-in', JSON.stringify({ refresh: 'old-refresh' }));
    const e = await accessToken(ctx, connector)(false).catch((x: unknown) => x);
    expect(e).toMatchObject({ kind: 'key', message: expect.stringContaining('Sign in again') });
    expect(String(e)).not.toContain('app-secret-1');
  });

  it('signs JWT in every way services ask for', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwt = signJwt({ algorithm: 'ES256', key: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, claims: { a: 1 } });
    const [h, p, s] = jwt.split('.');
    expect(verify('sha256', Buffer.from(`${h}.${p}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))).toBe(true);
    const hs = signJwt({ algorithm: 'HS256', key: 'k', claims: { a: 1 } }).split('.');
    expect(hs[2]).toBe(hmac('sha256', 'k', `${hs[0]}.${hs[1]}`, 'base64url'));
    expect(signJwt({ key: pem.replace(/\n/g, '\\n'), claims: {} })).toMatch(/^ey/);
    expect(() => signJwt({ key: 'nonsense', claims: {} })).toThrow(/private key/);
  });

  it('signs JWT with the longer hashes, with PSS and with Ed25519', () => {
    const parts = (jwt: string) => {
      const [h, p, sig] = jwt.split('.');
      return { head: JSON.parse(Buffer.from(h, 'base64url').toString()) as { alg: string }, signed: Buffer.from(`${h}.${p}`), signature: Buffer.from(sig, 'base64url') };
    };
    for (const [algorithm, hash] of [['RS256', 'sha256'], ['RS384', 'sha384'], ['RS512', 'sha512']] as const) {
      const j = parts(signJwt({ algorithm, key: pem, claims: { a: 1 } }));
      expect(j.head.alg).toBe(algorithm);
      expect(verify(hash, j.signed, rsa.publicKey, j.signature), algorithm).toBe(true);
    }
    // The same key and claims, signed with another hash, must not pass for RS512.
    const wrong = parts(signJwt({ algorithm: 'RS256', key: pem, claims: { a: 1 } }));
    expect(verify('sha512', wrong.signed, rsa.publicKey, wrong.signature)).toBe(false);
    for (const [algorithm, hash, saltLength] of [['PS256', 'sha256', 32], ['PS512', 'sha512', 64]] as const) {
      const j = parts(signJwt({ algorithm, key: pem, claims: { a: 1 } }));
      expect(verify(hash, j.signed, { key: rsa.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength }, j.signature), algorithm).toBe(true);
    }
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-521' });
    const es = parts(signJwt({ algorithm: 'ES512', key: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, claims: {} }));
    expect(verify('sha512', es.signed, { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, es.signature)).toBe(true);
    const ed = generateKeyPairSync('ed25519');
    const e = parts(signJwt({ algorithm: 'EdDSA', key: ed.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, claims: {} }));
    expect(verify(null, e.signed, ed.publicKey, e.signature)).toBe(true);
    const hs = signJwt({ algorithm: 'HS512', key: 'k', claims: { a: 1 } }).split('.');
    expect(hs[2]).toBe(hmac('sha512', 'k', `${hs[0]}.${hs[1]}`, 'base64url'));
  });

  it('names the client field as the service wants it, and sends JSON where a service asks for it', async () => {
    const odd: Connector = { ...connector, signIn: { authorizeUrl: 'https://acme.example.com/authorize', tokenUrl: 'https://acme.example.com/token', scopes: ['read'], clientId: 'app', clientSecret: 'secret', clientIdName: 'client_key', tokenBody: 'json' } };
    const seen: FakeRequest[] = [];
    const b = new Bench({ connector: odd, fields: { app: 'app-1', secret: 'app-secret-1' } }, { answer: (r) => (seen.push(r), answerJson({ access_token: `access-token-${seen.length}`, refresh_token: 'refresh-token-1', expires_in: 3600 })) });
    const c = await b.connect();
    const { ctx } = await makeCtx(b.deps, { ...b.entry, connector: odd }, c, b.deps.now().getTime() + 24 * 3_600_000);
    const s = odd.signIn as Exclude<Connector['signIn'], ((...a: never[]) => unknown) | undefined>;
    const start = startSignIn(s, { field: ctx.field, state: 'st', returnAddress: ctx.addresses.signInReturn });
    const query = Object.fromEntries(new URL(start.url).searchParams);
    expect(query).toMatchObject({ client_key: 'app-1', response_type: 'code' });
    expect(query.client_id).toBeUndefined();
    await finishSignIn(ctx, s, 'the-code', start.verifier);
    expect(seen[0].headers['content-type']).toContain('application/json');
    expect(seen[0].json).toMatchObject({ grant_type: 'authorization_code', code: 'the-code', client_key: 'app-1', client_secret: 'app-secret-1' });
    expect(seen[0].json.client_id).toBeUndefined();
    b.pass(3_600_000);
    expect(await accessToken(ctx, odd)(false)).toBe('Bearer access-token-2');
    expect(seen[1].json).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'refresh-token-1', client_key: 'app-1' });

    const { ctx: plain } = await ctxFor((r) => {
      expect(r.headers['content-type']).toContain('application/json');
      expect(r.json).toEqual({ grant_type: 'client_credentials', client_key: 'i', client_secret: 's-e-c-r-e-t' });
      return answerJson({ access_token: 't', expires_in: 1000 });
    });
    expect(await clientCredentials(plain, { tokenUrl: 'https://acme.example.com/token', id: 'i', secret: 's-e-c-r-e-t', body: 'json', idName: 'client_key' })(false)).toBe('Bearer t');
  });
});

describe('signatures of webhooks', () => {
  const now = new Date('2026-03-02T12:00:00Z');
  const time = String(now.getTime() / 1000);
  it('checks HMAC in the usual forms and refuses an empty key', () => {
    checkHmac({ key: 'k', signed: 'body', signature: hmac('sha256', 'k', 'body') });
    checkHmac({ key: 'k', signed: 'body', signature: `sha256=${hmac('sha256', 'k', 'body').toUpperCase()}`.replace('SHA256', 'sha256'), prefix: 'sha256=' });
    checkHmac({ key: 'k', signed: 'body', signature: hmac('sha1', 'k', 'body', 'base64'), algorithm: 'sha1', encoding: 'base64' });
    for (const bad of [undefined, '', 'x', hmac('sha256', 'other', 'body')]) expect(() => checkHmac({ key: 'k', signed: 'body', signature: bad })).toThrow(WrongSignature);
    expect(() => checkHmac({ key: '', signed: 'body', signature: hmac('sha256', '', 'body') })).toThrow(WrongSignature);
  });
  it('refuses old and missing time stamps', () => {
    checkTime(time, now);
    checkTime(String(now.getTime() - 60_000), now);
    for (const bad of [undefined, '', 'soon', String(Number(time) - 301), String(Number(time) + 400)]) expect(() => checkTime(bad, now), String(bad)).toThrow(WrongSignature);
  });
  it('checks Ed25519', () => {
    const k = generateKeyPairSync('ed25519');
    const raw = createPublicKey(k.privateKey).export({ type: 'spki', format: 'der' }).subarray(-32);
    const s = sign(null, Buffer.from('body'), k.privateKey);
    checkEd25519(raw.toString('hex'), 'body', s.toString('hex'));
    checkEd25519(raw.toString('base64'), 'body', s.toString('base64'));
    expect(() => checkEd25519(raw.toString('hex'), 'other', s.toString('hex'))).toThrow(WrongSignature);
    expect(() => checkEd25519('nonsense', 'body', undefined)).toThrow(WrongSignature);
  });
  it('signs its own requests as the steps of the connection say', () => {
    // The check value of the steps of "Signed webhook", and the one the phone app, the computer helper and the browser button test against.
    expect(signBody('made-up-key', 1767225600, '{"id":"1"}')).toBe('sha256=9b786f7cbc6efa9a0bcecc2d12b0b6daf8dc1c2be93f5364ac4bfd3c1f28877d');
    expect(signDevice('made-up-key', 1767225600, 'post', '/device/v1/items', '{"items":[]}')).toBe('sha256=74d4502dd59eed1873d484ceaeaaa745a7046d7221676de8a5963aa2a4519016');
    const body = Buffer.from('{}');
    const headers = { 'x-archive-time': time, 'x-archive-signature': signBody('k', time, body) };
    checkOwnSignature('k', { headers, body }, now);
    expect(() => checkOwnSignature('k', { headers, body: Buffer.from('{ }') }, now)).toThrow(WrongSignature);
    expect(() => checkOwnSignature('', { headers: { ...headers, 'x-archive-signature': signBody('', time, body) }, body }, now)).toThrow(WrongSignature);
  });
  it('the steps of "Signed webhook" say how a request is signed, with a value that is true', () => {
    const steps = allServices().get('signed-webhook')!.connector!.setup;
    const words = steps.map((x) => x.text).join('\n');
    expect(steps.every((x) => !x.link)).toBe(true);
    expect(words).toContain('x-archive-time');
    expect(words).toContain('x-archive-signature');
    expect(words).toContain('HMAC-SHA256');
    const m = /with the key (\S+), the time (\d+) and the body (\S+) the header x-archive-signature is (sha256=[0-9a-f]{64})/.exec(words)!;
    expect(m).not.toBeNull();
    expect(signBody(m[1], Number(m[2]), m[3])).toBe(m[4]);
    // The request the steps describe is let in, and the same one with another body is not.
    const at = new Date(Number(m[2]) * 1000 + 60_000);
    const request = (body: string) => ({ headers: { 'x-archive-time': m[2], 'x-archive-signature': m[4] }, body: Buffer.from(body) });
    checkOwnSignature(m[1], request(m[3]), at);
    expect(() => checkOwnSignature(m[1], request('{"id":"2"}'), at)).toThrow(WrongSignature);
    expect(() => checkOwnSignature(m[1], request(m[3]), new Date(at.getTime() + 6 * 60_000))).toThrow(WrongSignature);
    // The address and the key of the connection are shown with it.
    expect(steps.map((x) => x.copy).filter(Boolean)).toEqual(['webhook-address', 'webhook-key']);
  });
});
