/** The terminal of the person. */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { AwsCloud, type Cloud } from './cloud.js';
import { Answers, readFlags, type Flags } from './flags.js';
import { Stop, type Desk, type Setting } from './steps.js';

const root = path.join(import.meta.dirname, '../..');
const cdk = () => path.join(path.dirname(createRequire(import.meta.url).resolve('aws-cdk/package.json')), 'bin/cdk');

/** For a rehearsal: what stands in the place of AWS and of the CDK command. */
export interface StandIn {
  cloud(region: string): Cloud;
  cdk(args: readonly string[], env: Readonly<Record<string, string>>): Promise<number>;
  /** A folder with a page, for a copy of the program that has none yet. */
  readonly web?: string;
}

const deskFor = (standIn?: StandIn): Desk => ({
  say: (text) => console.log(text),
  ask: async (question) => {
    const r = createInterface({ input: process.stdin, output: process.stdout });
    // The input can end, for example when the window is closed: that is a no.
    try {
      return await new Promise<string>((ok, no) => {
        r.once('close', () => no(new Stop('Stopped. Nothing more was done.')));
        r.question(question).then(ok, no);
      });
    } finally {
      r.close();
    }
  },
  run: (command, args, env) => {
    if (command === 'cdk' && standIn) return standIn.cdk(args, env);
    return new Promise((ok) => {
      const line = command === 'cdk' ? [cdk(), ...args] : [path.join(root, 'scripts/setup-build.mjs')];
      spawn(process.execPath, line, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } }).once('close', (code) => ok(code ?? 1));
    });
  },
});

export async function main(what: (flags: Flags, s: Setting) => Promise<void>, standIn?: StandIn, args: readonly string[] = process.argv.slice(2)): Promise<void> {
  try {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 13)) throw new Stop(`Node.js ${process.versions.node} is too old. This needs 22.13 or newer.`);
    let flags: Flags;
    try {
      flags = readFlags(args);
    } catch (err) {
      throw new Stop((err as Error).message);
    }
    await what(flags, { desk: deskFor(standIn), answers: new Answers(), cloud: standIn ? standIn.cloud : (region) => new AwsCloud(region), web: standIn?.web ?? path.join(root, 'dist/web'), region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION });
  } catch (err) {
    console.error(`\n${err instanceof Stop ? err.message : `This didn't work: ${(err as Error).message}\nStart the same command again: it goes on where it stopped.`}`);
    process.exitCode = 1;
  }
}
