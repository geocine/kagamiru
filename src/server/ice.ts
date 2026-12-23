import type { Signal } from "../shared/protocol.ts";
import { isTailnetAddress } from "./tailscale.ts";

// candidate:<foundation> <component> <protocol> <priority> <address> <port> ...
const ADDRESS = /^(candidate:\S+ \d+ \S+ \d+ )(\S+)( .*)$/;

/**
 * Phones hide their address behind an mDNS name (`<uuid>.local`) that cannot be
 * resolved across a tailnet. Swap in the address the request came from, so the PC
 * can send first; that also opens Windows Firewall for the replies.
 */
export function fromPhone(signal: Signal, phoneAddress: string | null): Signal {
  if (!("candidate" in signal) || !phoneAddress) return signal;
  const candidate = signal.candidate.candidate.replace(ADDRESS, (all, before, address, after) =>
    address.endsWith(".local") ? `${before}${phoneAddress}${after}` : all,
  );
  return { candidate: { ...signal.candidate, candidate } };
}

/**
 * The PC's Chrome hides its address the same way, and must keep doing so: turning that off would show
 * the PC's local addresses to every website. Only this server fills in the tailnet address, for the phone.
 */
export function fromPc(signal: Signal, tailnetAddress: string | null): Signal | null {
  if (!("candidate" in signal) || !tailnetAddress) return signal;
  const address = ADDRESS.exec(signal.candidate.candidate)?.[2];
  if (address?.endsWith(".local")) return fromPhone(signal, tailnetAddress);
  return address === undefined || isTailnetAddress(address) ? signal : null;
}
