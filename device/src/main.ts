/**
 * Archive Suite Helper: the one program behind the background job, the set-up page and the installer.
 *
 *   run        one look at Apple's messages; what is new goes to the archive (the background job calls this)
 *   open       shows the set-up and status page in the browser
 *   install    sets up the background job for this user
 *   remove     takes away the background job, the kept secrets and the helper's notes
 *   status     prints what the helper knows, without any secret
 *   connect    takes the line of the archive from the input, as the page does; "--to <address>" says that the address
 *              in the line was read and is the person's own archive, "--no-job" leaves the background job as it is
 *   password   takes the backup password for one iPhone from the input, as the page does
 *   set        "folders <folder>" or "database <file>": where to look, if not where Apple puts things
 *   notice     shows one notice on the screen, to try that out
 *   stop       ends every part of the helper that runs now (the installer calls this before it replaces the files)
 *   installed  the installer calls this when the files are in place: a connected computer gets its background job back
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { backups, chosen, connect, connectionOf, helperParts, isRunning, keptOf, openHelper, run, setPassword, statusOf, type Helper } from './helper.js';
import { readLine, Sorry } from './line.js';
import { faultOf } from './log.js';
import { removeDoor, startPage, writeDoor } from './page.js';
import { NAME, removeOwn, VERSION } from './places.js';

const input = async (): Promise<string> => {
  const parts: Buffer[] = [];
  for await (const p of process.stdin as AsyncIterable<Buffer>) parts.push(p);
  return Buffer.concat(parts).toString('utf8').trim();
};
const say = (text: string) => process.stdout.write(`${text}\n`);

async function main(args: readonly string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'version' || command === '--version') {
    say(VERSION);
    return 0;
  }
  if (!command || !['run', 'open', 'install', 'remove', 'status', 'connect', 'password', 'set', 'notice', 'stop', 'installed'].includes(command)) {
    say(`${NAME} ${VERSION}\nUse one of: run, open, install, remove, status, connect, password, set, notice`);
    return command ? 2 : 0;
  }
  const parts = helperParts();
  // These two need none of the helper's notes, and have to work also when the notes can't be opened: the installer
  // calls the one before it replaces the files, and the other takes the helper away.
  if (command === 'stop') {
    await parts.background.stopOthers();
    return 0;
  }
  if (command === 'remove') {
    await parts.background.remove().catch((err: unknown) => parts.log('job-not-removed', faultOf(err)));
    await parts.background.stopOthers().catch(() => undefined);
    await parts.secrets.clear().catch(() => undefined);
    // Only what the helper wrote itself. The folder goes only if nothing else is in it.
    if (!rest.includes('--keep-notes')) removeOwn(parts.places);
    return 0;
  }
  let h: Helper;
  try {
    // Notes that are damaged are moved aside here, and new ones begun.
    h = openHelper(parts);
  } catch (err) {
    parts.log('notes-not-opened', faultOf(err));
    process.stderr.write('The helper can\'t open its notes. Restart this computer and try again. If it stays so, remove Archive Suite Helper and install it again.\n');
    return 1;
  }
  let closed = false;
  const close = () => {
    if (!closed) h.state.close();
    closed = true;
  };
  try {
    switch (command) {
      case 'run': {
        await run(h);
        return 0;
      }
      case 'open': {
        const page = await startPage(h);
        if (rest.includes('--no-browser')) say(page.address);
        else {
          // The browser gets the name of a file, and finds the address in it: see writeDoor.
          writeDoor(h.places.door, page.address);
          h.background.open(h.places.door);
          void page.opened.then(() => removeDoor(h.places.door, page.address));
        }
        for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => page.close());
        await page.closed;
        removeDoor(h.places.door, page.address);
        return 0;
      }
      case 'install': {
        await h.background.install();
        h.state.set('jobFailed', undefined);
        h.log('job-made');
        return 0;
      }
      case 'installed': {
        if (connectionOf(h)) await h.background.install();
        h.log('installed');
        return 0;
      }
      case 'notice': {
        return (await h.background.notify(rest.join(' ') || 'This is how the helper tells you when something needs you.')) ? 0 : 1;
      }
      case 'status': {
        const all = h.platform === 'darwin' ? [] : backups(h);
        const mine = new Set(chosen(h, all).map((b) => b.id));
        say(
          JSON.stringify(
            {
              version: VERSION,
              connection: connectionOf(h) ?? null,
              background: await h.background.there().catch(() => false),
              running: isRunning(h),
              status: statusOf(h) ?? null,
              kept: keptOf(h),
              backups: all.map((b) => ({ id: b.id, name: b.name, date: b.date?.toISOString(), encrypted: b.encrypted, finished: b.finished, chosen: mine.has(b.id) })),
            },
            null,
            1,
          ),
        );
        return 0;
      }
      case 'connect': {
        // The line holds the key. It comes through the input only: what a command is given with can be read by others.
        const to = rest.includes('--to') ? rest[rest.indexOf('--to') + 1] : undefined;
        if (rest.some((word, i) => word !== '--no-job' && word !== '--to' && rest[i - 1] !== '--to')) throw new Sorry('Give the line through the input, not as a part of the command. Use "connect", "connect --to <address>" or "connect --no-job".');
        const line = await input();
        const c = readLine(line);
        // Messages go only to an address that the person has read and said yes to.
        if (connectionOf(h)?.address !== c.address && to !== c.address) {
          say(`This line leads to the archive at ${c.address}\nIf that is your archive, give the command once more and add: --to ${c.address}`);
          return 3;
        }
        const r = await connect(h, line);
        if (!rest.includes('--no-job') && !(await h.background.there().catch(() => false))) {
          try {
            await h.background.install();
            h.state.set('jobFailed', undefined);
          } catch (err) {
            h.state.set('jobFailed', true);
            h.log('job-not-made', faultOf(err));
            throw new Sorry(`Connected with ${r.address}, but the background job could not be set up. Open Archive Suite Helper and press "Start it again".`);
          }
        }
        say(`Connected with ${r.address}`);
        return 0;
      }
      case 'password': {
        await setPassword(h, rest[0] ?? '', await input());
        say('The password fits and is kept.');
        return 0;
      }
      case 'set': {
        const [name, value] = rest;
        if (name !== 'folders' && name !== 'database') throw new Sorry('Use "set folders <folder>" or "set database <file>". Without a folder or file, the usual place is used again.');
        if (value && !existsSync(value)) throw new Sorry('There is no such folder or file on this computer.');
        if (value && name === 'folders' && !statSync(value).isDirectory()) throw new Sorry('This is not a folder.');
        h.state.set(name, value ? (name === 'folders' ? [path.resolve(value)] : path.resolve(value)) : undefined);
        return 0;
      }
    }
    return 2;
  } catch (err) {
    if (err instanceof Sorry) {
      process.stderr.write(`${err.message}\n`);
      return 1;
    }
    h.log('command-failed', { command, ...faultOf(err) });
    process.stderr.write('Something went wrong inside the helper.\n');
    return 1;
  } finally {
    close();
  }
}

process.exitCode = await main(process.argv.slice(2));
