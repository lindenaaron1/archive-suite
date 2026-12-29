/** `npm run setup` and `npm run remove`, step by step. What they ask of AWS and of the person is handed in, so tests can play both. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { PageConfig } from '../../core/client/types.js';
import { stateOf } from '../../core/store/aws-notices.js';
import { pictureTextKey } from '../../core/item.js';
import { VERSION } from '../../core/version.js';
import { MOST_COUNTED, type BucketLook, type Cloud, type Lock, type Person, type Place } from './cloud.js';
import type { Answers, Flags } from './flags.js';
import { BUDGET, daysOf, MAIL_REGIONS, names, PARTS, wrongOptions, type Options } from './options.js';

export interface Desk {
  say(text: string): void;
  ask(question: string): Promise<string>;
  /** Runs one of the program's own commands. Gives its exit code. */
  run(command: 'build' | 'cdk', args: readonly string[], env: Readonly<Record<string, string>>): Promise<number>;
}
export interface Setting {
  readonly desk: Desk;
  readonly answers: Answers;
  cloud(region: string): Cloud;
  /** The built page. */
  readonly web: string;
  /** Region of the shell, such as the one chosen in CloudShell. */
  readonly region?: string;
  /** For tests: doesn't really wait. */
  readonly wait?: (ms: number) => Promise<void>;
}

/** Something the person can put right. It is shown without a trace. */
export class Stop extends Error {}

/** The line of AWS-GUIDE.md. In CloudShell nothing else works: the program lies in no folder there that lasts. */
const LINE = 'rm -rf /tmp/archive-suite; git clone --depth 1 https://github.com/lindenaaron1/archive-suite /tmp/archive-suite && bash /tmp/archive-suite/aws/setup.sh';
/** What a person pastes, on a line of its own. */
const paste = (choices: string): string => `\n\n  ${LINE} ${choices}\n`;

export const SETUP_HELP = `npm run setup                         asks for everything
npm run setup -- --name archive --region eu-central-1 --email you@example.com --yes

In AWS CloudShell paste the line of AWS-GUIDE.md and put these choices at its end, for example " --budget 50".

  --name             short name of this archive, for example "archive"
  --region           AWS region, for example us-east-1
  --email            where notices go, and your name for signing in; another address later replaces the sign-in
  --yes              doesn't ask again before it starts
  --budget           an e-mail when this AWS account costs more dollars than this in a month; 25 if you say nothing; "none" for no such e-mail
  --archive-bucket   uses the bucket of an earlier archive again
  --mail-domain      a domain of yours for journal e-mail, for example archive.example.com; "none" switches it off
  --sftp             user:connection:path of a public key file; an SFTP server of its own. A second user is added to the first;
                     "none" switches it off, or, with others beside it, takes away the users of before. AWS bills it by the
                     hour, also when nothing arrives: $0.30 an hour, about $219 a month, and $0.04 a GB
                     (US East, read on December 27, 2026: https://aws.amazon.com/aws-transfer-family/pricing/)
  --lock-years       for example 7: nobody can delete a file of the archive for 7 years from the day it was stored, not even you.
                     This can't be undone. "none" locks no new files any more; what is locked stays locked
  --new-sign-in      sends a new first password, for a lost authenticator app; changes nothing else

Run it again at any time: it goes on where it stopped, and brings a newer version of the program. What you chose is kept in your
AWS account. It stays as it is unless you name something else.`;

/** The rule a bucket needs so that the page can open files in it; the same one a new archive bucket gets. */
export const ARCHIVE_CORS = JSON.stringify([{ AllowedMethods: ['GET', 'HEAD'], AllowedOrigins: ['*'], AllowedHeaders: ['range'], ExposeHeaders: ['etag', 'content-length', 'content-range'], MaxAgeSeconds: 3600 }], null, 2);

/** Refuses whoever comes without TLS; a new archive bucket gets it too. */
export const tlsRule = (bucket: string): string => JSON.stringify({ Version: '2012-10-17', Statement: [{ Sid: 'OnlyTls', Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`], Condition: { Bool: { 'aws:SecureTransport': 'false' } } }] }, null, 2);

/** From this version on, the role that puts files into place for a deployment does so only in the account it belongs to. The templates themselves ask for less. */
const bootstrapNeeded = 21;

function whoProblem(err: unknown): Stop {
  const name = String((err as { name?: unknown }).name ?? '');
  if (/Credentials|Token|Expired|Unrecognized/i.test(name)) return new Stop('You are not signed in to AWS here. Open AWS CloudShell, where you are signed in already, or sign in with the AWS command line first.');
  return new Stop(`AWS didn't answer the question who is signed in (${name || 'no reason given'}). Check your internet and try again.`);
}

/** The person's choices: flags first, then what was answered last time, then questions. `named`: what they said just now. */
export async function choose(flags: Flags, s: Setting): Promise<{ readonly options: Options; readonly named: Partial<Options> }> {
  const { desk } = s;
  const known = s.answers.all();
  let before = flags.given.name ? known.find((o) => o.name === flags.given.name) : undefined;
  if (!flags.given.name && known.length === 1) {
    [before] = known;
    if (!flags.yes) {
      desk.say(`Found your answers from last time: name "${before.name}", region ${before.region}, e-mail ${before.email}.`);
      if (!/^(y|yes|)$/i.test((await desk.ask('Use them again? [yes] ')).trim())) before = undefined;
    }
  }
  const o: Record<string, unknown> = { ...before };
  for (const k of flags.drop) delete o[k];
  Object.assign(o, flags.given);
  const named: Partial<Record<keyof Options, unknown>> = { ...flags.given };
  const ask = async (key: 'region' | 'email' | 'name', question: string, start: string | undefined) => {
    for (let tries = 0; !o[key]; tries++) {
      if (flags.yes) throw new Stop(`--${key} is missing.`);
      const answer = (await desk.ask(`${question}${start ? ` [${start}]` : ''} `)).trim().toLowerCase() || start || '';
      const sample = { name: 'archive', region: 'us-east-1', email: 'you@example.com', [key]: answer };
      const wrong = wrongOptions(sample);
      if (!wrong.length) named[key] = o[key] = answer;
      else if (tries >= 4) throw new Stop(wrong[0]);
      else desk.say(wrong[0]);
    }
  };
  await ask('region', 'Which AWS region?', s.region);
  await ask('email', 'Your e-mail address?', undefined);
  await ask('name', 'A short name for this archive?', 'archive');
  const wrong = wrongOptions(o as unknown as Options);
  if (wrong.length) throw new Stop(wrong.join('\n'));
  if (before && before.region !== o.region) throw new Stop(`The archive "${before.name}" lives in ${before.region}. Give a second archive another name.`);
  return { options: o as unknown as Options, named: named as Partial<Options> };
}

/** An archive that is in the account already: the outputs of its stacks, and the choices of its last setup. */
interface There {
  readonly stacks: ReadonlyMap<string, Readonly<Record<string, string>>>;
  readonly choices?: Options;
}

async function lookThere(cloud: Cloud, n: ReturnType<typeof names>): Promise<There> {
  const stacks = new Map<string, Readonly<Record<string, string>>>();
  for (const p of PARTS) {
    const o = await cloud.outputs(n.stack(p));
    if (o) stacks.set(p, o);
  }
  if (!stacks.has('Storage')) return { stacks };
  const text = await cloud.parameter(n.choices);
  try {
    const choices = JSON.parse(text ?? '') as Options;
    if (!wrongOptions(choices).length) return { stacks, choices };
  } catch {
    // Not there, or not to be read: then the outputs of the stacks have to do.
  }
  return { stacks };
}

/**
 * The choices for an archive that is there already. The account knows them better than the notes in a home folder, which
 * CloudShell deletes after 120 days, and which another computer never had. So nothing that is there goes away because
 * nobody mentioned it: it stays, or the setup stops and names the flag.
 */
function settle(there: There, flags: Flags, options: Options, named: Partial<Options>): Options {
  const storage = there.stacks.get('Storage');
  if (!storage) return options;
  const intake = there.stacks.get('Intake');
  let kept: Options;
  if (there.choices) kept = { ...there.choices, name: options.name, region: options.region };
  else {
    // The note of the choices is gone. What the stacks tell by themselves is filled in, the rest has to be said once.
    kept = {
      ...options,
      ...(storage.ArchiveBucketFrom === 'an earlier setup' ? { archiveBucket: storage.ArchiveBucket } : {}),
      ...(intake?.MailRecords ? { mailDomain: intake.MailRecords.split(/\s/)[0] } : {}),
    };
    if (intake?.SftpAddress && !options.sftp?.length && !flags.drop.includes('sftp')) {
      throw new Stop('This archive has an SFTP server, and what you chose for it can\'t be read any more. Name its users again: --sftp user:connection:path of the public key file. To take the server away: --sftp none');
    }
  }
  if (named.archiveBucket && named.archiveBucket !== storage.ArchiveBucket) throw new Stop(`The bucket of an archive can only be chosen the first time. This one keeps its messages in ${storage.ArchiveBucket}. Give a second archive another name.`);
  const { sftp: before, mailDomain: domain, ...rest } = kept;
  const { sftp: added, archiveBucket: _same, ...given } = named;
  const users = [...(flags.drop.includes('sftp') ? [] : (before ?? [])).filter((u) => !added?.some((a) => a.name === u.name)), ...(added ?? [])];
  const mailDomain = named.mailDomain ?? (flags.drop.includes('mailDomain') ? undefined : domain);
  return { ...rest, ...given, ...(mailDomain ? { mailDomain } : {}), ...(users.length ? { sftp: users } : {}) } as Options;
}

/** What an archive that is there loses or changes by the new choices, one sentence each. `people`: who can sign in now. */
function changesTo(there: There, people: readonly Person[], o: Options): string[] {
  const was = there.choices;
  const out: string[] = [];
  // Who can sign in now stands in the account itself. The noted choices may be those of a setup that broke off.
  const mine = o.email.toLowerCase();
  const others = people.flatMap((p) => (p.email === mine ? [] : [p.email]));
  const before = others.find((e) => e === was?.email.toLowerCase()) ?? (people.some((p) => p.email === mine) ? undefined : others[0]);
  if (before) out.push(`The sign-in is replaced: ${before} can't sign in any more, and a first password goes to ${o.email}. Notices go there too.`);
  const strangers = others.filter((e) => e !== before);
  if (strangers.length) out.push(`Only you can sign in to your archive, so ${strangers.join(' and ')} can't any more.`);
  if (!was) return out;
  if (was.mailDomain && was.mailDomain !== o.mailDomain) out.push(`No more journal e-mail at ${was.mailDomain}: what is sent there from now on isn't kept.`);
  const gone = (was.sftp ?? []).filter((u) => !o.sftp?.some((x) => x.name === u.name)).map((u) => u.name);
  if (gone.length) out.push(o.sftp?.length ? `These SFTP users can't sign in any more: ${gone.join(', ')}.` : 'The SFTP server goes away, with its address.');
  return out;
}

/** Stops if an archive bucket of an earlier setup isn't fit to be used again. The stacks would take any name. */
function checkBucket(name: string, b: BucketLook | undefined, account: string, region: string): void {
  if (!b) throw new Stop(`There is no bucket "${name}" in the AWS account ${account}, or you have no right to it. --archive-bucket takes the archive bucket of an earlier setup in this account.`);
  if (b.region && b.region !== region) throw new Stop(`The bucket "${name}" lies in ${b.region}, and this archive is set up in ${region}. Set it up where the bucket is: --region ${b.region}`);
  const at = 'in the S3 console open the bucket, then';
  if (!b.versioned) throw new Stop(`The bucket "${name}" doesn't keep the older versions of a file. Switch that on first: ${at} Properties, Bucket Versioning, Edit, Enable.`);
  if (!b.closed) throw new Stop(`The bucket "${name}" isn't shut to the public for certain. Do that first: ${at} Permissions, Block public access (bucket settings), Edit, tick "Block all public access", Save.`);
  if (b.deleting.length) throw new Stop(`The bucket "${name}" has a rule that deletes files after a time: ${b.deleting.join(', ')}. An archive must not lose anything by itself. Take the rule out first: ${at} Management, Lifecycle rules.`);
  if (b.ownKey) throw new Stop(`The bucket "${name}" encrypts with a key of your own in AWS KMS. The program has no right to that key and couldn't store or open anything. Change it first: ${at} Properties, Default encryption, Edit, "Server-side encryption with Amazon S3 managed keys (SSE-S3)". Files that are stored with your key already stay locked for the program.`);
  if (!b.tlsOnly) throw new Stop(`The bucket "${name}" also answers requests without encryption on the way (TLS). Shut that out first: ${at} Permissions, Bucket policy, Edit, and paste this. If there is a policy already, add the statement to it:\n\n${tlsRule(name)}`);
  if (!b.cors) throw new Stop(`The bucket "${name}" has no rule that lets the page open its files. Add it first: ${at} Permissions, Cross-origin resource sharing (CORS), Edit, and paste this:\n\n${ARCHIVE_CORS}`);
}

/** The rules of others in this archive's own set of mail rules. The set can't go away while there are any. */
async function mailOfOthers(cloud: Cloud, n: ReturnType<typeof names>): Promise<string[]> {
  return ((await cloud.mailRules(n.mailRules)) ?? []).filter((r) => r !== n.mailRule);
}
function othersIn(n: ReturnType<typeof names>, rules: readonly string[], what: string): Stop {
  const archives = rules.flatMap((r) => /^archive-suite-(.+)-journal$/.exec(r)?.[1] ?? []);
  const rest = rules.filter((r) => !/^archive-suite-(.+)-journal$/.test(r));
  return new Stop(`Mail of others goes through the mail rules of this archive (the set "${n.mailRules}" in Amazon SES): ${rules.join(', ')}. ${what} would stop that mail. An AWS account has only one active set of rules in a region.
${archives.length ? `\nFirst take the other archive out. Paste this line:${paste(`--name ${archives[0]} --mail-domain none`)}\nThen do this again, and afterwards switch its journal e-mail on once more, with --mail-domain and its domain. Mail that is sent to it in between isn't kept.\n` : ''}${rest.length ? `\nIn the SES console, under Email receiving, put ${rest.length === 1 ? 'the rule' : 'the rules'} ${rest.join(', ')} into a set of your own and make that one active.\n` : ''}`);
}

/** Which set of mail rules is used, and what has to be done before the stacks change. An account has one active set. */
async function settleMail(cloud: Cloud, n: ReturnType<typeof names>, there: There, options: Options): Promise<{ readonly options: Options; before(): Promise<void> }> {
  const mine = there.stacks.get('Intake')?.MailRuleSet === n.mailRules;
  const { mailRuleSet: _old, mailDomainThere: _was, ...plain } = options;
  if (!options.mailDomain && !mine) return { options: plain, before: async () => undefined };
  // Whether the region can receive e-mail was settled with the choices. What goes wrong here is shown as it is.
  const active = await cloud.activeMailRules();
  const joins = options.mailDomain && active && active !== n.mailRules ? active : undefined;
  const others = await mailOfOthers(cloud, n);
  /** The own set of before is taken away, by the stack or here. AWS deletes no set that is active. */
  const goes = mine ? !options.mailDomain || joins !== undefined : (await cloud.mailRules(n.mailRules)) !== undefined;
  if (goes && others.length) throw othersIn(n, others, mine ? 'Switching journal e-mail off' : 'Making the set new');
  /** SES knew the domain before this archive did. Then it is used as it is, and never made or taken away. */
  const knewBefore = async (domain: string): Promise<boolean> => {
    // The records of the running archive say it best: only for a domain that it made itself, three of them prove that the domain is the owner's.
    const records = there.stacks.get('Intake')?.MailRecords ?? '';
    if (records.split(/\s/)[0] === domain) return !/\sCNAME\s/.test(records);
    // Next what the last setup found out: by now SES knows the domain in any case, for the archive made it.
    if (there.choices?.mailDomain === domain) return there.choices.mailDomainThere === true;
    return await cloud.mailDomain(domain);
  };
  return {
    options: {
      ...plain,
      ...(joins ? { mailRuleSet: joins } : {}),
      ...(options.mailDomain && (await knewBefore(options.mailDomain)) ? { mailDomainThere: true } : {}),
    },
    before: async () => {
      if (!goes) return;
      if (active === n.mailRules) await cloud.setActiveMailRules(undefined);
      // One that an earlier try left behind; the stack couldn't make it a second time.
      if (!mine) await cloud.dropMailRules(n.mailRules);
    },
  };
}

/** A lock in words. A year that somebody chose in the S3 console has 365 days. */
function lockWords(l: Lock, exact = false): string {
  const years = Math.round(l.days / 365.25);
  const inYears = years > 0 && (l.days === daysOf(years) || l.days === years * 365);
  const days = `${l.days.toLocaleString('en-US')} ${l.days === 1 ? 'day' : 'days'}`;
  const time = !inYears ? days : `${years} ${years === 1 ? 'year' : 'years'}${exact ? ` (${days})` : ''}`;
  return l.strict ? time : `${time}, but so that an administrator can get around it (governance mode)`;
}
const files = (n: number): string => `${n >= MOST_COUNTED ? `${MOST_COUNTED.toLocaleString('en-US')} or more` : n.toLocaleString('en-US')} ${n === 1 ? 'file' : 'files'}`;

/** What is known of the files from before the lock. Kept in the account, because locking many can break off. */
interface OldFiles {
  readonly days: number;
  /** no: the owner didn't want it, or wasn't asked. begun: broke off, and goes on at `from`. */
  readonly state: 'no' | 'begun' | 'done';
  readonly from?: Place;
}
const OLD_WORDS = 'lock the old files';

/**
 * The lock for the files of the archive. Nothing can take it back, so it is never set without the owner's own words. What the
 * bucket does now is asked there: somebody may have changed it in the S3 console, and that stays unless a flag says otherwise.
 */
async function settleLock(cloud: Cloud, flags: Flags, named: Partial<Options>, bucket: string | undefined, o: Options, wait: (ms: number) => Promise<void>) {
  const note = names(o).lockOld;
  const now = bucket ? await cloud.lock(bucket) : undefined;
  const off = flags.drop.includes('lockYears');
  // Chosen, but not on the bucket: an earlier setup broke off before.
  const years = off ? undefined : (named.lockYears ?? (now ? undefined : o.lockYears));
  const wants: Lock | undefined = years ? { strict: true, days: daysOf(years) } : undefined;
  const isNew = wants !== undefined && !(now?.strict && now.days === wants.days);
  if (isNew && flags.yes) throw new Stop("A lock can't be undone, so the setup asks before it sets one. Start it without --yes, or with --lock-years none.");
  const known = bucket ? (JSON.parse((await cloud.parameter(note)) ?? 'null') as OldFiles | null) : null;
  /** Only for the lock that is there: when another one is set, or one after a time without, everything is gone through once more. */
  const before = wants && !isNew && known?.days === wants.days ? known : undefined;
  const inThere = async (b: string) => (await cloud.count(b, '')) || Math.min(await cloud.versions(b, ''), MOST_COUNTED);
  const old = wants && bucket && !flags.yes && before?.state !== 'done' ? await inThere(bucket) : 0;
  const { lockYears: chosen, ...rest } = o;
  const kept = off ? undefined : (years ?? chosen ?? (now?.strict ? Math.round(now.days / 365.25) || undefined : undefined));
  const is = off ? undefined : (wants ?? now);
  const same = isNew && now && lockWords(wants) === lockWords(now);
  const weaker = !off && !wants && now && chosen && !(now.strict && now.days >= chosen * 365);
  const changes = [
    ...(off && now ? ["New files aren't locked any more. What is locked stays locked until its time ends."] : []),
    ...(isNew && now ? [`New files are locked for ${lockWords(wants, same)} from now on. Before: ${lockWords(now, same)}. What is locked already keeps its time.`] : []),
    ...(weaker ? [`Nothing about the lock. But you chose ${lockWords({ strict: true, days: daysOf(chosen) })}, and the bucket now locks new files for ${lockWords(now)}. Somebody changed that there. To set it back: --lock-years ${chosen}`] : []),
  ];
  let too = false;
  const saveNote = (n: OldFiles) => cloud.saveParameter(note, JSON.stringify(n));
  return {
    options: { ...rest, ...(kept && kept <= 30 ? { lockYears: kept } : {}) } as Options,
    is,
    changes,
    /** Asks, before anything is made. */
    async ask(desk: Desk): Promise<void> {
      if (isNew || old) {
        const time = lockWords(wants!);
        desk.say(`
THE LOCK CAN'T BE UNDONE. ${isNew ? `From now on every file that comes into the archive is locked for ${time} from the day it is stored.` : `Each new file is locked for ${time} already, and this is about the files from before.`}
Until its time is over nobody can delete a locked file or make the time shorter: not you, not the root user, not AWS. That
holds for something wrong or private that got in, too, and "delete-item" can't delete it. AWS charges for its storage all that
time. Only closing the whole AWS account would end it earlier. If you aren't sure yet, use the archive without the lock first:
you can lock it at any later time, with everything that is in it by then.`);
      }
      if (isNew && (await desk.ask(`Type lock for ${lockWords(wants)}: `)).trim().toLowerCase() !== `lock for ${lockWords(wants)}`) throw new Stop('Nothing was made. To set the archive up without a lock: --lock-years none');
      if (old) {
        too = (await desk.ask(`\nThe archive holds ${files(old)} already${before?.state === 'begun' ? ', and locking them broke off the last time' : ''}. To lock them too, each until ${lockWords(wants!)} after the day it was stored,\ntype ${OLD_WORDS}. To leave them as they are, press Enter: `)).trim().toLowerCase() === OLD_WORDS;
        if (!too) desk.say('The old files stay as they are.');
      }
    },
    /** Locks what comes in from now on. Only when the new program is in its place: the one before couldn't store a large file in a bucket with a lock. */
    async lockNew(archive: string): Promise<void> {
      if (off && now) return await cloud.setLock(archive, 0);
      if (!isNew) return;
      await cloud.setLock(archive, wants.days);
      for (let tries = 0; ; tries++) {
        const has = await cloud.lock(archive);
        if (has?.strict && has.days === wants.days) break;
        if (tries >= 10) throw new Stop(`AWS doesn't say that the bucket ${archive} locks its files now. Start the same command again.`);
        await wait(3000);
      }
      // Something may have come in since it was counted.
      await saveNote({ days: wants.days, state: old || (await inThere(archive)) ? 'no' : 'done' });
    },
    /** The files from before, last of all: it can take long, and all the rest works by then. Gives what is to be said. */
    async lockOld(archive: string, desk: Desk): Promise<string> {
      if (!is) return off && now ? 'New files are not locked any more. What is locked stays locked until its time ends.' : '';
      const says = `Every file that comes into the archive is locked for ${lockWords(is)} from the day it is stored.`;
      const how = `put --lock-years ${kept ?? 'and the number of years'} at the end of the line, and type the words it asks for.`;
      if (!too) {
        const left = (JSON.parse((await cloud.parameter(note)) ?? 'null') as OldFiles | null)?.state;
        return left === 'done' ? says : `${says}\n${left ? `Files from before are not${left === 'begun' ? ' all' : ''} locked by it` : 'Files from before may not be locked'}. To lock them, too: ${how}`;
      }
      desk.say('\nYour archive works by now. Last, the files that were there already are locked. That can take an hour for a million files. Press\nEnter now and then, or CloudShell ends. If it breaks off, start the same command again: it goes on where it stopped ...');
      const days = wants!.days;
      let next = 10_000;
      try {
        const r = await cloud.lockOld(archive, days, before?.from, async (n, from) => {
          if (from) await saveNote({ days, state: 'begun', from });
          if (n < next) return;
          desk.say(`  ${n.toLocaleString('en-US')} files`);
          next = n + 10_000;
        });
        await saveNote({ days, state: r.refused ? 'begun' : 'done' });
        const count = (n: number) => n.toLocaleString('en-US');
        return `${says}\nOf the files that were there already, ${count(r.locked)} are locked now, earlier versions counted too${r.over ? `; for ${count(r.over)} older ones the time is over already` : ''}.${r.refused ? `\n${count(r.refused)} COULD NOT BE LOCKED, for example ${r.example}\nTo try them again: ${how}` : ''}`;
      } catch (err) {
        return `${says}\nLOCKING THE FILES FROM BEFORE BROKE OFF (${String((err as { name?: unknown }).name ?? 'no reason given')}). To go on where it stopped: ${how}`;
      }
    },
  };
}

/** Exactly one person can sign in: the owner. The API compares every request with their number. */
async function onlyOwner(cloud: Cloud, pool: string, email: string): Promise<Person> {
  const mine = email.toLowerCase();
  let all = await cloud.people(pool);
  if (!all.some((p) => p.email === mine)) {
    await cloud.newSignIn(pool, mine);
    all = await cloud.people(pool);
  }
  for (const p of all) if (p.email !== mine) await cloud.dropPerson(pool, p.name);
  const owner = all.find((p) => p.email === mine);
  if (!owner?.id) throw new Stop(`The sign-in for ${mine} isn't there. Start the same command again.`);
  return owner;
}

/** New accounts often may run only a few functions at a time. Asked to tell the person, never to stop. */
async function fewFunctions(cloud: Cloud): Promise<string | undefined> {
  const most = await cloud.concurrency().catch(() => undefined);
  if (most === undefined || most >= 100) return undefined;
  return `Your AWS account may run only ${most} programs at a time in this region; new accounts often begin like that. The archive works, but
while a lot is being copied the page can be slow or show an error for a moment. AWS raises the number for nothing: in the AWS
console open Service Quotas, AWS Lambda, "Concurrent executions", Request increase, 1000.`;
}

const TYPES: Readonly<Record<string, string>> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };

/** Puts the page into its bucket: first the files it is made of, last the page itself, so that nobody meets half a page. */
async function putPage(cloud: Cloud, bucket: string, web: string, config: PageConfig): Promise<number> {
  const files = (readdirSync(web, { recursive: true, withFileTypes: true }) as Array<{ name: string; parentPath: string; isFile(): boolean }>).filter((f) => f.isFile()).map((f) => path.relative(web, path.join(f.parentPath, f.name)).replace(/\\/g, '/'));
  const last = (f: string) => (f === 'index.html' ? 2 : f.startsWith('assets/') ? 0 : 1);
  await cloud.upload(bucket, 'config.json', Buffer.from(JSON.stringify(config)), 'application/json', 'no-cache');
  for (const f of files.sort((a, b) => last(a) - last(b))) await cloud.upload(bucket, f, readFileSync(path.join(web, f)), TYPES[path.extname(f)] ?? 'application/octet-stream', f.startsWith('assets/') ? 'max-age=31536000, immutable' : 'no-cache');
  return files.length;
}

export async function setup(flags: Flags, s: Setting): Promise<void> {
  const { desk } = s;
  if (flags.help) return desk.say(SETUP_HELP);
  const { options: chosen, named } = await choose(flags, s);
  const cloud = s.cloud(chosen.region);
  const me = await cloud.whoAmI().catch((err: unknown) => {
    throw whoProblem(err);
  });
  // AWS lets nobody take on the roles of CDK as the root user.
  if (me.arn.endsWith(':root')) throw new Stop('You are signed in as the root user of your AWS account. Sign in as an administrator instead: IAM Identity Center or an IAM user with the right "AdministratorAccess".');
  const n = names(chosen);
  const there = await lookThere(cloud, n);
  const old = there.choices;

  if (flags.newSignIn && (named.lockYears || flags.drop.includes('lockYears'))) throw new Stop('--new-sign-in changes nothing but the sign-in. Set the lock in a setup of its own, without --new-sign-in.');
  if (flags.newSignIn) {
    const pool = there.stacks.get('Core')?.UserPoolId;
    if (!pool) throw new Stop(`There is no archive "${chosen.name}" in ${chosen.region} yet.`);
    const email = (named.email ?? old?.email ?? chosen.email).toLowerCase();
    const setItUp = paste(`--name ${chosen.name} --region ${chosen.region} --email ${email}`);
    if (old && old.email.toLowerCase() !== email) throw new Stop(`You sign in to this archive as ${old.email}. To change that, leave --new-sign-in out and paste this line:${setItUp}`);
    // A setup that changed the address and broke off has noted the new one already. Only the stack may make that person:
    // AWS takes no second one with the same address, so every later setup would stop there. Or an earlier --new-sign-in took
    // the sign-in away and broke off before it made the new one. The setup itself puts both right.
    if (!(await cloud.people(pool)).some((p) => p.email === email)) throw new Stop(`There is no sign-in for ${email} in this archive at the moment: the last setup, or a new sign-in, broke off before it was made. The setup without --new-sign-in brings it back and has a first password sent. Paste this line:${setItUp}`);
    await cloud.newSignIn(pool, email);
    await cloud.saveParameter(n.owner, (await onlyOwner(cloud, pool, email)).id);
    return desk.say(`A new first password is on its way to ${email}. Sign in with it and set up your authenticator app again. Nothing in the archive changed.`);
  }

  const settled = settle(there, flags, chosen, named);
  const wrong = wrongOptions(settled);
  if (wrong.length) throw new Stop(wrong.join('\n'));
  if (settled.archiveBucket) checkBucket(settled.archiveBucket, await cloud.bucket(settled.archiveBucket, me.account), me.account, settled.region);
  const mail = await settleMail(cloud, n, there, settled);
  // Also a lock that was chosen here for an archive that is there, in a setup that broke off before the account knew of it.
  const lockYears = mail.options.lockYears ?? chosen.lockYears;
  const lock = await settleLock(cloud, flags, named, there.stacks.get('Storage')?.ArchiveBucket ?? settled.archiveBucket, { ...mail.options, ...(lockYears ? { lockYears } : {}) }, s.wait ?? ((ms) => new Promise((ok) => setTimeout(ok, ms))));
  const options: Options = { budget: BUDGET, ...lock.options };
  const pool = there.stacks.get('Core')?.UserPoolId;
  const people = pool ? await cloud.people(pool) : [];
  const changes = [...changesTo(there, people, options), ...lock.changes];
  const few = await fewFunctions(cloud);
  // Before anything changes: afterwards nobody can tell who was asked long ago and who just now.
  const asked = await askedBefore(cloud, there, options);

  desk.say(`
${there.stacks.has('Storage') ? `The archive "${options.name}" is there already. It is brought up to date, and everything in it stays.` : `There is no archive "${options.name}" in this region yet. A new one is made.`}
This is made in the AWS account ${me.account}, region ${options.region}:

  Storage   the archive bucket ${options.archiveBucket ? `(${options.archiveBucket}, used again)` : '(private, encrypted, keeps every version)'}, a bucket for files that arrive,${lock.is ? `
            and a LOCK on every new file of the archive bucket for ${lockWords(lock.is)},` : ''}
            a bucket for the search, a table
  Core      your sign-in with an authenticator app, and notices to ${options.email}
  Capture   small programs that copy your services and keep the search
  Intake    ${['files that arrive in a folder', options.mailDomain && `journal e-mail at ${options.mailDomain}`, options.sftp?.length && `an SFTP server (about $219 a month, billed by the hour)`].filter(Boolean).join(', ')}
  Api, Web  the page, at an address of its own

No server runs all day. What it costs a month stands in README.md. CDK, the tool of AWS that makes all this, keeps a small stack of its own
in the account ("CDKToolkit").
${options.budget ? `An e-mail goes to ${options.email} when the whole AWS account costs, or is about to cost, more than ${options.budget} dollars in a month.\n` : ''}${changes.length ? `\nThis changes:\n${changes.map((c) => `  ${c}\n`).join('')}` : ''}${few ? `\n${few}\n` : ''}`);
  if (!flags.yes && (await desk.ask('Make this now? Type yes: ')).trim().toLowerCase() !== 'yes') throw new Stop('Nothing was made.');
  await lock.ask(desk);
  s.answers.save(options);

  const env = { ARCHIVE_SUITE_OPTIONS: JSON.stringify(options), AWS_REGION: options.region, AWS_DEFAULT_REGION: options.region, CDK_DISABLE_CLI_TELEMETRY: 'true' };
  const step = async (title: string, command: 'build' | 'cdk', args: readonly string[]) => {
    desk.say(`\n${title}`);
    if ((await desk.run(command, args, env)) !== 0) throw new Stop(`This step didn't work: ${title}\nThe lines above say why. Start the same command again: it goes on where it stopped.`);
  };
  await step('1 of 4  Building the program ...', 'build', []);
  if (((await cloud.bootstrap()) ?? 0) < bootstrapNeeded) await step('2 of 4  Getting the account ready for CDK ...', 'cdk', ['bootstrap', `aws://${me.account}/${options.region}`]);
  else desk.say('\n2 of 4  The account is ready for CDK already.');
  await mail.before();
  await step('3 of 4  Making everything in AWS. The first time this takes about 10 to 15 minutes. CloudShell closes after 20 minutes without a key: press Enter now and then ...', 'cdk', ['deploy', '--all', '--require-approval', 'never', '--progress', 'events']);

  const out: Record<string, string> = {};
  for (const p of PARTS) Object.assign(out, await cloud.outputs(n.stack(p)));
  await lock.lockNew(out.ArchiveBucket);

  desk.say('\n4 of 4  Putting the page in its place ...');
  if (existsSync(path.join(s.web, 'index.html'))) await putPage(cloud, out.PagesBucket, s.web, { mode: 'aws', version: VERSION, region: options.region, userPoolId: out.UserPoolId, clientId: out.ClientId });
  else throw new Stop('The page isn\'t built: dist/web/index.html is missing.');
  await cloud.saveOwner(out.TableName, options.email);
  const owner = await onlyOwner(cloud, out.UserPoolId, options.email);
  await cloud.saveParameter(n.owner, owner.id);
  const costs = await noticeOfCosts(cloud, me.account, budgetName(options), options);
  const notices = await noticesArrive(cloud, out.NoticesTopic, options.email, asked, [...people.map((p) => p.email), ...(old ? [old.email] : [])]);
  // Only where no rules were active before; another set is never switched off.
  if (out.MailRuleSet && !options.mailRuleSet) await cloud.setActiveMailRules(out.MailRuleSet);

  desk.say(`
Done. Your archive is at

  ${out.PageAddress}

${!owner.waits ? `Sign in as before, as ${options.email}.\n` : `1. AWS sent two e-mails to ${options.email}. In one, press "Confirm subscription" within two days, or no notice will reach you.
   The other holds your first password. Sign in with it, choose your own, and set up your authenticator app.
${people.some((p) => p.id === owner.id) ? '   If it came more than seven days ago, start this command again with --new-sign-in, and a new one is sent.\n' : ''}${people.some((p) => !p.waits) ? '' : '2. Add your first service under Connections.\n'}`}${notices ? `\n${notices}\n` : ''}${costs ? `\n${costs}\n` : ''}${options.mailDomain ? `\nFor journal e-mail add these records where ${options.mailDomain} is managed:\n\n${(out.MailRecords ?? '').split('\n').map((l) => `  ${l}`).join('\n')}\n\nAWS takes an e-mail of up to 40 MB, with its attachments. A larger one doesn't reach the archive, and the archive can't know of it.\n` : ''}${out.SftpAddress ? `\nSFTP address: ${out.SftpAddress}\n` : ''}${options.archiveBucket ? '\nYou used an earlier archive bucket again: press "Make the search new" in the settings, so that the page finds what is in it.\n' : ''}
The archive bucket is ${out.ArchiveBucket}. To bring a newer version later, run the setup again.`);
  const locked = await lock.lockOld(out.ArchiveBucket, desk);
  if (locked) desk.say(`\n${locked}`);
}

/** Budgets belong to the whole account, so the region is in the name. */
const budgetName = (o: Pick<Options, 'name' | 'region'>): string => `archive-suite-${o.name}-${o.region}`;

/** Makes the notice about costs, or takes it away. An archive is worth more than this notice, so trouble with it is only told. */
async function noticeOfCosts(cloud: Cloud, account: string, name: string, o: Options): Promise<string | undefined> {
  try {
    const there = await cloud.budget(account, name);
    if ((there?.dollars ?? 0) !== o.budget || (there && !there.emails.includes(o.email.toLowerCase()))) await cloud.setBudget(account, name, o.budget ?? 0, o.email);
    return undefined;
  } catch (err) {
    return `The notice about costs couldn't be made (${String((err as { name?: unknown }).name ?? 'no reason given')}). Make one by hand: in the AWS console open Billing and Cost Management, Budgets, Create budget.`;
  }
}

/** True: AWS has asked this address already whether it wants the notices, or it can't be told. False: this setup is the first to ask. */
async function askedBefore(cloud: Cloud, there: There, o: Options): Promise<boolean> {
  const core = there.stacks.get('Core');
  if (!core) return false;
  if (!core.NoticesTopic) return true;
  const all = await cloud.subscribers(core.NoticesTopic).catch(() => undefined);
  return !all || all.some((s) => s.email === o.email.toLowerCase());
}

/**
 * Sees to it that the notices reach the owner. AWS sends none before somebody confirms, and one press on the link at the end
 * of a notice stops them all. CloudFormation knows nothing of either, so a setup that is run again asks AWS itself. An archive
 * is worth more than its notices: trouble with them is only told.
 */
async function noticesArrive(cloud: Cloud, topic: string, email: string, asked: boolean, earlier: readonly string[]): Promise<string | undefined> {
  const mine = email.toLowerCase();
  try {
    let all = await cloud.subscribers(topic);
    // The address of an earlier setup gets nothing any more, also if it was put on the list again since.
    const gone = all.filter((s) => s.arn && s.email !== mine && earlier.some((e) => e.toLowerCase() === s.email));
    for (const s of gone) await cloud.unsubscribe(s.arn!);
    all = all.filter((s) => !gone.includes(s));
    const others = [...new Set(all.filter((s) => s.state === 'on' && s.email !== mine).map((s) => s.email))];
    const also = others.length ? `Notices also go to ${others.join(', ')}. If that isn't right: in the AWS console open Simple Notification Service, Subscriptions, choose the address and press Delete.` : '';
    const state = stateOf(all, mine);
    if (state === 'on' || (state === 'waits' && !asked)) return also || undefined;
    await cloud.subscribe(topic, mine);
    const again = state === 'waits' ? 'Nobody has confirmed the notices yet' : 'The notices were off';
    return `${again}, so none reached you. AWS has just sent a new e-mail to ${mine}: press "Confirm subscription" in it within two days.${also ? `\n${also}` : ''}`;
  } catch (err) {
    return `It couldn't be found out whether the notices reach you (${String((err as { name?: unknown }).name ?? 'no reason given')}). On the page open Settings and press "Send a test notice".`;
  }
}

/** What can wait in the intake bucket, by the start of its name, in the words of somebody who doesn't know these names. */
const WAITING: ReadonlyArray<readonly [prefix: string, one: string, many: string]> = [
  ['intake/', 'file in the folder of a connection that isn\'t read yet', 'files in the folders of connections that aren\'t read yet'],
  ['hooks/', 'message that a service sent by itself and that isn\'t read yet', 'messages that services sent by themselves and that aren\'t read yet'],
  ['mail/', 'journal e-mail that couldn\'t be stored yet', 'journal e-mails that couldn\'t be stored yet'],
  ['mail-unknown/', 'e-mail to an address that no connection has', 'e-mails to addresses that no connection has'],
  ['device/', 'file or message of a phone or computer that isn\'t stored yet', 'files and messages of phones and computers that aren\'t stored yet'],
  ['uploads/', 'file from the Upload page that was never kept', 'files from the Upload page that were never kept'],
];

export const REMOVE_HELP = `npm run remove                        asks which archive
npm run remove -- --name archive --region eu-central-1 --yes

In AWS CloudShell paste the line of AWS-GUIDE.md with " remove" at its end, and these choices behind it.

  --lose-waiting     with --yes: goes on also when files or messages wait that aren't in the archive yet, and deletes them

Removes the program from your AWS account. The archive bucket with everything in it stays.`;

/** Which archive is meant, and who is signed in. */
async function whichArchive(flags: Flags, s: Setting) {
  const { desk } = s;
  const known = s.answers.all();
  const before = flags.given.name ? known.find((o) => o.name === flags.given.name) : known.length === 1 ? known[0] : undefined;
  const ask = async (question: string) => {
    if (flags.yes) throw new Stop('With --yes, --name and --region are needed.');
    return (await desk.ask(question)).trim().toLowerCase();
  };
  const name = flags.given.name ?? before?.name ?? (await ask('Name of the archive? '));
  const region = flags.given.region ?? before?.region ?? (await ask('Its AWS region? '));
  const wrong = wrongOptions({ name, region, email: 'you@example.com' });
  if (wrong.length) throw new Stop(wrong.join('\n'));
  const cloud = s.cloud(region);
  const me = await cloud.whoAmI().catch((err: unknown) => {
    throw whoProblem(err);
  });
  return { name, region, before, cloud, me };
}

export async function remove(flags: Flags, s: Setting): Promise<void> {
  const { desk } = s;
  if (flags.help) return desk.say(REMOVE_HELP);
  const { name, region, before, cloud, me } = await whichArchive(flags, s);
  const n = names({ name });
  const have = (await lookThere(cloud, n)).stacks;
  // A removal that broke off may have left only the keys behind. They stay valid, and AWS charges for each, so they are no "nothing".
  const keys = await cloud.secrets(n.secrets);
  if (!have.size && !keys) {
    // Also so when AWS finished a removal by itself after the window was closed. The notes about it are of no more use then.
    if (before?.region === region) s.answers.forget(name);
    throw new Stop(`There is no archive "${name}" in the account ${me.account}, region ${region}.`);
  }
  const storage = have.get('Storage');
  const ownRules = MAIL_REGIONS.includes(region) && have.get('Intake')?.MailRuleSet === n.mailRules;
  const others = ownRules ? await mailOfOthers(cloud, n) : [];
  if (others.length) throw othersIn(n, others, 'Removing it');
  const lock = storage?.ArchiveBucket ? await cloud.lock(storage.ArchiveBucket) : undefined;
  const waiting: string[] = [];
  if (storage?.IntakeBucket) {
    for (const [prefix, one, many] of WAITING) {
      const c = await cloud.count(storage.IntakeBucket, prefix);
      if (c) waiting.push(`${c >= MOST_COUNTED ? `${MOST_COUNTED.toLocaleString('en-US')} or more` : c} ${c === 1 ? one : many}`);
    }
  }

  desk.say(`
From the AWS account ${me.account}, region ${region}, the archive "${name}" is removed:

  gone for good   the page, your sign-in, the connections and their keys, the search, the catalogue.
                  (AWS itself keeps a last copy of the catalogue for 35 days, then deletes it too.)
  stays           the archive bucket${storage ? ` ${storage.ArchiveBucket}` : ''} with every message and file.
                  AWS goes on charging for its storage.${lock ? `\n                  Files stored since the lock was set are locked, each for ${lockWords(lock)} from its day.` : ''}
${waiting.length ? `\nNot in the archive yet, and lost with this removal:\n${waiting.map((w) => `  ${w}\n`).join('')}Leave the archive running until the connections have read what waits, or save it from the bucket ${storage!.IntakeBucket} first.\n` : ''}`);
  if (waiting.length && flags.yes && !flags.loseWaiting) throw new Stop('Nothing was removed, because something waits that is nowhere else. To lose it, give --lose-waiting too.');
  if (!flags.yes && (await desk.ask(`Type the name of the archive to remove it (${name}): `)).trim() !== name) throw new Stop('Nothing was removed.');
  if (waiting.length && !flags.yes && !flags.loseWaiting && (await desk.ask('And what waits is lost. Type lose it: ')).trim().toLowerCase() !== 'lose it') throw new Stop('Nothing was removed.');

  if (ownRules && (await cloud.activeMailRules()) === n.mailRules) await cloud.setActiveMailRules(undefined);
  let secrets = 0;
  let costs = '';
  /**
   * What no stack takes along. It goes after everything that could make a key, and before the last stack: a removal that breaks
   * off here finds the archive again, and when AWS finishes the last stack after the window was closed, nothing is left.
   */
  const dropRest = async () => {
    secrets += await cloud.removeSecrets(n.secrets);
    await cloud.dropParameter(n.owner);
    await cloud.dropParameter(n.lockOld);
    costs = await cloud.setBudget(me.account, budgetName({ name, region }), 0, '').then(() => '', () => `The notice about costs "${budgetName({ name, region })}" may still be there: AWS console, Billing and Cost Management, Budgets.\n`);
  };
  // From the outside to the inside: when the buckets are emptied nothing runs any more that could fill them.
  for (const p of [...PARTS].reverse()) {
    const o = have.get(p);
    if (!o) continue;
    desk.say(`Removing ${p} ...${p === 'Web' ? ' This takes a few minutes.' : ''}`);
    if (p === 'Web' && o.PagesBucket) await cloud.empty(o.PagesBucket);
    if (p === 'Storage') {
      await dropRest();
      if (o.IntakeBucket) await cloud.empty(o.IntakeBucket);
      if (o.IndexBucket) await cloud.empty(o.IndexBucket);
      if (o.TableName) await cloud.unprotect(o.TableName);
    }
    await cloud.deleteStack(n.stack(p));
  }
  if (!storage) await dropRest();
  s.answers.forget(name);
  desk.say(`
Removed${secrets ? `, with ${secrets} stored key${secrets === 1 ? '' : 's'}` : ''}.
${storage ? `Your archive bucket ${storage.ArchiveBucket} is still there. To use it again later, paste this line:${paste(`--region ${region} --archive-bucket ${storage.ArchiveBucket}`)}\nTo delete it too, empty and delete it in the S3 console. If files are locked there, AWS deletes them only when their time is over.\n` : ''}${costs}The stack "CDKToolkit" stays as well; other programs in your account may use it. It costs next to nothing.
In the services themselves, take back the keys you had made for the archive.`);
}

export const DELETE_ITEM_HELP = `npm run delete-item                   asks which archive and which items

Deletes single items from the archive bucket for good, with every version of their files. It shows what it found and asks
before it deletes anything. The page of an item shows the folder of the item under "Where it lies".`;

const ITEM_FOLDER = /^items\/[a-z0-9][a-z0-9-]*\/\d{4}\/\d{2}\/\d{2}\/([0-9a-f]{64})\/?$/;

/**
 * An e-mail that was opened out of a journal report which had been kept before: where that report lies. It is an item of
 * its own with the same words, and the e-mail names its folder (`extra.reportKeptIn` in item.json).
 */
function reportOf(itemJson: string | undefined): string | undefined {
  try {
    const folder = (JSON.parse(itemJson ?? '{}') as { extra?: { reportKeptIn?: unknown } }).extra?.reportKeptIn;
    return typeof folder === 'string' && ITEM_FOLDER.test(folder) ? folder.replace(/\/?$/, '/') : undefined;
  } catch {
    return undefined;
  }
}

export async function deleteItem(flags: Flags, s: Setting): Promise<void> {
  const { desk } = s;
  if (flags.help) return desk.say(DELETE_ITEM_HELP);
  if (flags.yes) throw new Stop('This command always asks before it deletes. Start it without --yes.');
  const { name, region, cloud, me } = await whichArchive(flags, s);
  const storage = (await lookThere(cloud, names({ name }))).stacks.get('Storage');
  if (!storage?.ArchiveBucket || !storage.IndexBucket) throw new Stop(`There is no archive "${name}" in the account ${me.account}, region ${region}.`);

  const typed = (await desk.ask('Folder of the item, as its page shows it under "Where it lies" (several: with a space between them): ')).trim().split(/\s+/).filter(Boolean);
  if (!typed.length) throw new Stop('Nothing was deleted.');
  const items = [...new Set(typed.map((t) => t.replace(/\/?$/, '/')))].map((folder) => {
    const id = ITEM_FOLDER.exec(folder)?.[1];
    if (!id) throw new Stop(`"${folder.slice(0, 200)}" is not the folder of an item. Nothing was deleted.`);
    return { folder, words: pictureTextKey(id) };
  });
  const found: string[] = [];
  for (const i of items) {
    const n = await cloud.versions(storage.ArchiveBucket, i.folder);
    // The words that the computer read in the item's pictures lie in another bucket. They may be left from a first try.
    const words = await cloud.versions(storage.IndexBucket, i.words);
    if (!n && !words) throw new Stop(`There is nothing in the folder ${i.folder}. Nothing was deleted.`);
    const until = await cloud.lockedUntil(storage.ArchiveBucket, i.folder);
    if (until) throw new Stop(`The folder ${i.folder} is locked until ${until.toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' })}. Nobody can delete it before. Nothing was deleted.`);
    const report = reportOf(await cloud.read(storage.ArchiveBucket, `${i.folder}item.json`));
    // Named only: what is deleted is what the person typed.
    const also = report && !items.some((x) => x.folder === report) ? `  This e-mail was opened out of a journal report. The report is an item of its own, with the same words:\n  ${report}\n  It stays. To delete it too, type no here, start again, and enter both folders.\n` : '';
    found.push(`  ${i.folder}\n  ${n} ${n === 1 ? 'file' : 'files'}, earlier versions counted too\n${also}`);
  }
  desk.say(`
From the archive bucket ${storage.ArchiveBucket} this is deleted for good. Nobody can bring it back:

${found.join('\n')}
Some laws give people a right to have data deleted, and some rules tell a firm to keep records. This command doesn't know them.
Each version of a message is an item of its own with its own folder; so is an uploaded file that a message came from.
So is a journal report that was kept before the e-mail in it was opened. The page of that e-mail shows it as "Report kept in".`);
  if ((await desk.ask('Type delete: ')).trim().toLowerCase() !== 'delete') throw new Stop('Nothing was deleted.');
  for (const i of items) {
    await cloud.dropVersions(storage.IndexBucket, i.words);
    await cloud.dropVersions(storage.ArchiveBucket, i.folder);
  }
  desk.say(`
Deleted. Now open the page of your archive and choose Settings, Make the search new. Until then the search still finds the words.

These stay for a while or for good:
  old files of the search    about an hour after the search is made new
  ZIP files you had made     up to 14 days
  the line in the catalogue  as long as the program is set up: service, times and sizes, for a phone also its own number, but
                             no words and no names of others. It keeps the item from being copied again. When the program is
                             removed, AWS keeps a last copy of the catalogue for 35 days.
  copies elsewhere           at the service itself, on your computer, or in a second bucket, if you have one`);
}
