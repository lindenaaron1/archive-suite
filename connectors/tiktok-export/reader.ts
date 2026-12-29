/**
 * TikTok's "Download your data" in the format JSON: direct messages, the person's own comments and the list of posts.
 * TikTok describes what is in it, but not the names in the file; they have changed before. So a part is found by what it
 * is called in any of the known ways.
 */
import { Problem, type Captured } from '../../core/contract.js';
import { sha256, versionOf } from '../../core/ids.js';
import { defineReader, fileFault, NOTE, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { short } from '../../core/readers/_records.js';
import { readTime } from '../../core/time.js';
import { startOf } from '../_shared/export-files.js';
import { pickJson } from '../_shared/json-pick.js';

type Row = Readonly<Record<string, unknown>>;

const MESSAGES = /^direct messages?$/i;
const COMMENTS = /^comments?$/i;
const POSTS = /^(videos?|posts?|photos?|recently deleted posts?)$/i;
const NAME = /(^|\/)user_data[^/]*\.json$/i;
const KEYS = /"(Direct Messages?|Chat History|ProfileMap|Profile And Settings|Your Activity|Video Browsing History|Watch History|Tik ?Tok (Live|Shop[^"]*)|Off TikTok Activity|Ads and data|Favorite Effects|FavoriteEffectsList|FansList|App Settings)"\s*:/gi;

const isRow = (x: unknown): x is Row => typeof x === 'object' && x !== null && !Array.isArray(x);
/** `name` is compared without spaces and in small letters: "Comment content" and "CommentContent" are the same. */
const get = (row: Row, name: RegExp): string => {
  const v = Object.entries(row).find(([k, x]) => name.test(k.replace(/[\s_]/g, '').toLowerCase()) && (typeof x === 'string' || typeof x === 'number'))?.[1];
  return v === undefined ? '' : String(v).trim();
};
/** TikTok writes times without a zone; they are UTC. */
const timeOf = (row: Row, name = /^(date|time|commenttime|createtime)$/): string | undefined => readTime(get(row, name), 'UTC');
const json = (v: unknown) => ({ name: 'record.json', type: 'application/json', data: JSON.stringify(v) });

/** The export has no numbers. One is made from what never changes; the same thing twice gets a counter. */
function numbers(): (...parts: readonly unknown[]) => string {
  const seen = new Map<string, number>();
  return (...parts) => {
    const id = sha256(JSON.stringify(parts)).slice(0, 32);
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    return n === 1 ? id : `${id} ${n}`;
  };
}

/** `strange` counts the comments whose words can't be found. */
function itemOf(ctx: ReadCtx, path: readonly string[], row: Row, own: ReadonlySet<string>, number: (...parts: readonly unknown[]) => string, strange: { count: number }): Captured | undefined {
  const at = path.at(-1) ?? '';
  if (path.some((p) => MESSAGES.test(p))) {
    const partner = at.replace(/^.*?chat history with\s*/i, '').replace(/[:\s]+$/, '') || at;
      const from = get(row, /^(from|sender)$/);
      const text = get(row, /^(content|message|text)$/);
      const time = timeOf(row);
      if (!from && !text) return undefined;
      const mine = own.has(from.toLowerCase());
      return {
        account: ctx.account,
        sourceId: number('message', partner, from, time, text),
        version: 'message',
        kind: 'message',
        sender: { name: from || 'Unknown' },
        recipients: [{ name: mine ? partner : ([...own][0] ?? ctx.account) }],
        sentAt: time,
        direction: mine ? 'out' : own.size || from.toLowerCase() === partner.toLowerCase() ? 'in' : undefined,
        conversation: { id: partner, name: partner },
        title: 'TikTok message',
        text,
        original: json(row),
      };
  }
  const comments = path.some((p) => COMMENTS.test(p));
    const time = timeOf(row);
    const link = get(row, /^(link|url|videolink|postedvideodownloadlink|originalpostlandingpagelink)$/);
    const words = comments ? get(row, /^(comment|commentcontent|content|text)$/) : [get(row, /^title$/), get(row, /^(alternatetext|alttext)$/), get(row, /^addyourstext$/)].filter(Boolean).join('\n');
    if (comments && !words && Object.keys(row).length) strange.count += 1;
    const deletedAt = comments ? undefined : timeOf(row, /^(datedeleted|deletedate|deletetime)$/);
    if (comments ? !words : !link && !words && !deletedAt) return undefined;
    const deleted = deletedAt !== undefined || path.some((x) => /deleted/i.test(x));
    return {
      account: ctx.account,
      // Links of TikTok to files change with every export, so they aren't part of the number.
      sourceId: number(comments ? 'comment' : 'post', time ?? (deletedAt && `deleted ${deletedAt}`), words),
      // The link and the number of likes change too, and are no change of the post.
      version: comments ? 'comment' : versionOf({ words, deleted }),
      ...(deletedAt ? { versionAt: deletedAt } : {}),
      kind: 'post',
      sender: { name: [...own][0] ?? ctx.account },
      sentAt: time,
      direction: 'out',
      title: comments ? 'Comment on TikTok' : deleted ? 'Deleted post on TikTok' : 'Post on TikTok',
      text: words,
      original: json(row),
      extra: { ...(deletedAt ? { deleted: deletedAt } : {}), ...(comments && link ? { address: link } : {}), ...(comments || !link ? {} : { file: 'The export has only a link to the file, and it runs out. Download the file with it and add it by hand.' }) },
    };
}

const isEntry = (path: readonly string[], first: string, inList: boolean): boolean => first === '{' && inList && path.some((p) => MESSAGES.test(p) || COMMENTS.test(p) || POSTS.test(p));

export default defineReader({
  id: 'tiktok-export',
  name: 'TikTok export (ZIP or JSON)',
  endings: ['.zip', '.json'],
  together: true,
  look(file, start) {
    if (!/\.json$/i.test(file.name)) return { sure: 0 };
    const known = new Set((Buffer.from(start).toString('utf8').match(KEYS) ?? []).map((k) => k.toLowerCase())).size;
    if (known && (known > 1 || NAME.test(file.name))) return { sure: 95, what: 'An export of TikTok' };
    return { sure: 0 };
  },
  async *read(ctx, files) {
    const mine: InFile[] = [];
    for (const f of files) if (/\.json$/i.test(f.name) && (NAME.test(f.name) || (await startOf(f, 65_536)).match(KEYS))) mine.push(f);
    if (!mine.length) {
      const text = files.some((f) => /chat history[^/]*\.txt$/i.test(f.name));
      throw new Problem('format', text ? 'This export of TikTok has the format TXT. Ask TikTok for it again and choose the format JSON.' : 'This is not an export of TikTok in the format JSON.');
    }
    for (const f of mine) {
      // Each export counts for itself: the same message in two of them is one message.
      const number = numbers();
      const own = new Set(ctx.own.map((o) => o.toLowerCase()));
      for await (const p of pickJson(await f.stream(), `"${f.name}"`, (path, first) => first === '{' && /^profilemap$/i.test(path.at(-1) ?? ''))) {
        const name = isRow(p.value) ? get(p.value, /^user ?name$/i) : '';
        if (name) own.add(name.toLowerCase());
      }
      const strange = { count: 0 };
      for await (const p of pickJson(await f.stream(), `"${f.name}"`, isEntry)) {
        const item = itemOf(ctx, p.path, p.value as Row, own, number, strange);
        if (item) yield item;
      }
      if (strange.count) fileFault(ctx, f, new Problem('format', `In "${short(f.name)}" the words of ${strange.count === 1 ? 'one comment' : `${strange.count.toLocaleString('en-US')} comments`} weren't found, so ${strange.count === 1 ? 'it was' : 'they were'} left out.`, { code: NOTE }));
    }
  },
});
