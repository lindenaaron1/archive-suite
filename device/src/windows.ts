/**
 * What the helper asks of Windows: a scheduled task that starts it every half hour, a notice on the screen, and the
 * person's browser. Everything is for this user account only and needs no administrator.
 */
import { execFile, spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NAME, type Places } from './places.js';
import { writePrivate } from './snapshot.js';

const system = (env: NodeJS.ProcessEnv = process.env) => path.win32.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32');
const tool = (name: string) => path.win32.join(system(), name);
/** The name under which toasts are shown. Registered for this user while the helper is installed. */
const APP_ID = 'ArchiveSuite.Helper';
const APP_KEY = `HKCU\\Software\\Classes\\AppUserModelId\\${APP_ID}`;

const run = (program: string, args: readonly string[], input?: string): Promise<{ code: number; out: string }> =>
  new Promise((done) => {
    const child = execFile(program, [...args], { windowsHide: true, timeout: 60_000, encoding: 'utf8' }, (err, out) => done({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0, out: String(out) }));
    child.stdin?.end(input ?? '');
  });

/**
 * The name of the scheduled task. Windows keeps the tasks of all its users in one list, in which a name can stand only
 * once. So the name holds what no other account of the computer has: this user's own number at Windows (the SID), as
 * `whoami` gives it. If that can't be read, it holds the user's name.
 */
let named: Promise<string> | undefined;
export const taskName = (): Promise<string> =>
  (named ??= (process.platform === 'win32' ? run(tool('whoami.exe'), ['/user', '/fo', 'csv', '/nh']) : Promise.resolve({ code: 1, out: '' })).then((r) => {
    const sid = /"(S-1-[0-9-]+)"\s*$/.exec(r.out.trim())?.[1];
    return `${NAME} ${sid ?? os.userInfo().username.replace(/[\\/:*?"<>|]/g, '-')}`;
  }));

const powershell = () => path.win32.join(system(), 'WindowsPowerShell', 'v1.0', 'powershell.exe');
/**
 * Runs a script of Windows PowerShell and hands it one text, which the script finds in `$t`. The text never stands in
 * the command line. It goes through the pipe as base64 and is read as UTF-8 on the other side: PowerShell reads a pipe
 * in the code page of the console, and "’" or "ü" would arrive as other signs.
 */
export const withText = (script: string, text: string): Promise<{ code: number; out: string }> =>
  run(powershell(), ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', `$ErrorActionPreference='Stop';$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()));${script}`], Buffer.from(text, 'utf8').toString('base64'));
/** True for an installed helper: Node.js lies in the helper's own folder and serves nothing else. */
export const ownCopy = (p: Pick<Places, 'node' | 'program' | 'script'>): boolean => path.basename(p.script) === 'helper.mjs' && path.resolve(p.node).toLowerCase().startsWith(path.resolve(p.program).toLowerCase() + path.sep);

const xml = (s: string): string => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * How the task starts the helper. Node.js is a program for a console window, and a task of a signed-in user would flash
 * such a window on the screen every half hour. Windows' own console host starts it without any window ("--headless").
 */
export const hiddenStart = (p: Pick<Places, 'node' | 'script'>, command: string): { program: string; args: string } => ({ program: tool('conhost.exe'), args: `--headless "${p.node}" --disable-warning=ExperimentalWarning "${p.script}" ${command}` });

/** The task: every `minutes`, also after a missed time, only while this user is signed in, one run at a time. */
export function taskXml(p: Pick<Places, 'node' | 'script' | 'program'>, minutes: number): string {
  const start = hiddenStart(p, 'run');
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Keeps a copy of the messages in new iPhone backups in your own archive. Part of ${NAME}.</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition>
        <Interval>PT${minutes}M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>2026-01-01T00:07:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT2H</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(start.program)}</Command>
      <Arguments>${xml(start.args)}</Arguments>
      <WorkingDirectory>${xml(p.program)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

export const windows = (p: Places) => ({
  async install(minutes = 30): Promise<void> {
    const file = path.join(p.data, 'task.xml');
    // Task Scheduler reads this form only as UTF-16 with its mark in front.
    writePrivate(file, Buffer.from(`\uFEFF${taskXml(p, minutes)}`, 'utf16le'));
    try {
      const r = await run(tool('schtasks.exe'), ['/Create', '/TN', await taskName(), '/XML', file, '/F']);
      if (r.code !== 0) throw new Error('The scheduled task could not be made.');
    } finally {
      rmSync(file, { force: true });
    }
    await run(tool('reg.exe'), ['add', APP_KEY, '/v', 'DisplayName', '/t', 'REG_SZ', '/d', NAME, '/f']);
  },
  async remove(): Promise<void> {
    await run(tool('schtasks.exe'), ['/End', '/TN', await taskName()]);
    await run(tool('schtasks.exe'), ['/Delete', '/TN', await taskName(), '/F']);
    // The helper's own notices leave the notification centre with it.
    await run(powershell(), ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', `$ErrorActionPreference='SilentlyContinue';[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime];[Windows.UI.Notifications.ToastNotificationManager]::History.Clear('${APP_ID}')`]);
    await run(tool('reg.exe'), ['delete', APP_KEY, '/f']);
  },
  there: async (): Promise<boolean> => (await run(tool('schtasks.exe'), ['/Query', '/TN', await taskName()])).code === 0,
  async runNow(): Promise<void> {
    await run(tool('schtasks.exe'), ['/Run', '/TN', await taskName()]);
  },
  /** A notice in the corner of the screen. The words go through a pipe and are set as plain text. */
  async notify(text: string): Promise<boolean> {
    const script = [
      '[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]',
      '[void][Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime]',
      '$x=New-Object Windows.Data.Xml.Dom.XmlDocument',
      `$x.LoadXml('<toast><visual><binding template="ToastGeneric"><text>${NAME}</text><text></text></binding></visual></toast>')`,
      "$x.GetElementsByTagName('text').Item(1).InnerText=$t",
      `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($x))`,
    ].join(';');
    return (await withText(script, text.slice(0, 300))).code === 0;
  },
  /**
   * Ends every other part of the helper that still runs: a look that the page started, or the page itself. Only programs
   * started from the helper's own copy of Node.js are ended; any other program that uses Node.js is not touched. The
   * path goes through a pipe and is compared as a whole.
   */
  async stopOthers(): Promise<void> {
    await run(tool('schtasks.exe'), ['/End', '/TN', await taskName()]);
    if (!ownCopy(p)) return;
    // It waits until they are really gone: only then can the installer replace the program file.
    await withText(`$ErrorActionPreference='SilentlyContinue';$x=@(Get-Process -Name node | Where-Object { $_.Path -eq $t -and $_.Id -ne ${process.pid} });if($x.Count){$x | Stop-Process -Force;$x | Wait-Process -Timeout 15}`, p.node);
  },
  /** Opens a page in the person's own browser: a file of the helper that leads there. */
  open(file: string): void {
    spawn(tool('rundll32.exe'), ['url.dll,FileProtocolHandler', file], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  },
  /** Starts another part of the helper without a window, and doesn't wait for it. */
  start(command: string): void {
    spawn(p.node, ['--disable-warning=ExperimentalWarning', p.script, command], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  },
});

