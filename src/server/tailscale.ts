import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const tailscale = async (...args: string[]) =>
  (await run("tailscale", args, { timeout: 10_000, windowsHide: true })).stdout;

export type Tailnet = { dnsName: string; addresses: string[] };

export const isTailnetAddress = (address: string): boolean => {
  if (address.toLowerCase().startsWith("fd7a:115c:a1e0:")) return true;
  const [a, b, c, d] = address.split(".").map(Number);
  return a === 100 && b !== undefined && b >= 64 && b <= 127 && c !== undefined && d !== undefined;
};

export async function readTailnet(): Promise<Tailnet> {
  let status: any;
  try {
    status = JSON.parse(await tailscale("status", "--json"));
  } catch {
    throw new Error("Could not talk to Tailscale. Is it running?");
  }
  if (status.BackendState !== "Running") throw new Error("Tailscale is not connected.");
  const dnsName = String(status.Self?.DNSName ?? "").replace(/\.$/, "");
  if (!dnsName) throw new Error("This PC has no MagicDNS name. Turn on MagicDNS in the Tailscale admin console.");
  // Without certificates `tailscale serve` waits for a person instead of failing.
  if (!status.CertDomains?.length)
    throw new Error("Turn on HTTPS certificates at https://login.tailscale.com/admin/dns first.");
  return { dnsName, addresses: status.Self.TailscaleIPs ?? [] };
}

/** The relay that traffic to this phone goes through, or null if it goes there directly. Undefined if nobody knows. */
export function relayTo(status: any, address: string): string | null | undefined {
  const peer = Object.values<any>(status?.Peer ?? {}).find(({ TailscaleIPs }) => TailscaleIPs?.includes(address));
  // Between two that do not talk, Relay is only where they would begin.
  if (!peer?.Active) return undefined;
  if (peer.CurAddr) return null;
  return peer.PeerRelay ? "of yours" : peer.Relay || undefined;
}

export const readRelay = async (address: string) => relayTo(JSON.parse(await tailscale("status", "--json")), address);

/** The proxy target at the root of `servePort`, "other" for any other use of it, or null if free. */
export function serveTarget(config: any, servePort: number): string | null {
  const web = Object.entries<any>(config?.Web ?? {}).find(([host]) => host.endsWith(`:${servePort}`));
  if (web) {
    const handlers = web[1].Handlers ?? {};
    return Object.keys(handlers).length === 1 && handlers["/"]?.Proxy ? handlers["/"].Proxy : "other";
  }
  return config?.TCP?.[servePort] ? "other" : null;
}

const readServe = async (servePort: number) =>
  serveTarget(JSON.parse((await tailscale("serve", "status", "--json")).trim() || "null"), servePort);

/** Whether we already have `servePort`. Throws if another app does. `lastPort` is ours from before a port change. */
export async function checkRoute(port: number, servePort: number, lastPort = port): Promise<boolean> {
  const current = await readServe(servePort);
  if (current === `http://127.0.0.1:${port}`) return true;
  if (current !== null && current !== `http://127.0.0.1:${lastPort}`)
    throw new Error(`Tailscale HTTPS port ${servePort} is already used by something else. Set KAGAMIRU_SERVE_PORT.`);
  return false;
}

/** Publishes 127.0.0.1:port to the tailnet only. Never replaces another app's route. */
export async function publish(port: number, servePort: number): Promise<void> {
  if (await checkRoute(port, servePort)) return;
  await tailscale("serve", "--bg", `--https=${servePort}`, `http://127.0.0.1:${port}`);
}

/** The first request makes Tailscale fetch a certificate, which can take most of a minute. */
export async function waitForHttps(publicHost: string): Promise<boolean> {
  for (const end = Date.now() + 60_000; Date.now() < end; ) {
    const response = await fetch(`https://${publicHost}/api/session`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (response?.ok) return true;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return false;
}

export async function unpublish(port: number, servePort: number): Promise<boolean> {
  if ((await readServe(servePort)) !== `http://127.0.0.1:${port}`) return false;
  await tailscale("serve", `--https=${servePort}`, "--set-path=/", "off");
  return true;
}
