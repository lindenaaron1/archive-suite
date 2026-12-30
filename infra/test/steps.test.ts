/** The setup and the removal, with a made-up AWS and a made-up person. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readPictureTexts } from '../../core/search/pictures.js';
import type { Subscriber } from '../../core/store/aws-notices.js';
import { refusesPlain, type BucketLook, type Cloud, type Lock, type Person } from '../lib/cloud.js';
import { Answers, readFlags } from '../lib/flags.js';
import { daysOf, MAIL_REGIONS, wrongOptions, type Options } from '../lib/options.js';
import { deleteItem, remove, setup, Stop, tlsRule, type Setting } from '../lib/steps.js';
import { VERSION } from '../../core/version.js';
import { withoutAws } from '../lib/without-aws.js';

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'archive-setup-'));
  mkdirSync(path.join(folder, 'web/assets'), { recursive: true });
  writeFileSync(path.join(folder, 'web/index.html'), '<!doctype html>');
  writeFileSync(path.join(folder, 'web/assets/a.js'), '1');
  writeFileSync(path.join(folder, 'web/logo.svg'), '<svg/>');
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** The one line that works in CloudShell, as the guide gives it. */
const pasted = (): string => /^ *(rm -rf .*aws\/setup\.sh)$/m.exec(readFileSync(path.join(import.meta.dirname, '../../AWS-GUIDE.md'), 'utf8'))![1];

/** An archive bucket as a setup of this program leaves it. */
const GOOD: BucketLook = { region: 'us-east-1', versioned: true, cors: true, closed: true, deleting: [], ownKey: false, tlsOnly: true };

/** An account that remembers what was done in it. */
class Account implements Cloud {
  arn = 'arn:aws:sts::111111111111:assumed-role/admin/someone';
  signedIn = true;
  bootstrapped: number | undefined;
  /** The active set of mail rules, and all sets with their rules. */
  active: string | undefined;
  readonly sets = new Map<string, string[]>();
  readonly parameters = new Map<string, string>();
  readonly budgets = new Map<string, { dollars: number; email: string }>();
  users: Person[] = [];
  /** Files that wait in the intake bucket, by the start of their names. */
  waiting: Record<string, number> = {};
  keys = 0;
  domains = new Set<string>();
  functionsAtOnce: number | undefined = 1000;
  readonly stacks = new Map<string, Record<string, string>>();
  readonly did: string[] = [];
  async whoAmI() {
    if (!this.signedIn) throw Object.assign(new Error('no'), { name: 'CredentialsProviderError' });
    return { account: '111111111111', arn: this.arn };
  }
  /** Buckets that are in the account already. */
  readonly buckets = new Map<string, BucketLook>([['the-archive', GOOD]]);
  bucket = async (name: string, account: string) => (account === '111111111111' ? this.buckets.get(name) : undefined);
  bootstrap = async () => this.bootstrapped;
  outputs = async (s: string) => this.stacks.get(s);
  deleteStack = async (s: string) => {
    this.did.push(`delete ${s.split('-').at(-1)}`);
    const own = this.stacks.get(s)?.MailRuleSet;
    // AWS deletes no active set, and takes all rules of a set with it.
    if (own && own === s.replace(/^ArchiveSuite-(.+)-Intake$/, 'archive-suite-$1-mail')) {
      if (this.active === own) throw new Error('The currently active rule set cannot be deleted');
      this.sets.delete(own);
    }
    if (s.endsWith('-Storage')) this.parameters.delete(s.replace(/^ArchiveSuite-(.+)-Storage$/, '/archive-suite/$1/choices'));
    this.stacks.delete(s);
  };
  activeMailRules = async () => this.active;
  setActiveMailRules = async (n: string | undefined) => {
    this.did.push(`mail rules ${n}`);
    this.active = n;
  };
  mailRules = async (set: string) => this.sets.get(set);
  dropMailRules = async (set: string) => {
    this.did.push(`drop mail rules ${set}`);
    if (this.active === set) throw new Error('The currently active rule set cannot be deleted');
    this.sets.delete(set);
  };
  mailDomain = async (d: string) => this.domains.has(d);
  parameter = async (n: string) => this.parameters.get(n);
  saveParameter = async (n: string, v: string) => void this.parameters.set(n, v);
  dropParameter = async (n: string) => void this.parameters.delete(n);
  concurrency = async () => this.functionsAtOnce;
  budget = async (account: string, n: string) => {
    const b = account === '111111111111' ? this.budgets.get(n) : undefined;
    return b && { dollars: b.dollars, emails: [b.email] };
  };
  setBudget = async (_account: string, n: string, dollars: number, email: string) => void (dollars ? this.budgets.set(n, { dollars, email }) : this.budgets.delete(n));
  /** The list of the topic. byStack: put there by CloudFormation, which takes only its own away again. */
  notices: Array<Subscriber & { readonly byStack?: boolean }> = [];
  /** The addresses that the setup itself had AWS write to. */
  readonly asked: string[] = [];
  subscribers = async (topic: string): Promise<readonly Subscriber[]> => {
    if (topic !== 'the-topic') throw Object.assign(new Error('no such topic'), { name: 'NotFoundException' });
    return this.notices;
  };
  subscribe = async (_topic: string, email: string) => {
    this.asked.push(email);
    this.notices = [...this.notices.filter((s) => s.email !== email), { email, state: 'waits' }];
  };
  unsubscribe = async (arn: string) => void (this.notices = this.notices.filter((s) => s.arn !== arn));
  /** Somebody presses "Confirm subscription" in the e-mail of AWS. */
  confirms = (email: string) => void (this.notices = this.notices.map((s) => (s.email === email && s.state === 'waits' ? { ...s, state: 'on', arn: `arn:aws:sns:us-east-1:111111111111:notices:${email}` } : s)));
  readonly page = new Map<string, { data: string; type: string; cache: string }>();
  upload = async (_b: string, key: string, data: Uint8Array, type: string, cache: string) => void this.page.set(key, { data: Buffer.from(data).toString(), type, cache });
  count = async (_b: string, prefix: string) => this.waiting[prefix] ?? 0;
  empty = async (b: string) => void this.did.push(`empty ${b}`);
  /** Files with several versions, by bucket and name. */
  stored: Record<string, number> = {};
  /** The locks of buckets, and until when single folders are locked. */
  readonly locks = new Map<string, Lock>();
  readonly until = new Map<string, Date>();
  lock = async (b: string) => this.locks.get(b);
  setLock = async (b: string, days: number) => {
    this.did.push(`lock ${b} ${days}`);
    if (days) this.locks.set(b, { strict: true, days });
    else this.locks.delete(b);
  };
  breaksOff = false;
  refused = 0;
  lockOld: Cloud['lockOld'] = async (b, days, from, soFar) => {
    this.did.push(`lock what is in ${b} ${days} from ${from ? `${from.key} ${from.version}` : 'the beginning'}`);
    await soFar(9_000, { key: 'items/m', version: 'v1' });
    if (this.breaksOff) throw Object.assign(new Error('Please reduce your request rate.'), { name: 'SlowDown' });
    for (const n of [10_000, 10_500, 21_000]) await soFar(n);
    return { locked: 20_999, over: 1, refused: this.refused, ...(this.refused ? { example: 'items/x: AccessDenied' } : {}) };
  };
  lockedUntil = async (b: string, folder: string) => this.until.get(`${b}/${folder}`);
  /** What stands in small files, by bucket and name. */
  texts: Record<string, string> = {};
  read = async (b: string, key: string) => this.texts[`${b}/${key}`];
  versions = async (b: string, folder: string) => Object.entries(this.stored).filter(([k]) => k.startsWith(`${b}/${folder}`)).reduce((n, [, v]) => n + v, 0);
  dropVersions = async (b: string, folder: string) => {
    this.did.push(`drop ${b}/${folder}`);
    for (const k of Object.keys(this.stored)) if (k.startsWith(`${b}/${folder}`)) delete this.stored[k];
  };
  saveOwner = async (t: string, e: string) => void this.did.push(`owner ${t} ${e}`);
  unprotect = async (t: string) => void this.did.push(`unprotect ${t}`);
  secrets = async () => this.keys;
  removeSecrets = async (p: string) => {
    this.did.push(`secrets ${p}`);
    const n = this.keys;
    this.keys = 0;
    return n;
  };
  people = async () => this.users;
  dropPerson = async (_p: string, name: string) => {
    this.did.push(`drop ${name}`);
    this.users = this.users.filter((u) => u.name !== name);
  };
  private number = 0;
  newSignIn = async (p: string, email: string) => {
    this.did.push(`sign-in ${p} ${email}`);
    this.users = [...this.users.filter((u) => u.email !== email), this.user(email)];
  };
  user = (email: string): Person => ({ id: `number-${++this.number}`, name: `user of ${email}`, email, waits: true });
  /** The owner signs in and chooses a password of their own. */
  signsIn = () => void (this.users = this.users.map((u) => ({ ...u, waits: false })));

  /** What the stacks make of the choices, as CloudFormation does it: for real enough that what they lose is lost. */
  deploy(o: Options, onlyStorage = false): void {
    const n = (p: string) => `ArchiveSuite-${o.name}-${p}`;
    const own = `archive-suite-${o.name}-mail`;
    const was = this.stacks.get(n('Intake'));
    this.stacks.set(n('Storage'), { ArchiveBucket: o.archiveBucket ?? 'the-archive', ArchiveBucketFrom: o.archiveBucket ? 'an earlier setup' : 'this setup', IntakeBucket: 'the-intake', IndexBucket: 'the-index', TableName: 'the-table' });
    this.parameters.set(`/archive-suite/${o.name}/choices`, JSON.stringify(o));
    if (onlyStorage) return;
    this.stacks.set(n('Core'), { UserPoolId: 'pool', ClientId: 'client', NoticesTopic: 'the-topic' });
    // The one user of the stack is replaced when the address changes; users made otherwise are none of its business.
    const old = this.owners.get(o.name);
    if (old !== o.email.toLowerCase()) {
      this.users = [...this.users.filter((u) => u.email !== old), this.user(o.email.toLowerCase())];
      this.owners.set(o.name, o.email.toLowerCase());
      this.notices = [...this.notices.filter((s) => !(s.byStack && s.email === old)), { email: o.email.toLowerCase(), state: 'waits', byStack: true }];
    }
    this.stacks.set(n('Capture'), {});
    if (was?.MailRuleSet) this.sets.set(was.MailRuleSet, (this.sets.get(was.MailRuleSet) ?? []).filter((r) => r !== `archive-suite-${o.name}-journal`));
    if (o.mailDomain) {
      const set = o.mailRuleSet ?? own;
      if (set === own && was?.MailRuleSet !== own && this.sets.has(own)) throw new Error(`Rule set already exists: ${own}`);
      this.sets.set(set, [...(this.sets.get(set) ?? []), `archive-suite-${o.name}-journal`]);
    }
    if (was?.MailRuleSet === own && (!o.mailDomain || o.mailRuleSet)) {
      if (this.active === own) throw new Error('The currently active rule set cannot be deleted');
      this.sets.delete(own);
    }
    this.stacks.set(n('Intake'), { ...(o.mailDomain ? { MailRuleSet: o.mailRuleSet ?? own, MailRecords: [`${o.mailDomain} MX 10 inbound-smtp`, ...(o.mailDomainThere ? [] : [1, 2, 3].map((i) => `k${i}._domainkey.${o.mailDomain} CNAME k${i}.dkim.example`))].join('\n') } : {}), ...(o.sftp?.length ? { SftpAddress: 's-1.server.transfer.example' } : {}) });
    this.stacks.set(n('Api'), {});
    this.stacks.set(n('Web'), { PageAddress: 'https://made-up.example.net', PagesBucket: 'the-pages' });
  }
  private readonly owners = new Map<string, string>();
}

function person(account: Account, answers: string[] = []) {
  const said: string[] = [];
  const ran: Array<{ command: string; args: readonly string[]; options: any }> = [];
  let failAt = '';
  const s: Setting = {
    answers: new Answers(path.join(folder, 'home')),
    cloud: () => account,
    web: path.join(folder, 'web'),
    region: 'us-west-2',
    desk: {
      say: (t) => void said.push(t),
      ask: async (q) => {
        said.push(q);
        const a = answers.shift();
        if (a === undefined) throw new Error(`Nobody answers: ${q}`);
        return a;
      },
      run: async (command, args, env) => {
        ran.push({ command, args, options: JSON.parse(env.ARCHIVE_SUITE_OPTIONS) });
        if (args[0] === 'deploy') {
          if (failAt === 'deploy') return 1;
          account.deploy(JSON.parse(env.ARCHIVE_SUITE_OPTIONS) as Options, failAt === 'after Storage');
          if (failAt) return 1;
        }
        return 0;
      },
    },
  };
  return { s, said, ran, text: () => said.join('\n'), fail: (at: string) => (failAt = at) };
}

describe('npm run setup', () => {
  it('asks three things, shows what will be made, asks once, and prints the address', async () => {
    const a = new Account();
    const p = person(a, ['', 'not an address', 'Me@Example.com', '', 'yes']);
    await setup(readFlags([]), p.s);
    expect(p.text()).toContain('This is not an e-mail address.');
    expect(p.text()).toContain('AWS account 111111111111, region us-west-2');
    expect(p.ran.map((r) => [r.command, r.args[0]])).toEqual([['build', undefined], ['cdk', 'bootstrap'], ['cdk', 'deploy']]);
    expect(p.ran[2].options).toEqual({ region: 'us-west-2', email: 'me@example.com', name: 'archive', budget: 25 });
    expect(p.said.at(-1)).toContain('https://made-up.example.net');
    expect(p.said.at(-1)).toContain('Confirm subscription');
    expect(JSON.parse(a.page.get('config.json')!.data)).toEqual({ mode: 'aws', version: VERSION, region: 'us-west-2', userPoolId: 'pool', clientId: 'client' });
    expect([...a.page.keys()]).toEqual(['config.json', 'assets/a.js', 'logo.svg', 'index.html']);
    expect(a.page.get('index.html')).toMatchObject({ cache: 'no-cache', type: 'text/html; charset=utf-8' });
    expect(a.page.get('assets/a.js')!.cache).toContain('immutable');
    expect(a.did).toEqual(['owner the-table me@example.com']);
  });

  it('makes nothing without a yes', async () => {
    const a = new Account();
    const p = person(a, ['us-east-1', 'me@example.com', 'mine', 'maybe']);
    await expect(setup(readFlags([]), p.s)).rejects.toThrow('Nothing was made.');
    expect(p.ran).toEqual([]);
  });

  it('goes on after a step that failed, with the answers of the last time', async () => {
    const a = new Account();
    a.bootstrapped = 30;
    const p = person(a, ['', '']);
    p.fail('deploy');
    await expect(setup(readFlags(['--yes', '--name', 'mine', '--region=eu-central-1', '--email', 'me@example.com']), p.s)).rejects.toThrow('goes on where it stopped');
    expect(a.page.size).toBe(0);
    p.fail('');
    await expect(setup(readFlags([]), p.s)).rejects.toThrow('Nothing was made.'); // the second Enter is no yes
    await setup(readFlags(['--yes']), p.s);
    expect(p.ran.at(-1)!.options).toEqual({ name: 'mine', region: 'eu-central-1', email: 'me@example.com', budget: 25 });
    expect(p.ran.some((r) => r.args[0] === 'bootstrap')).toBe(false);
  });

  it('gets the account ready again when CDK\'s own part of it is older than the rule that files are put only into the account they belong to', async () => {
    const bootstraps = async (version: number) => {
      const a = new Account();
      a.bootstrapped = version;
      const p = person(a);
      await setup(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com']), p.s);
      return p.ran.some((r) => r.args[0] === 'bootstrap');
    };
    expect(await bootstraps(20)).toBe(true);
    expect(await bootstraps(21)).toBe(false);
  });

  it('stops with a plain sentence when nobody is signed in, or the root user is', async () => {
    const a = new Account();
    const flags = readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com']);
    a.signedIn = false;
    await expect(setup(flags, person(a).s)).rejects.toThrow('You are not signed in to AWS here.');
    a.signedIn = true;
    a.arn = 'arn:aws:iam::111111111111:root';
    await expect(setup(flags, person(a).s)).rejects.toThrow('root user');
    await expect(setup(readFlags(['--yes', '--name', 'mine']), person(a).s)).rejects.toThrow('--region is missing');
    await expect(setup(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1']), person(a).s)).rejects.toThrow('--email is missing');
  });

  it('takes a mail domain only in a region where AWS receives e-mail, and says which ones do', async () => {
    const a = new Account();
    const p = person(a);
    const flags = (region: string) => readFlags(['--yes', '--name', 'mine', '--region', region, '--email', 'me@example.com', '--mail-domain', 'archive.example.com']);
    await expect(setup(flags('eu-central-2'), p.s)).rejects.toThrow(/AWS can't receive e-mail in eu-central-2\. .*eu-central-1, /);
    await expect(setup(flags('us-gov-west-1'), p.s)).rejects.toThrow("AWS can't receive e-mail in us-gov-west-1");
    expect(p.ran).toEqual([]);
    expect(a.did).toEqual([]);
    expect(MAIL_REGIONS).toHaveLength(22);
    for (const region of MAIL_REGIONS) expect(wrongOptions({ name: 'mine', region, email: 'me@example.com', mailDomain: 'archive.example.com' }), region).toEqual([]);
    // Without a mail domain every region will do.
    expect(wrongOptions({ name: 'mine', region: 'eu-central-2', email: 'me@example.com' })).toEqual([]);
  });

  it('shows what AWS says when the question about the mail rules fails', async () => {
    const a = new Account();
    a.activeMailRules = async () => {
      throw Object.assign(new Error('User is not authorized to perform: ses:DescribeActiveReceiptRuleSet'), { name: 'AccessDenied' });
    };
    const p = person(a);
    const err: unknown = await setup(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com', '--mail-domain', 'archive.example.com']), p.s).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'AccessDenied', message: 'User is not authorized to perform: ses:DescribeActiveReceiptRuleSet' });
    expect(err).not.toBeInstanceOf(Stop);
    expect(p.ran).toEqual([]);
  });

  it('never switches off mail rules that are there already', async () => {
    const flags = readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com', '--mail-domain', 'archive.example.com']);
    const free = new Account();
    const p = person(free);
    await setup(flags, p.s);
    expect(free.active).toBe('archive-suite-mine-mail');
    expect(p.said.at(-1)).toContain('MX 10');
    await setup(flags, p.s); // again: still its own set, not taken for somebody else's
    expect(p.ran.at(-1)!.options.mailRuleSet).toBeUndefined();

    const taken = new Account();
    taken.active = 'of-another-program';
    const q = person(taken);
    rmSync(path.join(folder, 'home'), { recursive: true });
    await setup(flags, q.s);
    expect(taken.active).toBe('of-another-program');
    expect(q.ran.at(-1)!.options.mailRuleSet).toBe('of-another-program');
  });

  it('keeps what must not change', async () => {
    const a = new Account();
    const p = person(a);
    await setup(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com', '--archive-bucket', 'the-archive']), p.s);
    expect(p.said.at(-1)).toContain('Make the search new');
    await expect(setup(readFlags(['--yes', '--name', 'mine', '--region', 'eu-west-1']), p.s)).rejects.toThrow('lives in us-east-1');
    await expect(setup(readFlags(['--yes', '--name', 'mine', '--archive-bucket', 'another-one']), p.s)).rejects.toThrow('first time');
  });

  it('looks at an archive bucket before it is used: it is the owner\'s, lies in the region, keeps versions and lets the page open files', async () => {
    const a = new Account();
    const p = person(a);
    const flags = (bucket: string, region = 'us-east-1') => readFlags(['--yes', '--name', 'mine', '--region', region, '--email', 'me@example.com', '--archive-bucket', bucket]);
    a.buckets.set('no-versions', { ...GOOD, versioned: false });
    a.buckets.set('no-rule', { ...GOOD, cors: false });
    await expect(setup(flags('of-somebody-else'), p.s)).rejects.toThrow('There is no bucket "of-somebody-else" in the AWS account 111111111111, or you have no right to it.');
    await expect(setup(flags('the-archive', 'eu-west-1'), p.s)).rejects.toThrow('The bucket "the-archive" lies in us-east-1, and this archive is set up in eu-west-1. Set it up where the bucket is: --region us-east-1');
    await expect(setup(flags('no-versions'), p.s)).rejects.toThrow('Properties, Bucket Versioning, Edit, Enable');
    await expect(setup(flags('no-rule'), p.s)).rejects.toThrow(/Cross-origin resource sharing \(CORS\), Edit, and paste this:\n\n\[\n\s+\{\n\s+"AllowedMethods"/);
    for (const wrong of ['of-somebody-else', 'no-versions', 'no-rule']) await expect(setup(flags(wrong), p.s)).rejects.toBeInstanceOf(Stop);
    // Nothing was built, made or remembered for any of them.
    expect(p.ran).toEqual([]);
    expect(p.s.answers.all()).toEqual([]);
    expect(p.text()).not.toContain('This is made in the AWS account');
    await setup(flags('the-archive'), p.s);
    expect(p.ran.at(-1)!.options.archiveBucket).toBe('the-archive');
  });

  it('says how large a journal e-mail can be', async () => {
    const a = new Account();
    const p = person(a);
    await setup(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com', '--mail-domain', 'archive.example.com']), p.s);
    expect(p.said.at(-1)).toContain('AWS takes an e-mail of up to 40 MB, with its attachments. A larger one doesn\'t reach the archive');
    const q = person(new Account());
    await setup(readFlags(['--yes', '--name', 'other', '--region', 'us-east-1', '--email', 'me@example.com']), q.s);
    expect(q.said.at(-1)).not.toContain('40 MB');
  });

  it('sends a new first password and changes nothing else', async () => {
    const a = new Account();
    const p = person(a);
    const flags = ['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com'];
    await expect(setup(readFlags([...flags, '--new-sign-in']), p.s)).rejects.toThrow('no archive "mine"');
    await setup(readFlags(flags), p.s);
    a.did.length = 0;
    p.ran.length = 0;
    await setup(readFlags(['--yes', '--new-sign-in']), p.s);
    expect(a.did).toEqual(['sign-in pool me@example.com']);
    expect(p.ran).toEqual([]);
    // The new sign-in is another user for AWS, and the API is told which.
    expect(a.users).toHaveLength(1);
    expect(a.parameters.get('/archive-suite/mine/owner')).toBe(a.users[0].id);
  });

  it('sends none to an address that a setup noted and never made, and the setup then makes it once', async () => {
    const a = new Account();
    const p = person(a);
    const flags = (email: string) => ['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', email];
    await setup(readFlags(flags('me@example.com')), p.s);
    p.fail('after Storage');
    await expect(setup(readFlags(flags('new@example.com')), p.s)).rejects.toThrow('didn\'t work');
    p.fail('');
    a.did.length = 0;
    await expect(setup(readFlags(['--yes', '--new-sign-in']), p.s)).rejects.toThrow(`There is no sign-in for new@example.com in this archive at the moment: the last setup, or a new sign-in, broke off before it was made. The setup without --new-sign-in brings it back and has a first password sent. Paste this line:\n\n  ${pasted()} --name mine --region us-east-1 --email new@example.com\n`);
    expect(a.did).toEqual([]);
    expect(a.users.map((u) => u.email)).toEqual(['me@example.com']);
    await setup(readFlags(flags('new@example.com')), p.s);
    expect(a.users.map((u) => u.email)).toEqual(['new@example.com']);
    // From then on it is sent as usual.
    await setup(readFlags(['--yes', '--new-sign-in']), p.s);
    expect(a.did.at(-1)).toBe('sign-in pool new@example.com');
  });

  it('brings the sign-in back after a new one broke off in the middle', async () => {
    const a = new Account();
    const p = person(a);
    await setup(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com']), p.s);
    const make = a.newSignIn;
    // AWS took the old sign-in away and then made no new one.
    a.newSignIn = async () => {
      a.users = [];
      throw Object.assign(new Error('Too many requests'), { name: 'TooManyRequestsException' });
    };
    await expect(setup(readFlags(['--yes', '--new-sign-in']), p.s)).rejects.toThrow('Too many requests');
    a.newSignIn = make;
    await expect(setup(readFlags(['--yes', '--new-sign-in']), p.s)).rejects.toThrow('The setup without --new-sign-in brings it back');
    await setup(readFlags(['--yes']), p.s);
    expect(a.users.map((u) => u.email)).toEqual(['me@example.com']);
    expect(a.parameters.get('/archive-suite/mine/owner')).toBe(a.users[0].id);
    expect(p.said.at(-1)).toContain('AWS sent two e-mails to me@example.com');
  });

  it('reads its flags strictly', () => {
    const key = path.join(folder, 'id.pub');
    writeFileSync(key, 'ssh-ed25519 AAAA\n');
    expect(readFlags(['--sftp', `export:abcdefghjk:${key}`]).given.sftp).toEqual([{ name: 'export', connection: 'abcdefghjk', publicKey: 'ssh-ed25519 AAAA' }]);
    expect(readFlags(['--mail-domain', 'none'])).toMatchObject({ drop: ['mailDomain'], given: {} });
    expect(() => readFlags(['--nmae', 'x'])).toThrow('not known');
    expect(() => readFlags(['--name', '--yes'])).toThrow('needs a value');
  });
});

describe('the notices', () => {
  const start = (email = 'me@example.com') => readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', email]);
  const again = async (a: Account, email?: string) => {
    const p = person(a);
    await setup(start(email), p.s);
    return p.said.at(-1)!;
  };

  it('are asked for once more as long as nobody has confirmed them, and never after that', async () => {
    const a = new Account();
    const first = await again(a);
    expect(first).toContain('press "Confirm subscription" within two days');
    // CloudFormation has asked just now. A second e-mail would only confuse.
    expect(a.asked).toEqual([]);
    expect(first).not.toContain('new e-mail');
    a.signsIn();
    const second = await again(a);
    expect(a.asked).toEqual(['me@example.com']);
    expect(second).toContain('Sign in as before');
    expect(second).toContain('Nobody has confirmed the notices yet, so none reached you. AWS has just sent a new e-mail to me@example.com: press "Confirm subscription" in it within two days.');
    a.confirms('me@example.com');
    expect(await again(a)).not.toMatch(/notices|Confirm/);
    expect(a.asked).toEqual(['me@example.com']);
  });

  it('are asked for anew when somebody ended them with the link in an e-mail', async () => {
    for (const ended of [[{ email: 'me@example.com', state: 'off' as const }], []]) {
      const a = new Account();
      await again(a);
      a.signsIn();
      a.confirms('me@example.com');
      a.notices = ended; // listed for a while, then gone
      expect(await again(a)).toContain('The notices were off, so none reached you. AWS has just sent a new e-mail to me@example.com');
      expect(a.asked).toEqual(['me@example.com']);
    }
  });

  it('go to a new address only, and another one on the list is named', async () => {
    const a = new Account();
    await again(a);
    await again(a); // asked by the setup, so CloudFormation doesn't know of this one
    a.confirms('me@example.com');
    a.notices.push({ email: 'friend@example.com', state: 'on', arn: 'arn:aws:sns:us-east-1:111111111111:notices:friend' });
    a.asked.length = 0;
    const said = await again(a, 'new@example.com');
    expect(a.notices.map((s) => [s.email, s.state])).toEqual([['friend@example.com', 'on'], ['new@example.com', 'waits']]);
    expect(a.asked).toEqual([]);
    expect(said).toContain('Notices also go to friend@example.com. If that isn\'t right');
  });

  it('never stop the setup', async () => {
    const a = new Account();
    a.subscribers = async () => {
      throw Object.assign(new Error('User: arn:aws:iam::111111111111:user/me is not authorized'), { name: 'AuthorizationErrorException' });
    };
    const said = await again(a);
    expect(said).toContain('https://made-up.example.net');
    expect(said).toContain('It couldn\'t be found out whether the notices reach you (AuthorizationErrorException).');
    expect(said).not.toContain('111111111111');
  });
});

describe('an archive that is there already, and a computer that knows nothing of it', () => {
  const start = ['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com'];
  const key = (name: string) => {
    const file = path.join(folder, `${name}.pub`);
    writeFileSync(file, `ssh-ed25519 AAAA${name}\n`);
    return `${name}:abcdefghjk:${file}`;
  };
  /** Set up with everything; then the home folder is gone, as CloudShell does it after 120 days. */
  const made = async (more: string[] = ['--mail-domain', 'archive.example.com', '--archive-bucket', 'the-archive']) => {
    const a = new Account();
    await setup(readFlags([...start, ...more]), person(a).s);
    rmSync(path.join(folder, 'home'), { recursive: true });
    a.did.length = 0;
    return a;
  };

  it('keeps its bucket, its mail, its SFTP users and its budget when nobody names them', async () => {
    const a = await made(['--mail-domain', 'archive.example.com', '--archive-bucket', 'the-archive', '--sftp', key('export'), '--budget', '60']);
    const p = person(a);
    await setup(readFlags(start), p.s);
    expect(p.ran.at(-1)!.options).toMatchObject({ archiveBucket: 'the-archive', mailDomain: 'archive.example.com', budget: 60, sftp: [{ name: 'export', connection: 'abcdefghjk', publicKey: 'ssh-ed25519 AAAAexport' }] });
    expect(p.text()).toContain('The archive "mine" is there already. It is brought up to date, and everything in it stays.');
    expect(p.text()).not.toContain('This changes:');
    expect(a.active).toBe('archive-suite-mine-mail');
    expect(a.did.filter((d) => /mail rules|drop/.test(d))).toEqual(['mail rules archive-suite-mine-mail']);
    // The notes in the home folder are made again too.
    expect(p.s.answers.all()).toEqual([p.ran.at(-1)!.options]);
  });
  it('believes the account more than old notes of another computer', async () => {
    const a = await made();
    const old = person(a);
    old.s.answers.save({ name: 'mine', region: 'us-east-1', email: 'me@example.com', mailDomain: 'old.example.com', sftp: [{ name: 'costly', connection: 'abcdefghjk', publicKey: 'ssh-ed25519 AAAA' }] });
    await setup(readFlags(['--yes']), old.s);
    expect(old.ran.at(-1)!.options).toMatchObject({ mailDomain: 'archive.example.com', archiveBucket: 'the-archive' });
    expect(old.ran.at(-1)!.options.sftp).toBeUndefined();
  });
  it('takes away only what a flag names, and says what that means', async () => {
    const a = await made();
    const p = person(a);
    await setup(readFlags([...start, '--mail-domain', 'none']), p.s);
    expect(p.ran.at(-1)!.options.mailDomain).toBeUndefined();
    expect(p.text()).toContain('No more journal e-mail at archive.example.com: what is sent there from now on isn\'t kept.');
    await expect(setup(readFlags([...start, '--archive-bucket', 'another-one']), person(a).s)).rejects.toThrow('This one keeps its messages in the-archive.');
  });
  it('fills in or asks for what the stacks tell when the note of the choices is gone', async () => {
    const a = await made(['--mail-domain', 'archive.example.com', '--archive-bucket', 'the-archive', '--sftp', key('export')]);
    a.parameters.delete('/archive-suite/mine/choices');
    const p = person(a);
    await expect(setup(readFlags(start), p.s)).rejects.toThrow(/This archive has an SFTP server.* --sftp user:connection:path .* --sftp none/);
    expect(p.ran).toEqual([]);
    await setup(readFlags([...start, '--sftp', 'none']), p.s);
    expect(p.ran.at(-1)!.options).toMatchObject({ mailDomain: 'archive.example.com', archiveBucket: 'the-archive' });
    expect(p.ran.at(-1)!.options.sftp).toBeUndefined();
  });
  it('adds an SFTP user to the ones that are there; "none" beside it takes those away', async () => {
    const a = await made(['--sftp', key('first')]);
    const p = person(a);
    await setup(readFlags([...start, '--sftp', key('second')]), p.s);
    expect(p.ran.at(-1)!.options.sftp.map((u: { name: string }) => u.name)).toEqual(['first', 'second']);
    await setup(readFlags([...start, '--sftp', 'none', '--sftp', key('third')]), p.s);
    expect(p.ran.at(-1)!.options.sftp.map((u: { name: string }) => u.name)).toEqual(['third']);
    expect(p.text()).toContain('These SFTP users can\'t sign in any more: first, second.');
  });

  it('another address replaces the sign-in, says so, and leaves nobody else who can sign in', async () => {
    const a = await made([]);
    const first = a.parameters.get('/archive-suite/mine/owner');
    expect(first).toBe(a.users[0].id);
    a.users.push(a.user('stranger@example.com')); // somebody whom no stack knows of
    const p = person(a);
    await setup(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'new@example.com']), p.s);
    expect(p.text()).toContain('The sign-in is replaced: me@example.com can\'t sign in any more, and a first password goes to new@example.com.');
    expect(p.said.at(-1)).toContain('AWS sent two e-mails to new@example.com');
    expect(a.users.map((u) => u.email)).toEqual(['new@example.com']);
    expect(a.parameters.get('/archive-suite/mine/owner')).toBe(a.users[0].id);
    expect(a.budgets.get('archive-suite-mine-us-east-1')).toEqual({ dollars: 25, email: 'new@example.com' });
    // A new first password is for the one who is there, never a way to a second sign-in.
    await expect(setup(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'third@example.com', '--new-sign-in']), p.s)).rejects.toThrow('You sign in to this archive as new@example.com.');
    expect(a.users.map((u) => u.email)).toEqual(['new@example.com']);
    // With the same address again nothing of this is said, once the owner has signed in.
    a.signsIn();
    const q = person(a);
    await setup(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'new@example.com']), q.s);
    expect(q.said.at(-1)).toContain('Sign in as before, as new@example.com.');
    expect(q.text()).not.toContain('replaced');
  });

  it('a setup that broke off and is started again tells what is true: the first password, the sign-in that is replaced, the address for costs', async () => {
    const a = new Account();
    const p = person(a);
    p.fail('after Storage');
    await expect(setup(readFlags(start), p.s)).rejects.toThrow('goes on where it stopped');
    p.fail('');
    await setup(readFlags(start), p.s);
    expect(p.said.at(-1)).toContain('AWS sent two e-mails to me@example.com');
    expect(p.said.at(-1)).toContain('2. Add your first service under Connections.');
    expect(p.said.at(-1)).not.toContain('Sign in as before');
    // Once more before anybody signed in: the first password still waits, and may have run out.
    await setup(readFlags(start), p.s);
    expect(p.said.at(-1)).toContain('AWS sent two e-mails to me@example.com');
    expect(p.said.at(-1)).toContain('start this command again with --new-sign-in');
    a.signsIn();
    await setup(readFlags(start), p.s);
    expect(p.said.at(-1)).toContain('Sign in as before, as me@example.com.');

    // Another address, and it breaks off after the choices are noted, but before the sign-in is changed.
    const other = ['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'new@example.com'];
    p.fail('after Storage');
    await expect(setup(readFlags(other), p.s)).rejects.toThrow('goes on where it stopped');
    expect(a.users.map((u) => u.email)).toEqual(['me@example.com']);
    const q = person(a);
    await setup(readFlags(other), q.s);
    expect(q.text()).toContain('The sign-in is replaced: me@example.com can\'t sign in any more, and a first password goes to new@example.com. Notices go there too.');
    expect(q.said.at(-1)).toContain('AWS sent two e-mails to new@example.com');
    expect(q.said.at(-1)).not.toContain('Add your first service');
    expect(a.budgets.get('archive-suite-mine-us-east-1')).toEqual({ dollars: 25, email: 'new@example.com' });
  });

  it('switches journal e-mail off and on again', async () => {
    const a = await made(['--mail-domain', 'archive.example.com']);
    const p = person(a);
    // AWS deletes no active set of rules, so it is switched off before the stacks change.
    await setup(readFlags([...start, '--mail-domain', 'none']), p.s);
    expect(a.active).toBeUndefined();
    expect(a.sets.has('archive-suite-mine-mail')).toBe(false);
    await setup(readFlags([...start, '--mail-domain', 'archive.example.com']), p.s);
    expect(a.active).toBe('archive-suite-mine-mail');
    // A set that an earlier try left in the account doesn't stop it either.
    await setup(readFlags([...start, '--mail-domain', 'none']), p.s);
    a.sets.set('archive-suite-mine-mail', ['archive-suite-mine-journal']);
    a.active = 'archive-suite-mine-mail';
    await setup(readFlags([...start, '--mail-domain', 'archive.example.com']), p.s);
    expect(a.active).toBe('archive-suite-mine-mail');
    expect(a.sets.get('archive-suite-mine-mail')).toEqual(['archive-suite-mine-journal']);
  });
  it('never takes away a set of mail rules that a second archive uses', async () => {
    const a = await made(['--mail-domain', 'archive.example.com']);
    const second = ['--yes', '--name', 'second', '--region', 'us-east-1', '--email', 'me@example.com'];
    await setup(readFlags([...second, '--mail-domain', 'second.example.com']), person(a).s);
    expect(a.sets.get('archive-suite-mine-mail')).toEqual(['archive-suite-mine-journal', 'archive-suite-second-journal']);
    a.did.length = 0;
    const p = person(a);
    await expect(remove(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1']), p.s)).rejects.toThrow(`\n  ${pasted()} --name second --mail-domain none\n`);
    await expect(setup(readFlags([...start, '--mail-domain', 'none']), p.s)).rejects.toThrow('Mail of others goes through the mail rules of this archive');
    expect(a.did).toEqual([]);
    expect(p.ran).toEqual([]);
    expect(a.active).toBe('archive-suite-mine-mail');
    // The way it names works.
    await setup(readFlags([...second, '--mail-domain', 'none']), person(a).s);
    await remove(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1']), person(a).s);
    await setup(readFlags([...second, '--mail-domain', 'second.example.com']), person(a).s);
    expect(a.active).toBe('archive-suite-second-mail');
    expect(a.sets).toEqual(new Map([['archive-suite-second-mail', ['archive-suite-second-journal']]]));
  });
  it('uses a mail domain that SES knew before as it is, and remembers its own as its own', async () => {
    const a = new Account();
    a.domains.add('archive.example.com');
    const p = person(a);
    await setup(readFlags([...start, '--mail-domain', 'archive.example.com']), p.s);
    expect(p.ran.at(-1)!.options.mailDomainThere).toBe(true);
    const b = await made(['--mail-domain', 'archive.example.com']);
    b.domains.add('archive.example.com'); // made by the archive itself
    const q = person(b);
    await setup(readFlags(start), q.s);
    expect(q.ran.at(-1)!.options.mailDomainThere).toBeUndefined();
  });
  it('knows its own mail domain by the running archive, also when the note of the choices is gone or wrong', async () => {
    const domain = ['--mail-domain', 'archive.example.com'];
    const own = await made(domain);
    own.domains.add('archive.example.com'); // made by the archive itself
    own.parameters.delete('/archive-suite/mine/choices');
    const p = person(own);
    await setup(readFlags([...start, ...domain]), p.s);
    // Else the stack would take the domain out of SES, and no more journal e-mail would come in.
    expect(p.ran.at(-1)!.options.mailDomainThere).toBeUndefined();
    expect(p.said.at(-1)).toContain('CNAME');
    own.parameters.set('/archive-suite/mine/choices', JSON.stringify({ ...p.ran.at(-1)!.options, mailDomainThere: true }));
    await setup(readFlags(start), p.s);
    expect(p.ran.at(-1)!.options.mailDomainThere).toBeUndefined();
    // And one that is the owner's other mail stays the owner's.
    const theirs = new Account();
    theirs.domains.add('archive.example.com');
    const q = person(theirs);
    await setup(readFlags([...start, ...domain]), q.s);
    theirs.parameters.delete('/archive-suite/mine/choices');
    await setup(readFlags([...start, ...domain]), q.s);
    expect(q.ran.at(-1)!.options.mailDomainThere).toBe(true);
    // Another domain than before is asked for.
    await setup(readFlags([...start, '--mail-domain', 'second.example.com']), q.s);
    expect(q.ran.at(-1)!.options.mailDomainThere).toBeUndefined();
  });
  it('says how many SFTP users fit, before anything is made', async () => {
    const users = (n: number, publicKey: string) => Array.from({ length: n }, (_, i) => ({ name: `user-${i}`, connection: 'abcdefghjk', publicKey }));
    const rsa = `ssh-rsa ${'A'.repeat(716)}`;
    const o = { name: 'mine', region: 'us-east-1', email: 'me@example.com', mailDomain: 'archive.example.com' };
    expect(wrongOptions({ ...o, sftp: users(10, rsa) })).toEqual([]);
    expect(wrongOptions({ ...o, sftp: users(11, rsa) })).toEqual([expect.stringContaining('at most 10 fit')]);
    expect(wrongOptions({ ...o, sftp: users(40, `ssh-ed25519 ${'A'.repeat(68)}`) })).toEqual([]);
    // The most that is let through fits into the parameter with everything the setup adds.
    const full = { ...o, budget: 1_000_000, mailRuleSet: 'r'.repeat(64), mailDomainThere: true };
    let most = 1;
    while (!wrongOptions({ ...full, sftp: users(most + 1, 'ssh-ed25519 AAAA') }).length) most += 1;
    expect(JSON.stringify({ ...full, sftp: users(most, 'ssh-ed25519 AAAA') }).length).toBeLessThanOrEqual(8192);
    expect(most).toBeGreaterThan(80);
  });

  it('makes a notice about costs, changes it, leaves it out, and goes on when AWS refuses it', async () => {
    const a = await made([]);
    expect(a.budgets).toEqual(new Map([['archive-suite-mine-us-east-1', { dollars: 25, email: 'me@example.com' }]]));
    const p = person(a);
    await setup(readFlags([...start, '--budget', '$80']), p.s);
    expect(p.text()).toContain('An e-mail goes to me@example.com when the whole AWS account costs, or is about to cost, more than 80 dollars in a month.');
    expect(a.budgets.get('archive-suite-mine-us-east-1')!.dollars).toBe(80);
    await setup(readFlags([...start, '--budget', 'none']), p.s);
    expect(a.budgets.size).toBe(0);
    await setup(readFlags(start), p.s); // stays off until somebody says otherwise
    expect(a.budgets.size).toBe(0);
    a.setBudget = async () => {
      throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
    };
    await setup(readFlags([...start, '--budget', '30']), p.s);
    expect(p.said.at(-1)).toContain('The notice about costs couldn\'t be made (AccessDeniedException).');
    expect(p.said.at(-1)).toContain('https://made-up.example.net');
    for (const wrong of ['0.5', '-3', 'much']) await expect(setup(readFlags([...start, '--budget', wrong]), person(a).s)).rejects.toThrow('--budget is a number of dollars');
  });
  it('warns when a new account may run only a few functions at a time, and goes on', async () => {
    const a = new Account();
    a.functionsAtOnce = 10;
    const p = person(a);
    await setup(readFlags(start), p.s);
    expect(p.text()).toContain('Your AWS account may run only 10 programs at a time in this region');
    expect(p.text()).toContain('Service Quotas, AWS Lambda, "Concurrent executions"');
    expect(p.said.at(-1)).toContain('https://made-up.example.net');
    a.functionsAtOnce = undefined;
    a.concurrency = async () => {
      throw new Error('no');
    };
    const q = person(a);
    await setup(readFlags(start), q.s);
    expect(q.text()).not.toContain('programs at a time');
  });
  it('takes an earlier archive bucket only if nothing in it can go away or be seen by itself', async () => {
    const flags = (bucket: string) => readFlags([...start, '--archive-bucket', bucket]);
    const a = new Account();
    const p = person(a);
    const bad: Array<[string, Partial<BucketLook>, string]> = [
      ['is-open', { closed: false }, 'Block public access (bucket settings), Edit, tick "Block all public access"'],
      ['deletes', { deleting: ['old files'] }, 'has a rule that deletes files after a time: old files.'],
      ['other-key', { ownKey: true }, 'encrypts with a key of your own in AWS KMS'],
      ['no-tls', { tlsOnly: false }, 'Permissions, Bucket policy, Edit, and paste this.'],
    ];
    for (const [name, look, says] of bad) {
      a.buckets.set(name, { ...GOOD, ...look });
      await expect(setup(flags(name), p.s), name).rejects.toThrow(says);
    }
    expect(p.ran).toEqual([]);
    // The rule it tells to paste is one it takes.
    expect(refusesPlain(tlsRule('no-tls'))).toBe(true);
    expect(refusesPlain(undefined)).toBe(false);
    expect(refusesPlain(JSON.stringify({ Statement: { Effect: 'Allow', Principal: '*', Action: 's3:*', Condition: { Bool: { 'aws:SecureTransport': 'false' } } } }))).toBe(false);
  });
});

describe('npm run remove', () => {
  const made = async (more: string[] = []) => {
    const a = new Account();
    await setup(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com', ...more]), person(a).s);
    a.did.length = 0;
    return a;
  };
  it('says what stays and takes everything else away from the outside in', async () => {
    const a = await made(['--mail-domain', 'archive.example.com']);
    const p = person(a, ['mine']);
    await remove(readFlags([]), p.s);
    expect(a.did).toEqual(['mail rules undefined', 'empty the-pages', 'delete Web', 'delete Api', 'delete Intake', 'delete Capture', 'delete Core', 'secrets archive-suite/mine/', 'empty the-intake', 'empty the-index', 'unprotect the-table', 'delete Storage']);
    expect(a.did.join()).not.toContain('empty the-archive');
    expect(p.text()).toMatch(/stays\s+the archive bucket the-archive/);
    expect(p.text()).toContain('AWS itself keeps a last copy of the catalogue for 35 days');
    expect(a.parameters.size).toBe(0);
    expect(a.budgets.size).toBe(0);
    expect(p.said.at(-1)).toContain(`\n  ${pasted()} --region us-east-1 --archive-bucket the-archive\n`);
    expect(p.s.answers.all()).toEqual([]);
  });
  it('names what waits and isn\'t in the archive yet, and asks once more before it is lost', async () => {
    const a = await made();
    a.waiting = { 'intake/': 3, 'hooks/': 1, 'mail/': 10_000, 'mail-unknown/': 2 };
    const p = person(a, ['mine', 'yes']);
    await expect(remove(readFlags([]), p.s)).rejects.toThrow('Nothing was removed.');
    for (const line of ['3 files in the folders of connections that aren\'t read yet', '1 message that a service sent by itself and that isn\'t read yet', '10,000 or more journal e-mails that couldn\'t be stored yet', '2 e-mails to addresses that no connection has']) expect(p.text()).toContain(line);
    expect(p.text()).not.toContain('Upload page');
    await expect(remove(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1']), person(a).s)).rejects.toThrow('--lose-waiting');
    expect(a.did).toEqual([]);
    await remove(readFlags([]), person(a, ['mine', 'lose it']).s);
    expect(a.did).toContain('delete Storage');
    const b = await made();
    b.waiting = { 'hooks/': 1 };
    await remove(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--lose-waiting']), person(b).s);
    expect(b.did).toContain('delete Storage');
  });
  it('can always be finished, also when it broke off at the keys', async () => {
    const a = await made();
    a.keys = 4;
    const real = a.removeSecrets;
    a.removeSecrets = async () => {
      throw new Error('AWS did not answer');
    };
    const flags = readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1']);
    await expect(remove(flags, person(a).s)).rejects.toThrow('AWS did not answer');
    a.removeSecrets = real;
    const p = person(a);
    await remove(flags, p.s);
    expect(a.keys).toBe(0);
    expect(p.said.at(-1)).toContain('Removed, with 4 stored keys.');
    // Also when nothing but the keys is left.
    a.keys = 2;
    const q = person(a);
    await remove(flags, q.s);
    expect(a.keys).toBe(0);
    expect(q.said.at(-1)).toContain('Removed, with 2 stored keys.');
    await expect(remove(flags, person(a).s)).rejects.toThrow('There is no archive');
  });
  it('leaves nothing behind when the window is closed while the last stack goes', async () => {
    const a = await made(['--mail-domain', 'archive.example.com']);
    const real = a.deleteStack;
    a.deleteStack = async (s) => {
      await real(s); // AWS finishes it alone
      if (s.endsWith('-Storage')) throw new Error('The window is closed');
    };
    const p = person(a);
    await expect(remove(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1']), p.s)).rejects.toThrow('The window is closed');
    expect(a.parameters.size).toBe(0);
    expect(a.budgets.size).toBe(0);
    // The next start finds nothing any more, and forgets the notes in the home folder.
    expect(p.s.answers.all()).toHaveLength(1);
    await expect(remove(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1']), p.s)).rejects.toThrow('There is no archive "mine"');
    expect(p.s.answers.all()).toEqual([]);
  });
  it('removes nothing unless the name is typed', async () => {
    const a = await made();
    await expect(remove(readFlags([]), person(a, ['yes']).s)).rejects.toThrow('Nothing was removed.');
    expect(a.did).toEqual([]);
  });
  it('goes on after a removal that broke off', async () => {
    const a = await made();
    for (const s of [...a.stacks.keys()].filter((k) => !/Storage|Core/.test(k))) a.stacks.delete(s);
    await remove(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1']), person(a).s);
    expect(a.did.filter((d) => d.startsWith('delete'))).toEqual(['delete Core', 'delete Storage']);
    await expect(remove(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1']), person(a).s)).rejects.toThrow('There is no archive');
  });
});

describe('npm run delete-item', () => {
  const id = 'ab'.repeat(32);
  const folder = `items/gmail/2026/01/05/${id}/`;
  const other = `items/gmail/2026/01/05/${'cd'.repeat(32)}/`;
  const made = async () => {
    const a = new Account();
    await setup(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com']), person(a).s);
    a.did.length = 0;
    a.stored = { [`the-archive/${folder}item.json`]: 1, [`the-archive/${folder}files/1.png`]: 2, [`the-archive/${other}item.json`]: 1, [`the-index/text/${id}.json`]: 1 };
    return a;
  };
  it('shows what it found, asks, and deletes that item with its words and nothing else', async () => {
    const a = await made();
    const p = person(a, [folder.slice(0, -1), 'delete']);
    await deleteItem(readFlags([]), p.s);
    expect(p.text()).toContain(`${folder}\n  3 files, earlier versions counted too`);
    expect(a.did).toEqual([`drop the-index/text/${id}.json`, `drop the-archive/${folder}`]);
    expect(Object.keys(a.stored)).toEqual([`the-archive/${other}item.json`]);
    expect(p.said.at(-1)).toContain('Make the search new');
    await expect(deleteItem(readFlags([]), person(a, [folder]).s)).rejects.toThrow('There is nothing in the folder');
  });
  it('looks for the words of an item\'s pictures where the program keeps them', async () => {
    const asked: string[] = [];
    await readPictureTexts({ index: { read: async (key: string) => void asked.push(key) } } as never, id);
    expect(asked).toEqual([`text/${id}.json`]);
    const a = await made();
    await deleteItem(readFlags([]), person(a, [folder, 'delete']).s);
    expect(a.did).toContain(`drop the-index/${asked[0]}`);
  });
  it('names the journal report that an opened e-mail came in, and deletes it only when its folder is typed too', async () => {
    const opened = (report: unknown) => JSON.stringify({ id, extra: { reportedBy: 'journal@example.com', reportKeptIn: report } });
    const a = await made();
    a.texts[`the-archive/${folder}item.json`] = opened(other);
    const p = person(a, [folder, 'delete']);
    await deleteItem(readFlags([]), p.s);
    expect(p.text()).toContain(`  3 files, earlier versions counted too\n  This e-mail was opened out of a journal report. The report is an item of its own, with the same words:\n  ${other}\n  It stays. To delete it too, type no here, start again, and enter both folders.`);
    expect(p.text()).toContain('So is a journal report that was kept before the e-mail in it was opened. The page of that e-mail shows it as "Report kept in".');
    expect(Object.keys(a.stored)).toEqual([`the-archive/${other}item.json`]);
    // With both folders nothing stays, and nothing more is said.
    const b = await made();
    b.texts[`the-archive/${folder}item.json`] = opened(other.slice(0, -1));
    const both = person(b, [`${folder} ${other}`, 'delete']);
    await deleteItem(readFlags([]), both.s);
    expect(both.text()).not.toContain('It stays.');
    expect(Object.keys(b.stored)).toEqual([]);
    // What an item says is taken for a folder only in the form of one, and a file that nobody can read says nothing.
    for (const said of [opened('items/'), opened(`${other}../`), opened(`${other}\n  and more`), opened({ folder: other }), opened(undefined), '{', '']) {
      const c = await made();
      c.texts[`the-archive/${folder}item.json`] = said;
      const one = person(c, [folder, 'delete']);
      await deleteItem(readFlags([]), one.s);
      expect(one.text(), said).not.toContain('It stays.');
    }
  });
  it('deletes nothing without the word, and takes nothing but folders of single items', async () => {
    const a = await made();
    await expect(deleteItem(readFlags([]), person(a, [folder, 'yes']).s)).rejects.toThrow('Nothing was deleted.');
    for (const wrong of ['', 'items/', 'items/gmail/', 'items/gmail/2026/01/05/', `items/../${id}/`, `${folder}files/`, `${folder} items/gmail/`]) await expect(deleteItem(readFlags([]), person(a, [wrong, 'delete']).s)).rejects.toThrow('Nothing was deleted.');
    await expect(deleteItem(readFlags(['--yes']), person(a).s)).rejects.toThrow('always asks');
    await expect(deleteItem(readFlags(['--name', 'other', '--region', 'us-east-1']), person(a).s)).rejects.toThrow('There is no archive "other"');
    expect(a.did).toEqual([]);
  });
});

describe('the lock for the files of the archive', () => {
  const mine = ['--name', 'mine', '--region', 'us-east-1', '--email', 'me@example.com'];
  const made = async (a = new Account()) => {
    // Another person at another computer.
    rmSync(path.join(folder, 'home'), { recursive: true, force: true });
    await setup(readFlags(['--yes', ...mine]), person(a).s);
    a.did.length = 0;
    return a;
  };
  const locks = (a: Account) => a.did.filter((d) => d.startsWith('lock'));

  it('is off unless it is chosen, and nothing speaks of it', async () => {
    const a = new Account();
    const p = person(a);
    await setup(readFlags(['--yes', ...mine]), p.s);
    expect([locks(a), a.locks.size, /lock/i.test(p.text())]).toEqual([[], 0, false]);
  });
  it('is set only after the person typed it, says before that nothing takes it back, and comes after the new version of the program', async () => {
    for (const no of ['yes', 'lock', 'lock for 70 years', '']) {
      const a = new Account();
      const p = person(a, ['yes', no]);
      await expect(setup(readFlags([...mine, '--lock-years', '7']), p.s)).rejects.toThrow('Nothing was made.');
      expect([p.ran, locks(a)]).toEqual([[], []]);
    }
    const a = new Account();
    const p = person(a, ['yes', 'Lock for 7 years ']);
    const run = p.s.desk.run;
    p.s.desk.run = async (...x) => (expect(locks(a)).toEqual([]), run(...x));
    await setup(readFlags([...mine, '--lock-years', '7']), p.s);
    expect(p.text()).toMatch(/THE LOCK CAN'T BE UNDONE[\s\S]*not you, not the root user, not AWS[\s\S]*Only closing the whole AWS account/);
    // 7 years by the calendar can hold two leap days.
    expect(locks(a)).toEqual(['lock the-archive 2557']);
    expect(p.said.at(-1)).toContain('Every file that comes into the archive is locked for 7 years from the day it is stored.');
    expect(JSON.parse(a.parameters.get('/archive-suite/mine/choices')!)).toMatchObject({ lockYears: 7 });
  });
  it('is never set without a question', async () => {
    const a = new Account();
    await expect(setup(readFlags(['--yes', ...mine, '--lock-years', '7']), person(a).s)).rejects.toThrow('Start it without --yes');
    expect([a.stacks.size, locks(a)]).toEqual([0, []]);
  });
  it('stays through every later setup, which asks nothing about it', async () => {
    const a = new Account();
    await setup(readFlags([...mine, '--lock-years', '7']), person(a, ['yes', 'lock for 7 years']).s);
    a.did.length = 0;
    const p = person(a);
    await setup(readFlags(['--yes', ...mine]), p.s);
    expect(locks(a)).toEqual([]);
    expect(p.text()).toContain('a LOCK on every new file of the archive bucket for 7 years');
    expect(JSON.parse(a.parameters.get('/archive-suite/mine/choices')!)).toMatchObject({ lockYears: 7 });
    // Somebody made it longer in the S3 console: nothing makes it shorter again by itself.
    a.locks.set('the-archive', { strict: true, days: 3650 });
    const q = person(a);
    await setup(readFlags(['--yes', ...mine]), q.s);
    expect(locks(a)).toEqual([]);
    expect(q.text()).toContain('is locked for 10 years from the day it is stored.');
  });
  it('takes what is there already only after words of its own, last of all, and goes on where it broke off', async () => {
    const a = await made();
    a.waiting = { '': 21_000 };
    const no = person(a, ['yes', 'lock for 7 years', 'yes']);
    await setup(readFlags([...mine, '--lock-years', '7']), no.s);
    expect(locks(a)).toEqual(['lock the-archive 2557']);
    expect(no.text()).toContain('10,000 or more files already');
    // Whoever left them as they are hears it after every setup, until it is done.
    const later = person(a);
    await setup(readFlags(['--yes', ...mine]), later.s);
    for (const p of [no, later]) expect(p.said.at(-1)).toMatch(/Every file that comes into the archive is locked for 7 years.*\nFiles from before are not locked by it\. To lock them, too: put --lock-years 7/);

    a.did.length = 0;
    a.breaksOff = true;
    const broke = person(a, ['yes', 'Lock the old files']);
    await setup(readFlags([...mine, '--lock-years', '7']), broke.s);
    expect(broke.text()).toContain("THE LOCK CAN'T BE UNDONE. Each new file is locked for 7 years already");
    expect(broke.said.at(-1)).toContain('BROKE OFF (SlowDown)');
    // The page and the sign-in are in their places by then.
    expect(a.did.at(-1)).toBe('lock what is in the-archive 2557 from the beginning');
    expect(broke.text().indexOf('https://made-up.example.net')).toBeGreaterThan(0);
    const again = person(a);
    await setup(readFlags(['--yes', ...mine]), again.s);
    expect(again.said.at(-1)).toContain('Files from before are not all locked by it');

    a.did.length = 0;
    a.breaksOff = false;
    const yes = person(a, ['yes', 'lock the old files']);
    await setup(readFlags([...mine, '--lock-years', '7']), yes.s);
    expect(yes.text()).toContain('and locking them broke off the last time');
    expect(locks(a)).toEqual(['lock what is in the-archive 2557 from items/m v1']);
    expect(yes.said.filter((x) => /^ {2}[\d,]+ files$/.test(x))).toEqual(['  10,000 files', '  21,000 files']);
    expect(yes.said.at(-1)).toContain('20,999 are locked now, earlier versions counted too; for 1 older ones the time is over already.');
    // Done: nothing is asked and nothing is said any more.
    const done = person(a, ['yes']);
    await setup(readFlags([...mine, '--lock-years', '7']), done.s);
    expect(done.said.at(-1)).toBe('\nEvery file that comes into the archive is locked for 7 years from the day it is stored.');
    // A longer lock is another one, and so is one after a time without: what came in between isn't locked.
    await setup(readFlags([...mine, '--lock-years', '10']), person(a, ['yes', 'lock for 10 years', '']).s);
    expect(locks(a).at(-1)).toBe('lock the-archive 3653');
    await setup(readFlags(['--yes', ...mine, '--lock-years', 'none']), person(a).s);
    const back = person(a, ['yes', 'lock for 10 years', '']);
    await setup(readFlags([...mine, '--lock-years', '10']), back.s);
    expect(back.said.at(-1)).toContain('Files from before are not locked by it');
  });
  it('names a file that AWS refuses to lock, and does all the rest', async () => {
    const a = await made();
    a.waiting = { '': 3 };
    a.refused = 1;
    const p = person(a, ['yes', 'lock for 7 years', 'lock the old files']);
    await setup(readFlags([...mine, '--lock-years', '7']), p.s);
    expect(p.said.at(-1)).toContain('1 COULD NOT BE LOCKED, for example items/x: AccessDenied');
    const later = person(a);
    await setup(readFlags(['--yes', ...mine]), later.s);
    expect(later.said.at(-1)).toContain('Files from before are not all locked by it');
  });
  it('says so when files came in before the lock was set, and when a bucket was locked by somebody else', async () => {
    const a = await made();
    const p = person(a, ['yes', 'lock for 7 years']);
    const run = p.s.desk.run;
    p.s.desk.run = async (...x) => ((a.waiting = { '': 2 }), run(...x));
    await setup(readFlags([...mine, '--lock-years', '7']), p.s);
    expect(p.said.at(-1)).toContain('Files from before are not locked by it');
    const b = await made();
    b.locks.set('the-archive', { strict: true, days: 2555 });
    const q = person(b);
    await setup(readFlags(['--yes', ...mine]), q.s);
    expect(q.said.at(-1)).toMatch(/locked for 7 years.*\nFiles from before may not be locked\./);
  });
  it('is asked for again when a setup broke off between the program and the lock', async () => {
    const a = new Account();
    const p = person(a, ['yes', 'lock for 7 years']);
    p.fail('after Storage');
    await expect(setup(readFlags([...mine, '--lock-years', '7']), p.s)).rejects.toThrow('didn\'t work');
    expect(locks(a)).toEqual([]);
    await expect(setup(readFlags(['--yes', ...mine]), person(a).s)).rejects.toThrow('Start it without --yes');
    await setup(readFlags(mine), person(a, ['yes', 'lock for 7 years']).s);
    expect(locks(a)).toEqual(['lock the-archive 2557']);
    // The same for an archive that was there before, whose own notes know nothing of the lock yet.
    const b = await made();
    const q = person(b, ['yes', 'lock for 7 years']);
    q.s.desk.run = async () => 1;
    await expect(setup(readFlags([...mine, '--lock-years', '7']), q.s)).rejects.toThrow('didn\'t work');
    await setup(readFlags(mine), person(b, ['yes', 'lock for 7 years']).s);
    expect(locks(b)).toEqual(['lock the-archive 2557']);
  });
  it('believes only the bucket itself that it is locked', async () => {
    const a = new Account();
    a.setLock = async () => undefined;
    let waited = 0;
    await expect(setup(readFlags([...mine, '--lock-years', '7']), { ...person(a, ['yes', 'lock for 7 years']).s, wait: async (ms) => void (waited += ms) })).rejects.toThrow('doesn\'t say that the bucket the-archive locks');
    // S3 can take a moment until it says so.
    expect(waited).toBe(30_000);
  });
  it('tells when somebody made it shorter or weaker, keeps the choice, and changes nothing by itself', async () => {
    const a = new Account();
    await setup(readFlags([...mine, '--lock-years', '7']), person(a, ['yes', 'lock for 7 years']).s);
    a.did.length = 0;
    for (const [lock, words] of [[{ strict: true, days: 1 }, 'for 1 day. Somebody'], [{ strict: false, days: 2557 }, '(governance mode). Somebody']] as Array<[Lock, string]>) {
      a.locks.set('the-archive', lock);
      const p = person(a);
      await setup(readFlags(['--yes', ...mine]), p.s);
      expect(p.text()).toMatch(/you chose 7 years, and the bucket now locks new files for/);
      expect(p.text()).toContain(words);
      expect(locks(a)).toEqual([]);
    }
    const p = person(a, ['yes', 'lock for 7 years', '']);
    await setup(readFlags([...mine, '--lock-years', '7']), p.s);
    expect(a.locks.get('the-archive')).toEqual({ strict: true, days: 2557 });
  });
  it('is refused with two answers, or beside a new sign-in', async () => {
    expect(() => readFlags(['--lock-years', '7', '--lock-years', 'none'])).toThrow('twice');
    const a = await made();
    await expect(setup(readFlags(['--new-sign-in', '--name', 'mine', '--lock-years', '7']), person(a).s)).rejects.toThrow('without --new-sign-in');
    expect(a.did).toEqual([]);
  });
  it('ends for new files only, and a weaker lock of somebody else is named as what it is', async () => {
    const a = await made();
    a.locks.set('the-archive', { strict: false, days: 365 });
    const p = person(a, ['yes', 'lock for 1 year']);
    await setup(readFlags([...mine, '--lock-years', '1']), p.s);
    expect(p.text()).toContain('Before: 1 year, but so that an administrator can get around it (governance mode)');
    expect(locks(a)).toEqual(['lock the-archive 366']);
    a.did.length = 0;
    const off = person(a);
    await setup(readFlags(['--yes', ...mine, '--lock-years', 'none']), off.s);
    expect(locks(a)).toEqual(['lock the-archive 0']);
    expect(off.text()).toContain('What is locked stays locked until its time ends.');
    expect(JSON.parse(a.parameters.get('/archive-suite/mine/choices')!)).not.toHaveProperty('lockYears');
  });
  it('takes whole years from 1 to 30', () => {
    for (const wrong of ['0', '31', '7.5', '-7', 'seven', '70']) expect(wrongOptions({ name: 'mine', region: 'us-east-1', email: 'me@example.com', ...readFlags([`--lock-years=${wrong}`]).given }), wrong).toHaveLength(1);
    for (const right of ['1', '7', '30']) expect(wrongOptions({ name: 'mine', region: 'us-east-1', email: 'me@example.com', ...readFlags(['--lock-years', right]).given }), right).toEqual([]);
    for (let years = 1; years <= 30; years++) for (let from = 2023; from < 2031; from++) expect(daysOf(years)).toBeGreaterThanOrEqual((Date.UTC(from + years, 1, 28) - Date.UTC(from, 1, 28)) / 86_400_000);
  });
  it('keeps an item from being deleted, and a removal says what stays locked', async () => {
    const a = await made();
    const folder = `items/gmail/2026/01/05/${'ab'.repeat(32)}/`;
    a.stored = { [`the-archive/${folder}item.json`]: 1, [`the-index/text/${'ab'.repeat(32)}.json`]: 1 };
    a.until.set(`the-archive/${folder}`, new Date('2033-12-30T01:00:00Z'));
    await expect(deleteItem(readFlags([]), person(a, [folder, 'delete']).s)).rejects.toThrow('is locked until December 30, 2033. Nobody can delete it before. Nothing was deleted.');
    expect(a.did).toEqual([]);
    a.locks.set('the-archive', { strict: true, days: 2557 });
    const p = person(a);
    await remove(readFlags(['--yes', '--name', 'mine', '--region', 'us-east-1']), p.s);
    expect(p.text()).toContain('Files stored since the lock was set are locked, each for 7 years from its day.');
    expect(p.said.at(-1)).toContain('If files are locked there, AWS deletes them only when their time is over.');
  });
});

describe('a command that must not reach AWS', () => {
  it('finds no sign-in, and still knows where CDK keeps its notes', () => {
    const env = withoutAws({ PATH: '/bin', AWS_PROFILE: 'work', AWS_ACCESS_KEY_ID: 'x', aws_session_token: 'x', AWS_WEB_IDENTITY_TOKEN_FILE: '/x', CDK_DEFAULT_ACCOUNT: '111111111111', CDK_HOME: '/tmp/cdk-home' });
    expect(env.PATH).toBe('/bin');
    expect(env.CDK_HOME).toBe('/tmp/cdk-home');
    for (const gone of ['AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'aws_session_token', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'CDK_DEFAULT_ACCOUNT']) expect(env[gone], gone).toBeUndefined();
    expect(env.AWS_EC2_METADATA_DISABLED).toBe('true');
    expect(existsSync(env.AWS_CONFIG_FILE ?? '')).toBe(false);
    expect(existsSync(env.AWS_SHARED_CREDENTIALS_FILE ?? '')).toBe(false);
  });
});
