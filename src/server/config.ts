import { join } from "node:path";
import { homedir } from "node:os";

export const APP_NAME = "Kagamiru";
/** Holds the Chrome profile (your logins) and paired devices. Never inside the repo. */
export const STATE_DIR =
  process.env.KAGAMIRU_HOME ?? join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), APP_NAME);
export const PORT = Number(process.env.KAGAMIRU_PORT ?? 7717);
/** Not 443, which T3 Code and others publish on. */
export const SERVE_PORT = Number(process.env.KAGAMIRU_SERVE_PORT ?? 7443);
/** How long Chrome stays open with nobody using it. */
export const IDLE_MS = Number(process.env.KAGAMIRU_IDLE_MINUTES ?? 10) * 60_000;
export const PROJECT_ROOT = join(import.meta.dirname, "..", "..");
