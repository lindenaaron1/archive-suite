/** What the connections to Google Workspace share: one service account that may read for chosen people. */
import { Problem, type Ctx, type Field, type Person, type Step } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { googleKey, googleServiceAccount } from '../../core/oauth.js';

export const keyField: Field = {
  id: 'key',
  label: 'Key file of the service account',
  kind: 'secret-file',
  help: 'The JSON file that your browser saved when you made the key. Choose the file, or paste all of it.',
  check: (v) => {
    try {
      googleKey(v);
      return undefined;
    } catch (err) {
      return (err as Error).message;
    }
  },
};

export const wrongAddress = (v: string): string | undefined => {
  const wrong = v.split(/[\n,;]+/).map((m) => m.trim()).find((m) => m && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m));
  return wrong ? `"${wrong.slice(0, 80)}" is not an address.` : undefined;
};

/** Steps 1 to 6. `apis`: what has to be switched on in the project. */
export const googleSteps = (apis: ReadonlyArray<{ readonly name: string; readonly id: string }>, scopes: readonly string[]): Step[] => [
  { text: 'Open the Google Cloud console as a super administrator of your Google Workspace and make a new project. Any name will do. If you made one for another connection of this program, take that one, and go on with step 2.', link: { label: 'New project', url: 'https://console.cloud.google.com/projectcreate' } },
  ...apis.map((a) => ({ text: `Switch on the ${a.name} for this project: press Enable.`, link: { label: a.name, url: `https://console.cloud.google.com/apis/library/${a.id}` } })),
  { text: 'Open Service accounts and press Create service account. Give it a name and press Done. It needs no role.', link: { label: 'Service accounts', url: 'https://console.cloud.google.com/iam-admin/serviceaccounts' } },
  { text: 'Open the new service account, choose Keys, Add key, Create new key, JSON. Your browser saves a file. Give this file to nobody. If Google says that keys are switched off, an administrator has to allow them for this project under Organization policies.' },
  { text: 'On the Details tab of the service account, copy the Unique ID. It is a long number.' },
  { text: `Open the Admin console: Security, Access and data control, API controls, Manage domain wide delegation. Press Add new, or edit the entry that is there. Paste the number as Client ID, put this into the box for scopes, and press Authorize: ${scopes.join(',')} - all of it only reads. In some firms a second super administrator has to approve this.`, link: { label: 'Domain-wide delegation', url: 'https://admin.google.com/ac/owl/domainwidedelegation' } },
];

/** Reads for one person. `api` is the name of the interface, for a plain sentence when it is switched off. */
export function google(ctx: Ctx, o: { readonly base: string; readonly person: string; readonly scopes: readonly string[]; readonly api: string }): Http {
  return ctx.http.with({
    base: o.base,
    auth: googleServiceAccount(ctx, { key: googleKey(ctx.field('key')), scopes: o.scopes, subject: o.person }),
    explain: ({ status, json }) => googleProblem(status, json, o.api),
  });
}

export function googleProblem(status: number, json: any, api: string): Problem | undefined {
  if (status < 400) return undefined;
  const e = json?.error;
  const reason = String(e?.details?.find?.((d: { reason?: string }) => d?.reason)?.reason ?? e?.errors?.[0]?.reason ?? e?.status ?? '').slice(0, 80);
  const more = { status, code: reason };
  if (status === 403 && /rateLimitExceeded|RATE_LIMIT|RESOURCE_EXHAUSTED/i.test(reason)) return new Problem('limit', 'Google asks for a pause.', more);
  if (status === 403 && /quotaExceeded|dailyLimitExceeded/i.test(reason)) return new Problem('limit', 'The daily amount of requests at Google is used up. It starts again at midnight, Pacific time.', { ...more, retryAt: undefined });
  if (status === 403 && /accessNotConfigured|SERVICE_DISABLED/i.test(reason)) return new Problem('permission', `The ${api} is not switched on in the Google Cloud project. Do step 2 again.`, more);
  if (status >= 400) {
    const kind = status === 404 || status === 410 ? 'gone' : status === 403 ? 'permission' : undefined;
    if (kind && reason) return new Problem(kind, kind === 'gone' ? 'Google doesn\'t have this any more, or this person can\'t see it.' : 'Google doesn\'t allow this person to read it.', more);
  }
  return undefined;
}

/** Says which person it was (nothing, if the name is said elsewhere), and what to do about the usual refusals of the token. */
export function forPerson(person: string, err: unknown): unknown {
  if (!(err instanceof Problem)) return err;
  const code = err.more.code;
  let text = err.message;
  if (code === 'unauthorized_client' || code === 'access_denied') text = 'Google doesn\'t let this key read for this person. Check the number of the service account and the scopes in the Admin console. It can take a day until Google knows a new entry.';
  if (code === 'invalid_grant') text = 'Google doesn\'t know this person, or the key was deleted. Check the address, then make a new key.';
  return new Problem(err.kind, person ? `${person}: ${text}` : text, err.more);
}

/** The number of a person ("users/123" or "people/123") with name and address, from the directory of the organization. */
export class Directory {
  private readonly known = new Map<string, Person>();
  constructor(private readonly http: Http) {}

  async learn(ids: Iterable<string | undefined>): Promise<void> {
    const open = [...new Set([...ids].filter((i): i is string => Boolean(i)).map((i) => i.split('/').pop()!))].filter((i) => /^\d+$/.test(i) && !this.known.has(i));
    for (let i = 0; i < open.length; i += 200) {
      const part = open.slice(i, i + 200);
      const r = await this.http.json<{ responses?: Array<{ requestedResourceName?: string; person?: { names?: Array<{ displayName?: string }>; emailAddresses?: Array<{ value?: string }> } }> }>('https://people.googleapis.com/v1/people:batchGet', { query: { resourceNames: part.map((p) => `people/${p}`), personFields: 'names,emailAddresses' } });
      for (const p of part) this.known.set(p, {});
      for (const x of r.responses ?? []) {
        const name = x.person?.names?.[0]?.displayName;
        const address = x.person?.emailAddresses?.[0]?.value?.toLowerCase();
        this.known.set(String(x.requestedResourceName).split('/').pop()!, { ...(name ? { name } : {}), ...(address ? { address } : {}) });
      }
    }
  }
  person(u?: { readonly name?: string; readonly displayName?: string; readonly type?: string }): Person | undefined {
    if (!u) return undefined;
    const k = this.known.get((u.name ?? '').split('/').pop()!) ?? {};
    const name = k.name ?? u.displayName ?? (u.type === 'BOT' ? 'App' : undefined);
    const address = k.address ?? u.name;
    return name || address ? { ...(name ? { name } : {}), ...(address ? { address } : {}) } : undefined;
  }
}
