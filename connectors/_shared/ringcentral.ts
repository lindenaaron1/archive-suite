/** Signing in to RingCentral with a JWT credential, for every connector that reads something of a RingCentral account. */
import { Problem, type Ctx, type Field, type Person, type Step } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { jwtBearer, jwtClaims } from '../../core/oauth.js';

export const RINGCENTRAL = 'https://platform.ringcentral.com';

export const ringCentralFields: Field[] = [
  { id: 'clientId', label: 'Client ID', kind: 'text', help: 'From the page of your app, step 2.', example: 'mAdEuPcLiEnTiD123' },
  { id: 'clientSecret', label: 'Client secret', kind: 'secret', help: 'Right below the client ID.' },
  { id: 'jwt', label: 'JWT credential', kind: 'secret-file', help: 'The long text from step 3.', check: (v) => (v.trim().split('.').length === 3 ? undefined : 'This is not a whole JWT credential. It has three parts with dots between them.') },
];

/** `permissions`: as RingCentral names them in the form of a new app. */
export function ringCentralSteps(permissions: string): Step[] {
  return [
    { text: 'Sign in to the RingCentral developer console with an administrator\'s account.', link: { label: 'Developer console', url: 'https://developers.ringcentral.com/console' } },
    { text: `Open Apps, press Create App, choose REST API App and press Next. Under Authentication choose JWT auth flow. Under Security add the app permissions ${permissions}, and choose that only your own RingCentral account can use the app. Press Create. Copy the Client ID and the Client Secret into the boxes below. If you made an app for another RingCentral connection, you can add these permissions there and use the same values.` },
    { text: 'Point at your name at the top right and choose Credentials, then Create JWT. Choose "Only specific apps of my choice", paste the client ID, press Add app, then Create. Copy the JWT into the box below. If you give it an end date, write the date down: the copy stops on that day until you make a new one.', link: { label: 'How to make it', url: 'https://developers.ringcentral.com/guide/getting-started/create-credential' } },
  ];
}

/** `denied`: what to say when RingCentral refuses for a missing right. */
export function ringCentral(ctx: Ctx, denied: string): Http {
  return ctx.http.with({
    base: RINGCENTRAL,
    auth: jwtBearer(ctx, { tokenUrl: `${RINGCENTRAL}/restapi/oauth/token`, assertion: ctx.field('jwt'), basic: [ctx.field('clientId'), ctx.field('clientSecret')] }),
    explain: ({ status, headers, json }) => {
      const more = { status, code: String(json?.errorCode ?? '') };
      // Asking again too early starts the pause from the beginning.
      if (status === 429 && !headers.get('retry-after')) return new Problem('limit', 'RingCentral asks for a pause.', { ...more, retryAt: new Date(ctx.now().getTime() + 61_000) });
      if (status === 403) return new Problem('permission', denied, more);
      return undefined;
    },
  });
}

export const ringCentralOwn = (address: string): boolean => {
  const u = URL.canParse(address) ? new URL(address) : undefined;
  return u?.protocol === 'https:' && /(^|\.)ringcentral\.com$/.test(u.hostname);
};

/** Only RingCentral itself ever gets the token. */
export function ownAddress(address: string): string {
  if (!ringCentralOwn(address)) throw new Problem('format', 'RingCentral gave a file address that isn\'t its own.');
  return address;
}

/** For the end of a test's message. Empty when the credential has no end. */
export function credentialEnd(ctx: Ctx): string {
  const end = Number(jwtClaims(ctx.field('jwt')).exp);
  return Number.isFinite(end) ? ` The JWT credential ends on ${new Date(end * 1000).toISOString().slice(0, 10)}. Make a new one before that day.` : '';
}

export interface Party {
  phoneNumber?: string;
  extensionNumber?: string;
  name?: string;
}
export const partyOf = (p: Party): Person => ({ ...(p.name ? { name: p.name } : {}), ...(p.phoneNumber || p.extensionNumber ? { address: p.phoneNumber ?? `extension ${p.extensionNumber}` } : {}) });
