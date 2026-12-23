#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import QRCode from "qrcode";
import { APP_NAME, IDLE_MS, PORT, PROJECT_ROOT, SERVE_PORT, STATE_DIR } from "./config.ts";
import { lockHolder, takeLock } from "./lock.ts";
import { startServer } from "./server.ts";
import { addShortcuts, installTask, isTaskInstalled, powershell, removeShortcuts, removeTask, startTask } from "./service.ts";
import { checkRoute, publish, readTailnet, unpublish, waitForHttps, type Tailnet } from "./tailscale.ts";

const LOG_FILE = join(STATE_DIR, "kagamiru.log");
/** What was last published, so that changing a port later does not leave the old address behind. */
const ROUTE_FILE = join(STATE_DIR, "route.json");

const HELP = `${APP_NAME}: your PC's Chrome on your phone, over Tailscale.

  kagamiru service install   Run in the background and start with Windows
  kagamiru service [status | restart | uninstall]
  kagamiru open              Open the browser window on this PC, to sign in to accounts
  kagamiru hide              Put that window away again. The phone goes on.
  kagamiru serve [--local]   Run in this terminal instead. --local skips Tailscale.
  kagamiru pair              Show a QR code to link a phone
  kagamiru devices           List linked phones
  kagamiru revoke <id>       Unlink a phone
  kagamiru unpublish         Remove the Tailscale address
`;

type Route = { port: number; servePort: number };
type Runtime = { port: number; publicHost: string | null; adminSecret: string };

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function admin<T>(path: string, method = "GET"): Promise<{ runtime: Runtime; body: T }> {
  const notRunning = new Error(`${APP_NAME} is not running. Start it with: npm run service:install`);
  const file = join(STATE_DIR, "runtime.json");
  const runtime = readJson<Runtime>(file);
  if (!runtime) throw notRunning;
  const response = await fetch(`http://127.0.0.1:${runtime.port}/admin/${path}`, {
    method,
    headers: { authorization: `Bearer ${runtime.adminSecret}` },
  }).catch(() => {
    throw notRunning;
  });
  if (!response.ok) throw notRunning;
  return { runtime, body: (await response.json()) as T };
}

async function showPairing(): Promise<void> {
  const { runtime, body } = await admin<{ code: string; expiresAt: number }>("pair", "POST");
  const origin = runtime.publicHost ? `https://${runtime.publicHost}` : `http://localhost:${runtime.port}`;
  // In the fragment, which browsers never send, so the code stays out of request logs.
  const url = `${origin}/pair#token=${body.code}`;
  console.log(await QRCode.toString(url, { type: "terminal", small: true }));
  console.log(`Scan this with your phone, or open:\n  ${url}`);
  console.log(`Code ${body.code.match(/.{4}/g)!.join("-")} works once, until ${new Date(body.expiresAt).toLocaleTimeString()}.`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** With no window to print to, the service writes here. Kept to one previous run. */
function logToFile(): void {
  mkdirSync(STATE_DIR, { recursive: true });
  try {
    renameSync(LOG_FILE, `${LOG_FILE}.old`);
  } catch {
    // There is none yet, or someone has it open. Then this run is added to it.
  }
  const log = (...parts: unknown[]) => appendFileSync(LOG_FILE, `${new Date().toISOString()} ${format(...parts)}\n`);
  console.log = console.error = log;
}

const BUILD_FIRST = "Build the phone app first: npm run build";
const isBuilt = () => existsSync(join(PROJECT_ROOT, "dist", "index.html"));

async function serve(option: string | undefined): Promise<void> {
  const isService = option === "--service";
  // Taken before anything else is touched, and before the wait for Tailscale, which can be long.
  if (!(await takeLock(STATE_DIR, "server"))) {
    if (isService) return; // The task looks again in a minute.
    throw new Error(`${APP_NAME} is already running. See: npm run status`);
  }
  if (isService) logToFile();
  if (!isBuilt()) throw new Error(BUILD_FIRST);
  const tailnet = option === "--local" ? null : await waitForTailnet(isService);
  // Uninstalled in the meantime.
  if (isService && !(await isTaskInstalled())) return;
  const publicHost = tailnet ? `${tailnet.dnsName}:${SERVE_PORT}` : null;
  const server = await startServer({
    stateDir: STATE_DIR,
    port: PORT,
    publicHost,
    tailnetAddress: tailnet?.addresses[0] ?? null,
    idleMs: IDLE_MS,
  });
  void server.closed.then(() => process.exit());
  process.on("SIGINT", () => void server.close());
  process.on("SIGTERM", () => void server.close());
  if (tailnet) {
    try {
      await publishRoute(server.port);
      console.log("Checking the Tailscale address. The first time can take a minute.");
      if (!(await waitForHttps(publicHost!))) console.log("It is not answering yet. If your phone cannot connect, wait a little and retry.");
    } catch (error) {
      console.error((error as Error).message);
      process.exitCode = 1;
      return server.close();
    }
  }
  server.ready();
  console.log(`${APP_NAME} is running at ${publicHost ? `https://${publicHost}` : `http://localhost:${server.port}`}`);
  if (isService) return;
  if (server.auth.list().length === 0) await showPairing();
  else console.log("To link another phone: npm run pair");
}

/** Right after sign-in, Tailscale is often still connecting. */
async function waitForTailnet(keepTrying: boolean): Promise<Tailnet> {
  for (;;) {
    try {
      return await readTailnet();
    } catch (error) {
      if (!keepTrying) throw error;
      console.log(`${(error as Error).message} Trying again in 10 seconds.`);
      await sleep(10_000);
    }
  }
}

async function openHere(): Promise<void> {
  const { body } = await admin<{ pid: number }>("open", "POST");
  if (process.platform !== "win32") return;
  // Windows lets only the program in use put a window in front. That is this command, not the background service.
  await powershell(`(New-Object -ComObject WScript.Shell).AppActivate(${Number(body.pid)})`).catch(() => {});
}

/** Ends the running server, if any, and returns once it and its Chrome are gone. */
async function stop(): Promise<void> {
  const asked = await admin("stop", "POST").then(() => true, () => false);
  for (const end = Date.now() + (asked ? 15_000 : 0); ; await sleep(100)) {
    const pid = await lockHolder(STATE_DIR, "server");
    if (!pid) return;
    if (Date.now() < end) continue;
    // Not serving yet, as while it waits for Tailscale, or stuck.
    process.kill(pid);
    await sleep(500);
  }
}

async function startService(): Promise<void> {
  for (const end = Date.now() + 120_000; Date.now() < end; await sleep(500)) {
    // Windows ignores a start while the last run is still ending, so ask again until one holds.
    if (!(await lockHolder(STATE_DIR, "server"))) await startTask();
    if (await admin<{ ready: boolean }>("status").then(({ body }) => body.ready, () => false)) {
      console.log(`${APP_NAME} is running in the background, and starts when you sign in to Windows.`);
      const { body: devices } = await admin<unknown[]>("devices");
      return devices.length === 0 ? showPairing() : undefined;
    }
  }
  const reason = existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").trim().split("\n").at(-1) : "";
  throw new Error(`It did not start. ${reason}\nSee ${LOG_FILE}`);
}

/** Publishes, and takes down our earlier address if a port changed. */
async function publishRoute(port: number): Promise<void> {
  const last = readJson<Route>(ROUTE_FILE);
  if (last && (last.port !== port || last.servePort !== SERVE_PORT)) await unpublish(last.port, last.servePort);
  await publish(port, SERVE_PORT);
  writeFileSync(ROUTE_FILE, JSON.stringify({ port, servePort: SERVE_PORT } satisfies Route));
}

async function unpublishRoute(): Promise<boolean> {
  const { port, servePort } = readJson<Route>(ROUTE_FILE) ?? { port: PORT, servePort: SERVE_PORT };
  const removed = await unpublish(port, servePort);
  rmSync(ROUTE_FILE, { force: true });
  return removed;
}

async function service(action: string | undefined): Promise<void> {
  const changes = action === "install" || action === "restart" || action === "uninstall";
  if (changes && !(await takeLock(STATE_DIR, "setup")))
    throw new Error("Another install, restart or uninstall is still going. Try again when it is done.");
  switch (action) {
    case "install":
      // Everything that would stop it from working is checked first, while there is someone to tell.
      if (!isBuilt()) throw new Error(BUILD_FIRST);
      await readTailnet();
      await checkRoute(PORT, SERVE_PORT, readJson<Route>(ROUTE_FILE)?.port);
      await installTask();
      await addShortcuts().catch((error) => console.error(`No Start menu shortcuts: ${error.message}`));
      await stop();
      return startService();
    case "restart":
      if (!(await isTaskInstalled())) throw new Error("Not installed. Run: npm run service:install");
      await stop();
      return startService();
    case "uninstall":
      if (await isTaskInstalled()) await removeTask();
      await removeShortcuts().catch((error) => console.error(`The Start menu shortcuts are still there: ${error.message}`));
      await stop();
      await unpublishRoute();
      console.log(`${APP_NAME} no longer starts with Windows. Your logins and linked phones are kept in ${STATE_DIR}`);
      return;
    default: {
      const status = await admin<{ chrome: boolean; phone: boolean; memoryMb: number }>("status").then(({ body }) => body, () => null);
      console.log(`Starts with Windows: ${(await isTaskInstalled()) ? "yes" : "no"}`);
      console.log(`Running: ${status ? `yes, using ${status.memoryMb} MB` : "no"}`);
      if (status) console.log(`Chrome: ${status.chrome ? "open" : "asleep"}\nPhone: ${status.phone ? "connected" : "not connected"}`);
      console.log(`Log: ${LOG_FILE}`);
    }
  }
}

async function main([command, argument]: string[]): Promise<void> {
  switch (command) {
    case "serve":
      return serve(argument);
    case "service":
      return service(argument);
    case "open":
      return openHere();
    case "hide":
      await admin("hide", "POST");
      // To the desktop, or what is typed next would still go to the hidden window.
      if (process.platform === "win32") await powershell("(New-Object -ComObject WScript.Shell).AppActivate('Program Manager')").catch(() => {});
      return;
    case "pair":
      return showPairing();
    case "devices": {
      const { body } = await admin<{ id: string; label: string; lastSeenAt: number }[]>("devices");
      if (body.length === 0) console.log("No linked phones.");
      for (const { id, label, lastSeenAt } of body) console.log(`${id}  ${label}  last seen ${new Date(lastSeenAt).toLocaleString()}`);
      return;
    }
    case "revoke": {
      if (!argument) throw new Error("Which phone? See: kagamiru devices");
      const { body } = await admin<{ revoked: boolean }>(`revoke?id=${encodeURIComponent(argument)}`, "POST");
      console.log(body.revoked ? "Unlinked." : "No phone has that id.");
      return;
    }
    case "unpublish":
      console.log((await unpublishRoute()) ? "Removed from your tailnet." : "Nothing of ours was published.");
      return;
    default:
      console.log(HELP);
  }
}

main(process.argv.slice(2)).catch((error: Error & { code?: string }) => {
  console.error(error.code === "EADDRINUSE" ? `Port ${PORT} is used by another program. Set KAGAMIRU_PORT.` : error.message);
  process.exit(1);
});
