/**
 * What the helper asks of a Mac: a job of this user that launchd starts every few minutes and at sign-in, a notice on
 * the screen, the person's browser, and the pane of System Settings where Full Disk Access is given.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JOB, NAME, type Places } from './places.js';

const run = (program: string, args: readonly string[]): Promise<{ code: number; out: string }> =>
  new Promise((done) => execFile(program, [...args], { timeout: 60_000, encoding: 'utf8' }, (err, out) => done({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0, out: String(out) })));

const xml = (s: string): string => s.replace(/[<>&]/g, (c) => `&#${c.charCodeAt(0)};`);
export const agentFile = (home = os.homedir()): string => path.join(home, 'Library', 'LaunchAgents', `${JOB}.plist`);

/** The job: one run every `seconds` and at sign-in, with low priority, never two at once (launchd sees to that). */
export function agentPlist(p: Pick<Places, 'node' | 'script' | 'program'>, seconds: number): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${JOB}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(p.node)}</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>${xml(p.script)}</string>
    <string>run</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(p.program)}</string>
  <key>StartInterval</key><integer>${seconds}</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict>
</plist>
`;
}

/** Out of the lines of `ps -o pid=,comm=`, the numbers of the programs whose file is this one. */
export function ownPrograms(lines: string, program: string): number[] {
  const out: number[] = [];
  for (const line of lines.split('\n')) {
    const m = /^\s*(\d+)\s+(.*?)\s*$/.exec(line);
    if (m && m[2] === program) out.push(Number(m[1]));
  }
  return out;
}

export const mac = (p: Places) => {
  const user = `gui/${process.getuid?.() ?? 501}`;
  return {
    async install(seconds = 300): Promise<void> {
      const file = agentFile();
      mkdirSync(path.dirname(file), { recursive: true });
      await run('/bin/launchctl', ['bootout', `${user}/${JOB}`]);
      writeFileSync(file, agentPlist(p, seconds), { mode: 0o644 });
      const r = await run('/bin/launchctl', ['bootstrap', user, file]);
      if (r.code !== 0) throw new Error('The background job could not be started.');
    },
    async remove(): Promise<void> {
      await run('/bin/launchctl', ['bootout', `${user}/${JOB}`]);
      rmSync(agentFile(), { force: true });
    },
    there: async (): Promise<boolean> => existsSync(agentFile()) && (await run('/bin/launchctl', ['print', `${user}/${JOB}`])).code === 0,
    /** Starts a run now, as launchd would: only so does the run have the rights that were given to the helper. */
    async runNow(): Promise<void> {
      await run('/bin/launchctl', ['kickstart', `${user}/${JOB}`]);
    },
    async notify(text: string): Promise<boolean> {
      // The words are handed over as a value of their own, not as a part of the script. A good answer says only that
      // the system took the notice. Whether it shows one is the person's own setting, which no program can read.
      return (await run('/usr/bin/osascript', ['-e', 'on run argv', '-e', `display notification (item 1 of argv) with title "${NAME}"`, '-e', 'end run', text.slice(0, 300)])).code === 0;
    },
    /** Opens a page in the person's own browser: a file of the helper that leads there. */
    open(file: string): void {
      spawn('/usr/bin/open', [file], { detached: true, stdio: 'ignore' }).unref();
    },
    start(command: string): void {
      spawn(p.node, ['--disable-warning=ExperimentalWarning', p.script, command], { detached: true, stdio: 'ignore' }).unref();
    },
    /**
     * Ends every other part of the helper that still runs. Only a program that is the helper's own copy of Node.js and
     * was started with the helper's own script is ended. Another program that only names the script, as an editor
     * that has it open, is not touched.
     */
    async stopOthers(): Promise<void> {
      if (path.basename(p.script) !== 'helper.mjs' || !p.node.startsWith(p.program + path.sep)) return;
      const named = (await run('/usr/bin/pgrep', ['-f', p.script])).out.split(/\s+/).filter((id) => /^\d+$/.test(id));
      if (!named.length) return;
      // "comm" is the program file of each of them, with its whole path.
      const programs = await run('/bin/ps', ['-o', 'pid=,comm=', '-p', named.join(',')]);
      for (const id of ownPrograms(programs.out, p.node)) {
        if (id <= 1 || id === process.pid || id === process.ppid) continue;
        try {
          process.kill(id);
        } catch {
          // ended by itself meanwhile
        }
      }
    },
    /** Shows the program file in the Finder, ready to be drawn into the list of Full Disk Access. */
    reveal(): void {
      spawn('/usr/bin/open', ['-R', p.node], { detached: true, stdio: 'ignore' }).unref();
    },
    settings(): void {
      spawn('/usr/bin/open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'], { detached: true, stdio: 'ignore' }).unref();
    },
  };
};
