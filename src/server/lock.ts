import { createHash } from "node:crypto";
import { createServer, connect } from "node:net";
import { resolve } from "node:path";

/**
 * At most one holder per state folder and purpose, whatever port or project folder it runs from.
 * A named pipe, because Windows frees it when its process ends, however that happens.
 */
const pipe = (stateDir: string, purpose: string) =>
  `\\\\.\\pipe\\kagamiru-${purpose}-${createHash("sha256").update(resolve(stateDir).toLowerCase()).digest("hex").slice(0, 16)}`;

/** Held until this process ends. False if another process has it. Elsewhere than Windows, only the port guards. */
export async function takeLock(stateDir: string, purpose: "server" | "setup"): Promise<boolean> {
  if (process.platform !== "win32") return true;
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.end(String(process.pid));
  });
  return new Promise((done, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => (error.code === "EADDRINUSE" ? done(false) : reject(error)));
    server.listen(pipe(stateDir, purpose), () => {
      server.unref();
      done(true);
    });
  });
}

/** The process id of the holder, or null if nobody has it. */
export function lockHolder(stateDir: string, purpose: "server" | "setup"): Promise<number | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  return new Promise((done) => {
    let pid = "";
    const socket = connect(pipe(stateDir, purpose));
    socket.on("data", (data) => (pid += data));
    socket.on("error", () => done(null));
    socket.on("close", () => done(Number(pid) || null));
  });
}
