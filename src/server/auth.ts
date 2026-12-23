import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const PAIRING_TTL_MS = 5 * 60_000;
export const SESSION_TTL_MS = 180 * 24 * 60 * 60_000;
// No 0/O or 1/I/L, so a code can be typed by hand.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 12;
const MAX_FAILURES_PER_MINUTE = 10;

export type Device = { id: string; label: string; tokenHash: string; createdAt: number; lastSeenAt: number };

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const secretsMatch = (a: string, b: string) =>
  timingSafeEqual(Buffer.from(hash(a), "hex"), Buffer.from(hash(b), "hex"));

export class Auth {
  #file: string;
  #now: () => number;
  #devices: Device[];
  #codes = new Map<string, number>();
  #failures: number[] = [];

  constructor(file: string, now: () => number = Date.now) {
    this.#file = file;
    this.#now = now;
    this.#devices = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Device[]) : [];
  }

  issueCode(): { code: string; expiresAt: number } {
    const code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    const expiresAt = this.#now() + PAIRING_TTL_MS;
    this.#codes.set(hash(code), expiresAt);
    return { code, expiresAt };
  }

  /** Trades a one-time code for a session token. Returns null if it is wrong, used or expired. */
  redeem(input: string, label: string): string | null {
    const now = this.#now();
    this.#failures = this.#failures.filter((at) => now - at < 60_000);
    if (this.#failures.length >= MAX_FAILURES_PER_MINUTE) return null;
    const key = hash(input.toUpperCase().replace(/[^0-9A-Z]/g, ""));
    const expiresAt = this.#codes.get(key);
    this.#codes.delete(key);
    if (expiresAt === undefined || expiresAt < now) {
      this.#failures.push(now);
      return null;
    }
    const token = randomBytes(32).toString("base64url");
    this.#devices.push({
      id: randomUUID().slice(0, 8),
      label: label.slice(0, 60) || "Phone",
      tokenHash: hash(token),
      createdAt: now,
      lastSeenAt: now,
    });
    this.#save();
    return token;
  }

  authenticate(token: string | undefined): Device | null {
    if (!token) return null;
    const tokenHash = hash(token);
    const device = this.#devices.find((candidate) => candidate.tokenHash === tokenHash);
    if (!device || this.#now() - device.createdAt > SESSION_TTL_MS) return null;
    if (this.#now() - device.lastSeenAt > 60_000) {
      device.lastSeenAt = this.#now();
      try {
        this.#save();
      } catch {
        // Only the time is lost. A virus scanner can hold the file for a moment.
      }
    }
    return device;
  }

  list(): Omit<Device, "tokenHash">[] {
    return this.#devices.map(({ tokenHash: _, ...device }) => device);
  }

  revoke(id: string): boolean {
    const before = this.#devices.length;
    this.#devices = this.#devices.filter((device) => device.id !== id);
    if (this.#devices.length === before) return false;
    this.#save();
    return true;
  }

  #save(): void {
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(`${this.#file}.tmp`, JSON.stringify(this.#devices, null, 2), { mode: 0o600 });
    renameSync(`${this.#file}.tmp`, this.#file);
  }
}
