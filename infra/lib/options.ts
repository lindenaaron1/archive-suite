/** What a person decides about their archive. Asked for by `npm run setup`; no account number is ever kept here. */
export interface SftpUser {
  readonly name: string;
  /** The connection whose folder this user may write to. */
  readonly connection: string;
  /** "ssh-ed25519 AAAA..." */
  readonly publicKey: string;
}

export interface Options {
  /** Short name; part of every name in the account, so that two archives can stand side by side. */
  readonly name: string;
  readonly region: string;
  /** Where notices go; also the name for signing in. */
  readonly email: string;
  /** An archive bucket from an earlier setup that is to be used again. */
  readonly archiveBucket?: string;
  /** A domain of the owner for journal e-mail. */
  readonly mailDomain?: string;
  /** The account's active set of receiving rules, if there is one already. */
  readonly mailRuleSet?: string;
  /** Amazon SES knew the mail domain before this archive was set up. Then the domain isn't made, and isn't taken away with it. */
  readonly mailDomainThere?: boolean;
  /** A notice when the AWS account costs more dollars than this in a month. 0: none. */
  readonly budget?: number;
  /** Every file that comes into the archive is locked for so many years: S3 Object Lock in compliance mode. */
  readonly lockYears?: number;
  /** An SFTP server of its own. AWS bills it by the hour. */
  readonly sftp?: readonly SftpUser[];
}

/** The notice about costs, if the person names no other amount. */
export const BUDGET = 25;

/** Nobody can end a lock before its time, so a slip of the finger must not make it a hundred years. */
const MOST_YEARS = 30;
/** At least so many years by the calendar, with the leap days they can have. */
export const daysOf = (years: number): number => Math.ceil(years * 365.25);

const NAME = /^[a-z][a-z0-9-]{0,18}[a-z0-9]$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

/**
 * The regions in which AWS takes in e-mail: the table "Email Receiving endpoints" of Amazon SES, read on December 27, 2026,
 * https://docs.aws.amazon.com/general/latest/gr/ses.html#ses_inbound_endpoints
 */
export const MAIL_REGIONS: readonly string[] = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'af-south-1', 'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3', 'ap-south-1', 'ap-southeast-1', 'ap-southeast-2',
  'ap-southeast-3', 'ca-central-1', 'eu-central-1', 'eu-north-1', 'eu-south-1', 'eu-west-1', 'eu-west-2', 'eu-west-3', 'il-central-1', 'me-south-1', 'sa-east-1',
];

/**
 * The choices are kept in one parameter of the account, and AWS takes at most 8,192 bytes in it. So much is left for what the
 * person chooses; the rest is for the three choices that the setup adds by itself.
 */
const ROOM = 8000;
const bytes = (o: Options) => Buffer.byteLength(JSON.stringify({ ...o, budget: undefined, mailRuleSet: undefined, mailDomainThere: undefined }));

/** A sentence for each thing that can't be right. */
export function wrongOptions(o: Options): string[] {
  const wrong: string[] = [];
  if (!NAME.test(o.name)) wrong.push('The short name has 2 to 20 small letters, digits and hyphens, and starts with a letter.');
  const region = /^[a-z]{2}(-[a-z]+)+-\d$/.test(o.region);
  if (!region) wrong.push('The region is written like us-east-1 or eu-central-1.');
  if (!EMAIL.test(o.email) || o.email.length > 128) wrong.push('This is not an e-mail address.');
  if (o.archiveBucket !== undefined && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(o.archiveBucket)) wrong.push('This is not the name of a bucket.');
  if (o.mailDomain !== undefined && !DOMAIN.test(o.mailDomain)) wrong.push('The mail domain is written like archive.example.com.');
  if (o.mailDomain !== undefined && region && !MAIL_REGIONS.includes(o.region)) wrong.push(`AWS can't receive e-mail in ${o.region}. Leave --mail-domain out, or set the archive up in one of these regions: ${MAIL_REGIONS.join(', ')}.`);
  if (o.budget !== undefined && !(Number.isFinite(o.budget) && (o.budget === 0 || (o.budget >= 1 && o.budget <= 1_000_000)))) wrong.push('--budget is a number of dollars a month, 1 or more, or "none".');
  if (o.lockYears !== undefined && !(Number.isInteger(o.lockYears) && o.lockYears >= 1 && o.lockYears <= MOST_YEARS)) wrong.push(`--lock-years is a whole number of years from 1 to ${MOST_YEARS}, or "none".`);
  for (const u of o.sftp ?? []) {
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_@.-]{2,99}$/.test(u.name)) wrong.push(`"${u.name}" can't be the name of an SFTP user.`);
    if (!/^[a-z0-9]{10}$/.test(u.connection)) wrong.push(`"${u.connection}" is not the id of a connection. The page shows it with the connection's S3 folder.`);
    if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+) [A-Za-z0-9+/=]+/.test(u.publicKey)) wrong.push(`The key of "${u.name}" is not a public SSH key.`);
  }
  if (o.sftp?.length && bytes(o) > ROOM) {
    let most = o.sftp.length;
    while (most && bytes({ ...o, sftp: o.sftp.slice(0, most) }) > ROOM) most -= 1;
    wrong.push(`These are too many SFTP users: with keys as long as these at most ${most} fit. A key of the kind ssh-ed25519 is much shorter than an RSA key, so more of them fit.`);
  }
  return wrong;
}

export const names = (o: Pick<Options, 'name'>) => ({
  stack: (part: string) => `ArchiveSuite-${o.name}-${part}`,
  /** Start of every function's name. */
  functions: `archive-suite-${o.name}-`,
  secrets: `archive-suite/${o.name}/`,
  address: `/archive-suite/${o.name}/address`,
  /** The number of the page's distribution in CloudFront. */
  site: `/archive-suite/${o.name}/site`,
  /** The choices of the last setup, kept in the account itself: the home folder of CloudShell doesn't last. */
  choices: `/archive-suite/${o.name}/choices`,
  /** Whether the files from before the lock are locked too, and how far that went. */
  lockOld: `/archive-suite/${o.name}/lock-old`,
  /** Who may sign in to the page: the number of the one user, written by the setup. */
  owner: `/archive-suite/${o.name}/owner`,
  /** The set of mail rules of its own, and the one rule in it. */
  mailRules: `archive-suite-${o.name}-mail`,
  mailRule: `archive-suite-${o.name}-journal`,
});
export const PARTS = ['Storage', 'Core', 'Capture', 'Intake', 'Api', 'Web'] as const;
