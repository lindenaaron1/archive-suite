/**
 * A made-up AWS account for a rehearsal of the setup and the removal: `npm run setup:try`, `npm run remove:try`.
 * It answers the few questions the setup asks, and remembers in one file of the temporary folder what was "made".
 * Nothing here knows the way to AWS.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Subscriber } from '../../core/store/aws-notices.js';
import type { BucketLook, Cloud, Person } from './cloud.js';
import { names, PARTS, type Options } from './options.js';

interface State {
  bootstrap?: number;
  /** The set that is active, and all sets with the names of their rules. */
  mailRules?: string;
  ruleSets?: Record<string, string[]>;
  stacks: Record<string, Record<string, string>>;
  /** Buckets that are there, with the number of files put into them. */
  buckets: Record<string, number>;
  /** For so many days each new file of these buckets is locked. */
  locks?: Record<string, number>;
  parameters?: Record<string, string>;
  budgets?: Record<string, { dollars: number; emails: string[] }>;
  people?: Person[];
  notices?: Subscriber[];
}

const newPerson = (email: string): Person => ({ id: `made-up-${email}`, name: email, email, waits: true });

export const MADE_UP_ACCOUNT = '000000000000';

export class MadeUpAws {
  private readonly file: string;
  constructor(folder = process.env.ARCHIVE_SUITE_TRY_FOLDER ?? path.join(tmpdir(), 'archive-suite-try')) {
    mkdirSync(folder, { recursive: true });
    this.file = path.join(folder, 'made-up-account.json');
  }
  private read(): State {
    return existsSync(this.file) ? (JSON.parse(readFileSync(this.file, 'utf8')) as State) : { stacks: {}, buckets: {} };
  }
  private change(f: (s: State) => void): void {
    const s = this.read();
    f(s);
    writeFileSync(this.file, `${JSON.stringify(s, null, 2)}\n`);
  }

  /** What `cdk bootstrap` and `cdk deploy` leave behind. */
  bootstrapped(): void {
    this.change((s) => void (s.bootstrap = 30));
  }
  deployed(o: Options): void {
    const n = names(o);
    const bucket = (part: string) => `archive-suite-${o.name}-${part}-made-up`;
    const outputs: Record<(typeof PARTS)[number], Record<string, string>> = {
      Storage: { ArchiveBucket: o.archiveBucket ?? bucket('archive'), ArchiveBucketFrom: o.archiveBucket ? 'an earlier setup' : 'this setup', IntakeBucket: bucket('intake'), IndexBucket: bucket('index'), TableName: `archive-suite-${o.name}-table-made-up` },
      Core: { UserPoolId: `${o.region}_madeUp000`, ClientId: 'made-up-client-0000', NoticesTopic: `arn:aws:sns:${o.region}:${MADE_UP_ACCOUNT}:made-up-notices` },
      Capture: {},
      Intake: {
        ...(o.mailDomain
          ? {
              MailRuleSet: o.mailRuleSet ?? n.mailRules,
              MailRecords: [`${o.mailDomain} MX 10 inbound-smtp.${o.region}.amazonaws.com`, ...(o.mailDomainThere ? [] : [1, 2, 3].map((i) => `made-up-${i}._domainkey.${o.mailDomain} CNAME made-up-${i}.dkim.amazonses.com`))].join('\n'),
            }
          : {}),
        ...(o.sftp?.length ? { SftpAddress: `s-madeup000.server.transfer.${o.region}.amazonaws.com` } : {}),
      },
      Api: {},
      Web: { PageAddress: 'https://made-up.example.net', PagesBucket: bucket('pages') },
    };
    this.change((s) => {
      (s.parameters ??= {})[n.choices] = JSON.stringify(o);
      const owner = (s.people ?? []).filter((p) => p.email === o.email);
      s.people = owner.length ? owner : [newPerson(o.email)];
      if (!owner.length) s.notices = [{ email: o.email, state: 'waits' }];
      const sets = (s.ruleSets ??= {});
      for (const set of Object.keys(sets)) sets[set] = sets[set].filter((r) => r !== n.mailRule);
      if (o.mailDomain) (sets[outputs.Intake.MailRuleSet] ??= []).push(n.mailRule);
      if (outputs.Intake.MailRuleSet !== n.mailRules) delete sets[n.mailRules];
      for (const p of PARTS) s.stacks[n.stack(p)] = outputs[p];
      for (const b of [outputs.Storage.ArchiveBucket, outputs.Storage.IntakeBucket, outputs.Storage.IndexBucket, outputs.Web.PagesBucket]) s.buckets[b] ??= 0;
    });
  }
  /** How many files the page was made of when it was put in its place. */
  filesIn(bucket: string): number {
    return this.read().buckets[bucket] ?? 0;
  }

  cloud(region: string): Cloud {
    const has = (bucket: string): void => {
      if (this.read().buckets[bucket] === undefined) throw new Error(`The made-up account has no bucket ${bucket}.`);
    };
    return {
      whoAmI: async () => ({ account: MADE_UP_ACCOUNT, arn: `arn:aws:sts::${MADE_UP_ACCOUNT}:assumed-role/made-up/rehearsal` }),
      bucket: async (name): Promise<BucketLook | undefined> => (this.read().buckets[name] === undefined ? undefined : { region, versioned: true, cors: true, closed: true, deleting: [], ownKey: false, tlsOnly: true }),
      bootstrap: async () => this.read().bootstrap,
      outputs: async (stack) => this.read().stacks[stack],
      deleteStack: async (stack) => {
        this.change((s) => {
          const o = s.stacks[stack] ?? {};
          // The archive bucket stays, as in AWS; the other buckets go with their stack.
          for (const [k, b] of Object.entries(o)) if (/Bucket$/.test(k) && k !== 'ArchiveBucket') delete s.buckets[b];
          delete s.stacks[stack];
          const name = /^ArchiveSuite-(.+)-(\w+)$/.exec(stack);
          if (name?.[2] === 'Storage') delete s.parameters?.[names({ name: name[1] }).choices];
          if (name?.[2] === 'Intake') delete s.ruleSets?.[names({ name: name[1] }).mailRules];
        });
      },
      activeMailRules: async () => this.read().mailRules,
      setActiveMailRules: async (name) => this.change((s) => void (name ? (s.mailRules = name) : delete s.mailRules)),
      mailRules: async (set) => this.read().ruleSets?.[set],
      dropMailRules: async (set) => this.change((s) => void delete s.ruleSets?.[set]),
      mailDomain: async () => false,
      parameter: async (name) => this.read().parameters?.[name],
      saveParameter: async (name, value) => this.change((s) => void ((s.parameters ??= {})[name] = value)),
      dropParameter: async (name) => this.change((s) => void delete s.parameters?.[name]),
      concurrency: async () => 1000,
      budget: async (_account, name) => this.read().budgets?.[name],
      setBudget: async (_account, name, dollars, email) => this.change((s) => void (dollars ? ((s.budgets ??= {})[name] = { dollars, emails: [email] }) : delete s.budgets?.[name])),
      subscribers: async () => this.read().notices ?? [],
      subscribe: async (_topic, email) => this.change((s) => void (s.notices = [...(s.notices ?? []).filter((x) => x.email !== email), { email, state: 'waits' }])),
      unsubscribe: async (arn) => this.change((s) => void (s.notices = (s.notices ?? []).filter((x) => x.arn !== arn))),
      upload: async (bucket, key, data, type) => {
        has(bucket);
        if (!key || !type || !data.length) throw new Error(`The made-up account was handed a file without a name, a type or content: ${key}`);
        this.change((s) => void (s.buckets[bucket] += 1));
      },
      count: async (bucket) => (has(bucket), 0),
      empty: async (bucket) => {
        has(bucket);
        this.change((s) => void (s.buckets[bucket] = 0));
      },
      lock: async (bucket) => (this.read().locks?.[bucket] ? { strict: true, days: this.read().locks![bucket] } : undefined),
      setLock: async (bucket, days) => {
        has(bucket);
        this.change((s) => void ((s.locks ??= {})[bucket] = days));
      },
      lockOld: async (bucket) => (has(bucket), { locked: 0, over: 0, refused: 0 }),
      lockedUntil: async () => undefined,
      read: async (bucket) => (has(bucket), undefined),
      versions: async (bucket) => (has(bucket), 2),
      dropVersions: async (bucket) => has(bucket),
      saveOwner: async () => undefined,
      unprotect: async () => undefined,
      secrets: async () => 0,
      removeSecrets: async () => 0,
      people: async () => this.read().people ?? [],
      dropPerson: async (_pool, name) => this.change((s) => void (s.people = (s.people ?? []).filter((p) => p.name !== name))),
      newSignIn: async (_pool, email) => this.change((s) => void (s.people = [...(s.people ?? []).filter((p) => p.email !== email), newPerson(email)])),
    };
  }
}
