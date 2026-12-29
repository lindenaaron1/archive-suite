/** What the Microsoft 365 connectors share: the app of the organization, Microsoft Graph, people, and the setup steps. */
import { Problem, type Ctx, type Field, type Person, type Step } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { clientCredentials } from '../../core/oauth.js';
import { htmlToText } from '../../core/text.js';

export const GRAPH = 'https://graph.microsoft.com/v1.0';

export const appFields: readonly Field[] = [
  { id: 'tenant', label: 'Directory (tenant) ID', kind: 'text', help: 'From the overview page of the app, step 1.', example: '11111111-2222-3333-4444-555555555555', check: (v) => (/^[\w.-]+$/.test(v.trim()) ? undefined : 'This is the long number with hyphens from the overview page of the app.') },
  { id: 'clientId', label: 'Application (client) ID', kind: 'text', help: 'From the same page.', example: '66666666-7777-8888-9999-000000000000' },
  { id: 'clientSecret', label: 'Client secret', kind: 'secret', help: 'The column "Value" from step 3, not the "Secret ID".' },
];

export const peopleField = (what: string): Field => ({
  id: 'people',
  label: 'People',
  kind: 'list',
  optional: true,
  help: `${what} One sign-in address a line. Leave it empty for everybody in the organization, also shared mailboxes and people whose sign-in is blocked; people who join later are then added by themselves.`,
  example: 'pat@example.com',
  check: (v) => {
    const wrong = v.split(/[\n,;]+/).map((m) => m.trim()).find((m) => m && !/^[^\s@]+@[^\s@]+$/.test(m));
    return wrong ? `"${wrong.slice(0, 80)}" is not an address.` : undefined;
  },
});

/** Steps 1 to 4 are the same for all of them; `permissions` are the application permissions of Microsoft Graph. */
export const appSteps = (permissions: readonly string[]): Step[] => [
  { text: 'Open the Microsoft Entra admin center as an administrator: Entra ID, App registrations, New registration. Give it a name such as Archive, choose "Single tenant only" under Supported account types, and press Register. Copy the Directory (tenant) ID and the Application (client) ID into the boxes below.', link: { label: 'App registrations', url: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade' } },
  { text: `Open API permissions, Add a permission, Microsoft Graph, Application permissions. Tick ${permissions.join(', ')} and press Add permissions. All of them only read.` },
  { text: 'Open Certificates & secrets, New client secret. Copy the text in the column "Value" at once; it is shown only one time. Write down the day on which it ends: the copy stops then until you make a new one.' },
  { text: 'Go back to API permissions and press "Grant admin consent". This needs a Privileged Role Administrator or a Global Administrator; an Application Administrator can\'t do it for these permissions. Each line has to show a green tick.', link: { label: 'About admin consent', url: 'https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/grant-admin-consent' } },
];

export interface GraphOptions {
  /** Values for the header Prefer. */
  readonly prefer?: readonly string[];
  /** Asked before the usual explanations. */
  readonly explain?: (code: string, status: number) => Problem | undefined;
}

export function graph(ctx: Ctx, o: GraphOptions = {}): Http {
  const tenant = encodeURIComponent(ctx.field('tenant'));
  return ctx.http.with({
    base: GRAPH,
    auth: clientCredentials(ctx, { tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, id: ctx.field('clientId'), secret: ctx.field('clientSecret'), scope: 'https://graph.microsoft.com/.default' }),
    headers: o.prefer?.length ? { prefer: o.prefer.join(', ') } : undefined,
    explain: ({ status, json }) => {
      if (status < 400) return undefined;
      const code = String(json?.error?.innerError?.code ?? json?.error?.code ?? '').slice(0, 80);
      const more = { status, code };
      const own = o.explain?.(code, status);
      if (own) return own;
      if (status === 402) return new Problem('permission', 'Microsoft asks for a payment or a licence before it gives this. Look at the billing of the app in the Azure portal, and at the licences of the people.', more);
      if (status === 403) return new Problem('permission', 'Microsoft doesn\'t allow this. Check the permissions of step 2, and that step 4, "Grant admin consent", is done. It can take some minutes until it works.', more);
      return undefined;
    },
  });
}

/** Only Microsoft Graph itself ever gets the token. */
export function graphLink(url: string | null | undefined): string {
  const u = URL.canParse(url ?? '') ? new URL(url!) : undefined;
  if (u?.protocol !== 'https:' || u.hostname !== 'graph.microsoft.com') throw new Problem('format', 'Microsoft gave an address that isn\'t its own.');
  return url!;
}

export interface GraphPage<T> {
  readonly value?: readonly T[];
  readonly '@odata.nextLink'?: string;
  readonly '@odata.deltaLink'?: string;
}

/** All pages of a list, one after the other. */
export async function* graphPages<T>(http: Http, path: string, query?: Record<string, string | number>): AsyncGenerator<readonly T[]> {
  let page = await http.json<GraphPage<T>>(path, { query });
  for (;;) {
    yield page.value ?? [];
    const next = page['@odata.nextLink'];
    if (!next) return;
    page = await http.json<GraphPage<T>>(graphLink(next));
  }
}

export interface GraphUser {
  readonly id: string;
  readonly displayName?: string;
  readonly mail?: string | null;
  readonly userPrincipalName: string;
}
export const addressOf = (u: GraphUser): string => (u.mail || u.userPrincipalName).toLowerCase();

const SELECT = 'id,displayName,mail,userPrincipalName';

/**
 * The people of the field "people", or everybody who isn't a guest: also shared mailboxes and people whose sign-in is
 * blocked, because what they wrote is still there. `goOn`: an address Microsoft doesn't know is told, and the others are
 * copied. Without it, it is an error, as Test wants it.
 */
export async function people(ctx: Ctx, http: Http, goOn = false): Promise<GraphUser[]> {
  const wanted = [...new Set(ctx.list('people').map((p) => p.toLowerCase()))];
  const all: GraphUser[] = [];
  if (!wanted.length) {
    for await (const page of graphPages<GraphUser>(http, '/users', { $select: SELECT, $filter: 'userType eq \'Member\'', $top: 999 })) all.push(...page);
    return all;
  }
  let unknown: Problem | undefined;
  for (const p of wanted) {
    try {
      all.push(await http.json<GraphUser>(`/users/${encodeURIComponent(p)}`, { query: { $select: SELECT } }));
    } catch (err) {
      if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
      unknown = new Problem('setup', `Microsoft doesn't know ${p}. Use the address the person signs in with.`, err.more);
      if (!goOn) throw unknown;
      ctx.problemWith(p, new Problem('setup', 'Microsoft doesn\'t know this address any more. Correct it in the box People, or take it out.', err.more));
    }
  }
  if (!all.length && unknown) throw unknown;
  return all;
}

/** Members who were deleted in the last 30 days, as long as Microsoft keeps them. */
export async function deletedPeople(ctx: Ctx, http: Http): Promise<GraphUser[]> {
  const wanted = new Set(ctx.list('people').map((p) => p.toLowerCase()));
  const all: GraphUser[] = [];
  for await (const page of graphPages<GraphUser>(http, '/directory/deletedItems/microsoft.graph.user', { $select: SELECT })) {
    // Microsoft puts the person's number in front of the sign-in address when the person is deleted.
    all.push(...page.map((u) => ({ ...u, userPrincipalName: u.userPrincipalName.replace(/^[0-9a-f]{32}(?=.)/i, '') })));
  }
  return all.filter((u) => (wanted.size ? wanted.has(addressOf(u)) || wanted.has(u.userPrincipalName.toLowerCase()) : !/#EXT#/i.test(u.userPrincipalName)));
}

/** Who somebody is, as Microsoft writes it in messages and calls. */
export interface IdentitySet {
  readonly user?: { readonly id?: string; readonly displayName?: string | null; readonly userPrincipalName?: string } | null;
  readonly application?: { readonly id?: string; readonly displayName?: string | null } | null;
  readonly device?: { readonly id?: string; readonly displayName?: string | null } | null;
  readonly phone?: { readonly id?: string; readonly displayName?: string | null } | null;
  readonly guest?: { readonly id?: string; readonly displayName?: string | null } | null;
}
export function personOf(set: IdentitySet | null | undefined, known?: ReadonlyMap<string, GraphUser>): Person | undefined {
  const p = set?.user ?? set?.phone ?? set?.guest ?? set?.application ?? set?.device;
  if (!p) return undefined;
  const user = p.id ? known?.get(p.id) : undefined;
  const name = user?.displayName ?? p.displayName ?? undefined;
  const address = user ? addressOf(user) : (set?.user?.userPrincipalName ?? p.id);
  return { ...(name ? { name } : {}), ...(address ? { address } : {}) };
}

export const wordsOf = (body: { contentType?: string; content?: string | null } | null | undefined): string => (body?.content ? (body.contentType === 'html' ? htmlToText(body.content) : body.content) : '');
