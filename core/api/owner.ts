/**
 * A second lock behind the check of the gateway. The gateway has looked at the signature of the token; this looks once
 * more at what the token says, so that a change of the gateway's settings alone lets nobody in.
 */

/** The one sign-in this archive trusts. */
export interface SignIn {
  /** Who gives out the tokens: the address of the archive's own list of people. */
  readonly issuer: string;
  /** The page's own number there. */
  readonly client: string;
  /** The number of the one person who may sign in, as the setup wrote it down. */
  readonly owner: string;
}

/**
 * True only for the token the page sends after a sign-in: given out by this archive's own sign-in, for this archive's
 * own page and its owner, meant for calling the API, and not run out. Somebody else who got into the list of people is
 * no owner. `claims`: what the token says, as the gateway hands it on;
 * numbers may come as text.
 */
export function isOwner(claims: Readonly<Record<string, unknown>> | undefined, signIn: SignIn, now: Date): boolean {
  if (!claims || !signIn.issuer || !signIn.client || !signIn.owner) return false;
  const text = (name: string): string | undefined => (typeof claims[name] === 'string' && claims[name] ? (claims[name] as string) : undefined);
  const until = typeof claims.exp === 'number' || typeof claims.exp === 'string' ? Number(claims.exp) : Number.NaN;
  return (
    text('sub') === signIn.owner &&
    text('iss') === signIn.issuer &&
    // The token for calling the API. The other one, which says who the person is, opens nothing here.
    text('token_use') === 'access' &&
    text('client_id') === signIn.client &&
    Number.isFinite(until) &&
    until * 1000 > now.getTime()
  );
}
