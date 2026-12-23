import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import { APP_NAME, PROJECT_ROOT, STATE_DIR } from "./config.ts";

const run = promisify(execFile);
const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const schtasks = (...args: string[]) => run(join(system32, "schtasks.exe"), args, { windowsHide: true });
const escapeXml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * A scheduled task for this user, not a Windows service: services run in a session with no desktop,
 * where Chrome has no window, no GPU and no access to this user's saved logins.
 * The one-minute trigger restarts it after a crash, and does nothing while it runs.
 */
export function taskXml(options: { user: string; conhost: string; node: string; cli: string; cwd: string }): string {
  const user = escapeXml(options.user);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Your PC's Chrome on your phone, over Tailscale.</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><UserId>${user}</UserId></LogonTrigger>
    <TimeTrigger>
      <StartBoundary>2000-01-01T00:00:00</StartBoundary>
      <Repetition><Interval>PT1M</Interval></Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(options.conhost)}</Command>
      <Arguments>${escapeXml(`--headless "${options.node}" "${options.cli}" serve --service`)}</Arguments>
      <WorkingDirectory>${escapeXml(options.cwd)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

export async function installTask(): Promise<void> {
  if (process.platform !== "win32") throw new Error("Starting automatically is only set up for Windows so far.");
  const xml = taskXml({
    user: `${process.env.USERDOMAIN ?? "."}\\${userInfo().username}`,
    conhost: join(system32, "conhost.exe"),
    node: process.execPath,
    cli: join(import.meta.dirname, "cli.ts"),
    cwd: PROJECT_ROOT,
  });
  mkdirSync(STATE_DIR, { recursive: true });
  const file = join(STATE_DIR, `task-${process.pid}.xml`);
  // schtasks reads UTF-16 with a byte order mark.
  writeFileSync(file, `\uFEFF${xml}`, "utf16le");
  try {
    await schtasks("/Create", "/TN", APP_NAME, "/XML", file, "/F");
  } finally {
    rmSync(file, { force: true });
  }
}

const SHORTCUTS = [
  { name: APP_NAME, command: "open", about: "Show the browser your phone is using" },
  { name: `Hide ${APP_NAME}`, command: "hide", about: "Put the browser away. Your phone goes on." },
];

/** Start menu entries, to step in on the PC without a terminal. */
export async function addShortcuts(): Promise<void> {
  const text = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const lines = SHORTCUTS.map(({ name, command, about }) => {
    const target = `--headless "${process.execPath}" "${join(import.meta.dirname, "cli.ts")}" ${command}`;
    return `$s = $shell.CreateShortcut((Join-Path $menu ${text(`${name}.lnk`)})); $s.TargetPath = ${text(join(system32, "conhost.exe"))}
$s.Arguments = ${text(target)}; $s.WorkingDirectory = ${text(PROJECT_ROOT)}; $s.Description = ${text(about)}
$s.IconLocation = ${text(join(PROJECT_ROOT, "docs", "logo.ico"))}; $s.Save()`;
  });
  await powershell(`$ErrorActionPreference = 'Stop'; $menu = [Environment]::GetFolderPath('Programs')
$shell = New-Object -ComObject WScript.Shell\n${lines.join("\n")}`);
}

export const removeShortcuts = () =>
  powershell(SHORTCUTS.map(({ name }) => `Remove-Item -ErrorAction Ignore (Join-Path ([Environment]::GetFolderPath('Programs')) '${name}.lnk')`).join("\n"));

export const powershell = (script: string) =>
  run("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true });

export const startTask = () => schtasks("/Run", "/TN", APP_NAME);
export const removeTask = () => schtasks("/Delete", "/TN", APP_NAME, "/F");
export const isTaskInstalled = () => schtasks("/Query", "/TN", APP_NAME).then(() => true, () => false);
