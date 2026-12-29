/** The export ZIP of a Slack workspace: lists of people and channels, and a folder for each channel with a file for each day. */
import { Problem, type Person } from '../../core/contract.js';
import { defineReader, type InFile } from '../../core/readers/_reader.js';
import { readJson, skipDamaged } from '../_shared/export-files.js';
import { nameOf, slackItem, type SlackChannel, type SlackMessage, type SlackUser } from '../_shared/slack.js';

const LISTS = /(^|\/)(channels|groups|dms|mpims|(?:org_)?users)\.json$/;
const DAY = /(^|\/)([^/]+)\/(\d{4}-\d{2}-\d{2})\.json$/;

async function json<T>(f: InFile): Promise<T[]> {
  const v = await readJson<unknown>(f, 'the Slack export');
  if (Array.isArray(v)) return v as T[];
  throw new Problem('format', `The file ${f.name.split('/').slice(-2).join('/')} of the Slack export is damaged.`);
}

export default defineReader({
  id: 'slack',
  name: 'Slack export (ZIP or JSON)',
  endings: ['.zip', '.json'],
  together: true,
  look(file, start) {
    const s = Buffer.from(start).toString('utf8');
    if (DAY.test(file.name) && /^\s*\[/.test(s) && (/"ts"\s*:\s*"\d+\.\d+"/.test(s) || /^\s*\[\s*\]/.test(s))) return { sure: 96, what: 'A Slack export' };
    if (LISTS.test(file.name) && /^\s*\[/.test(s) && (/"id"\s*:\s*"[A-Z0-9]+"/.test(s) || /^\s*\[\s*\]/.test(s))) return { sure: 90, what: 'A list of a Slack export' };
    return { sure: 0 };
  },
  async *read(ctx, files) {
    const names = new Map<string, Person>();
    const channels = new Map<string, SlackChannel>();
    // A damaged list stops the reading: without it, all messages would stand under numbers in the place of names for good.
    for (const f of files) {
      const list = LISTS.exec(f.name)?.[2];
      if (list?.endsWith('users')) for (const u of await json<SlackUser>(f)) names.set(u.id, nameOf(u));
      else if (list) {
        for (const c of await json<SlackChannel>(f)) {
          const more: SlackChannel = list === 'dms' ? { ...c, is_im: (c.members?.length ?? 0) <= 2, is_mpim: (c.members?.length ?? 0) > 2 } : list === 'mpims' ? { ...c, is_mpim: true } : c;
          channels.set(c.id, more);
          if (c.name) channels.set(c.name, more);
        }
      }
    }
    const days = files.filter((f) => DAY.test(f.name)).sort((a, b) => (a.name < b.name ? -1 : 1));
    if (!days.length && !files.some((f) => LISTS.test(f.name))) throw new Problem('format', 'This is not a Slack export. Upload the whole ZIP file.');
    const day = async function* (f: InFile) {
      const folder = DAY.exec(f.name)![2];
      const known = channels.get(folder) ?? { id: folder, name: folder };
      const own = new Set(ctx.own.map((o) => o.toLowerCase()));
      // The other person of a direct message, seen from the owner of the archive if we know who that is.
      const other = known.is_im ? known.members?.find((m) => !own.has(names.get(m)?.address ?? '')) : undefined;
      for (const m of await json<SlackMessage>(f)) {
        const item = slackItem(m, { account: ctx.account, channel: known.is_im ? { ...known, user: other } : known, names });
        if (!item) continue;
        const links = (m.files ?? []).map((x) => x.name ?? x.title).filter(Boolean).join(', ');
        yield {
          ...item,
          ...(known.is_im ? { recipients: (known.members ?? []).filter((x) => x !== m.user).map((x) => names.get(x) ?? { address: x }) } : {}),
          extra: { ...item.extra, ...(links ? { filesNotInExport: links.slice(0, 1000) } : {}) },
        };
      }
    };
    for (const f of days) yield* skipDamaged(ctx, f, () => day(f));
  },
});
