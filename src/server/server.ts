import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, join, normalize, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { WebSocketServer, type WebSocket } from "ws";
import type { CaptureCommand, CaptureEvent, ClientMessage, ServerMessage, Viewport } from "../shared/protocol.ts";
import { Auth, secretsMatch } from "./auth.ts";
import { Browser, EXTENSION_ORIGIN } from "./browser.ts";
import { PROJECT_ROOT } from "./config.ts";
import { fromPc, fromPhone } from "./ice.ts";
import { BrowserLifecycle } from "./lifecycle.ts";
import { isTailnetAddress, readRelay } from "./tailscale.ts";

const COOKIE = "kagamiru_session";
const DIST = join(PROJECT_ROOT, "dist");
const MAX_BODY = 4_096;
/** How long the capture page gets to come back by itself before Chrome is started again. */
const CAPTURE_WAIT_MS = 15_000;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

export type ServerOptions = {
  stateDir: string;
  port: number;
  /** `host:port` the tailnet reaches this server at, or null when it is local only. */
  publicHost: string | null;
  tailnetAddress?: string | null;
  chromeArgs?: string[];
  /** How long Chrome stays open with nobody using it. */
  idleMs: number;
};

export type RunningServer = {
  port: number;
  auth: Auth;
  /** Null while Chrome is asleep. */
  readonly browser: Browser | null;
  /** Tells `kagamiru service` that phones can reach it. */
  ready: () => void;
  /** Settles once the server has stopped, by `close` or by `kagamiru stop`. */
  closed: Promise<void>;
  close: () => Promise<void>;
};

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const { stateDir, publicHost } = options;
  mkdirSync(stateDir, { recursive: true });
  const auth = new Auth(join(stateDir, "devices.json"));
  const adminSecret = randomBytes(32).toString("base64url");
  const captureSecret = randomBytes(32).toString("base64url");
  const uploads = join(stateDir, "uploads");

  type Phone = { socket: WebSocket; deviceId: string; address: string | null; jpeg: boolean; visible: boolean; viewport: Viewport | null; frames: (() => void)[] };
  let phone: Phone | null = null;
  let capture: WebSocket | null = null;
  let port = options.port;

  const http = createServer((request, response) => {
    route(request, response).catch((error) => {
      console.error(error);
      if (!response.headersSent) json(response, 500, { error: "Something went wrong" });
      else response.destroy();
    });
  });
  // Listen before Chrome starts: a second copy must fail here, not fight over the profile.
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, "127.0.0.1", resolve);
  });
  port = (http.address() as { port: number }).port;

  const hosts = () => [publicHost, `localhost:${port}`, `127.0.0.1:${port}`];
  // An exact Host list stops DNS rebinding; matching Origin stops other sites, including ones open in this browser.
  const trustedHost = (request: IncomingMessage) => hosts().includes(request.headers.host ?? "");
  const trustedOrigin = (request: IncomingMessage) => {
    const origin = request.headers.origin;
    return trustedHost(request) && !!origin && URL.canParse(origin) && new URL(origin).host === request.headers.host;
  };
  const device = (request: IncomingMessage) => {
    const cookie = request.headers.cookie?.split("; ").find((part) => part.startsWith(`${COOKIE}=`));
    return auth.authenticate(cookie?.slice(COOKIE.length + 1));
  };

  const chrome = new BrowserLifecycle(
    async () => {
      // Pages may read a file long after it was chosen, but not after Chrome has closed.
      rmSync(uploads, { recursive: true, force: true });
      const browser = await Browser.launch(join(stateDir, "profile"), options.chromeArgs, phone?.viewport);
      // Quiet until it is ready; connectPhone sends the first state.
      browser.on("message", (message: ServerMessage) => {
        if (chrome.current === browser) toPhone(message);
      });
      browser.on("capture", () => startCapture(false));
      // Chrome makes no more pictures until the phone has these, so on a slow link they get fewer, not older.
      browser.on("frame", (jpeg: Buffer, done: () => void) => {
        if (!phone) return done();
        phone.frames.push(done);
        phone.socket.send(jpeg);
      });
      browser.on("download", (id: string, path: string) => {
        downloads.set(id, { path, seen: false });
        tellDownloads();
      });
      try {
        await browser.connectCapture(port, captureSecret);
      } catch (error) {
        await browser.quit();
        throw error;
      }
      return browser;
    },
    () => {
      openedOnPc = false;
      toPhone({ type: "closed" });
      phone?.socket.close();
    },
  );

  // Chrome is the expensive part, so it only runs while someone uses it. Its tabs come back when it does.
  let openedOnPc = false;
  let idleTimer: NodeJS.Timeout | undefined;
  const inUse = () => openedOnPc || phone?.visible === true;
  function watchIdle(): void {
    clearTimeout(idleTimer);
    if (chrome.current && !inUse()) idleTimer = setTimeout(() => void sleep(), options.idleMs);
  }
  async function sleep(): Promise<void> {
    // Music goes on with the phone in a pocket, and a download with no phone at all.
    const busy = chrome.current?.downloading || (phone && (await isAudible()));
    if (busy || inUse()) return watchIdle();
    phone?.socket.close();
    await chrome.close();
  }
  let audibleReply: ((audible: boolean) => void) | null = null;
  const isAudible = () =>
    new Promise<boolean>((resolve) => {
      audibleReply = resolve;
      setTimeout(() => resolve(false), 2_000);
      toCapture({ type: "audible" });
    });

  /** Files that pages saved on this PC since it started. Only these can be fetched. */
  const downloads = new Map<string, { path: string; seen: boolean }>();
  function tellDownloads(): void {
    const files = [...downloads].flatMap(([id, { path, seen }]) => {
      const size = seen ? undefined : statSync(path, { throwIfNoEntry: false })?.size;
      return size === undefined ? [] : [{ id, name: basename(path), size }];
    });
    toPhone({ type: "downloads", files });
  }

  let turn = 0;
  const toPhone = (message: ServerMessage) =>
    phone?.socket.send(JSON.stringify(message.type === "file" ? { ...message, turn } : message));
  const toCapture = (command: CaptureCommand) => capture?.send(JSON.stringify(command));

  function startCapture(restart: boolean): void {
    const browser = chrome.current;
    const size = browser?.captureSize;
    if (!phone || !size || !browser?.activeId) return;
    if (phone.jpeg) toCapture({ type: "activate", targetId: browser.activeId });
    else toCapture({ type: "start", targetId: browser.activeId, ...size, restart });
  }

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
  http.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    const url = new URL(request.url ?? "/", "http://local");
    const reject = () => socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    if (url.pathname === "/capture") {
      const fromExtension = request.headers.origin === EXTENSION_ORIGIN;
      if (!fromExtension || !secretsMatch(url.searchParams.get("secret") ?? "", captureSecret)) return reject();
      sockets.handleUpgrade(request, socket, head, connectCapture);
      return;
    }
    const paired = url.pathname === "/ws" && trustedOrigin(request) ? device(request) : null;
    if (!paired) return reject();
    // Tailscale Serve sets this header itself, and nothing but this PC can reach the port directly.
    const forwarded = String(request.headers["x-forwarded-for"] ?? "").split(",").at(-1)!.trim();
    const address = isTailnetAddress(forwarded) ? forwarded : null;
    sockets.handleUpgrade(request, socket, head, (ws) => connectPhone(ws, paired.id, address, readViewport(url.searchParams)));
  });

  function connectCapture(socket: WebSocket): void {
    capture = socket;
    socket.on("error", () => socket.terminate());
    socket.on("message", (data) => {
      const event = JSON.parse(String(data)) as CaptureEvent;
      if (event.type === "audible") return audibleReply?.(event.audible);
      if (event.type === "shown") return void chrome.current?.shown(event.targetId).catch(report);
      if (event.type === "error") {
        console.error(`Capture: ${event.message}`);
        if (event.noVideo) toPhone({ type: "noVideo" });
        return;
      }
      const signal = fromPc(event.signal, options.tailnetAddress ?? null);
      if (signal) toPhone({ type: "signal", peer: event.peer, signal });
    });
    socket.on("close", () => {
      if (capture !== socket) return;
      capture = null;
      const browser = chrome.current;
      if (!browser || closing) return;
      setTimeout(async () => {
        if (capture || chrome.current !== browser || openedOnPc) return;
        console.error("The capture page is gone, so Chrome is started again");
        await chrome.close();
        phone?.socket.close(); // It connects again, which opens Chrome.
      }, CAPTURE_WAIT_MS);
    });
    startCapture(true);
  }

  function connectPhone(socket: WebSocket, deviceId: string, address: string | null, viewport: Viewport | null): void {
    if (phone) {
      toPhone({ type: "replaced" });
      phone.socket.close();
      pictureDone(phone);
      chrome.current?.releaseTouch();
    }
    const mine: Phone = { socket, deviceId, address, jpeg: false, visible: true, viewport, frames: [] };
    phone = mine;
    turn++;
    void chrome.current?.setScreencast(false).catch(report);
    const script = appScript();
    if (script) toPhone({ type: "app", script });
    const ready = chrome.open();
    ready
      .then((browser) => {
        watchIdle();
        // Tells the phone Chrome is up; it answers with its size, and the picture starts.
        if (phone !== mine) return;
        toPhone({ type: "state", state: browser.state });
        tellDownloads();
      })
      .catch((error) => {
        report(error);
        if (phone === mine) toPhone({ type: "closed" });
        socket.close();
      });
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, 15_000);
    socket.on("pong", () => (alive = true));
    socket.on("error", () => socket.terminate());

    let streaming = false;
    socket.on("message", async (data) => {
      alive = true;
      const message = parse<ClientMessage>(String(data));
      if (!message) return;
      if (message.type === "ping") return socket.send(JSON.stringify({ type: "pong" } satisfies ServerMessage));
      if (message.type === "downloadSeen") {
        const download = downloads.get(message.id);
        if (download) download.seen = true;
        return tellDownloads();
      }
      if (message.type === "path") {
        const relay = address ? await readRelay(address).catch(() => undefined) : undefined;
        if (phone === mine && relay !== undefined) toPhone({ type: "path", relay });
        return;
      }
      if (message.type === "frame") return mine.frames.shift()?.();
      if (message.type === "visible") {
        mine.visible = message.visible;
        if (phone === mine) watchIdle();
        return;
      }
      const browser = await ready.catch(() => null);
      if (phone !== mine || !browser) return;
      if (message.type === "signal") {
        toCapture({ type: "signal", peer: message.peer, signal: fromPhone(message.signal, address) });
      } else if (message.type === "stream") {
        streaming = true;
        mine.jpeg = message.transport === "jpeg";
        if (mine.jpeg) toCapture({ type: "stop" });
        // Going back to video, pictures go on until it has arrived.
        if (mine.jpeg) {
          pictureDone(mine);
          void browser.setScreencast(true).catch(report);
        }
        startCapture(true);
        if (browser.prompt) toPhone(browser.prompt);
      } else if (message.type === "video") {
        if (!mine.jpeg) void browser.setScreencast(false).catch(report);
      } else if (streaming) {
        // A size that comes before the stream request, while Chrome wakes, would start the picture twice.
        browser.handle(message).catch(report);
      }
    });
    socket.on("close", () => {
      clearInterval(heartbeat);
      if (phone !== mine) return;
      phone = null;
      pictureDone(mine);
      toCapture({ type: "stop" });
      void chrome.current?.setScreencast(false).catch(report);
      void chrome.current?.setViewport(null).catch(report);
      watchIdle();
    });
  }

  /** Pictures still on their way when the phone goes, which nobody will confirm any more. */
  function pictureDone({ frames }: Phone): void {
    for (const done of frames.splice(0)) done();
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://local");
    if (!trustedHost(request)) return json(response, 403, { error: "Unknown host" });

    if (url.pathname.startsWith("/admin/")) {
      if (!secretsMatch(request.headers.authorization ?? "", `Bearer ${adminSecret}`))
        return json(response, 401, { error: "Not allowed" });
      if (request.method === "POST" && url.pathname === "/admin/pair") return json(response, 200, auth.issueCode());
      if (request.method === "GET" && url.pathname === "/admin/devices") return json(response, 200, auth.list());
      if (request.method === "POST" && url.pathname === "/admin/revoke") {
        const id = url.searchParams.get("id") ?? "";
        const revoked = auth.revoke(id);
        if (phone?.deviceId === id) phone.socket.close(4001);
        return json(response, 200, { revoked });
      }
      if (request.method === "GET" && url.pathname === "/admin/status")
        return json(response, 200, { ready: published, chrome: chrome.current !== null, phone: phone !== null, memoryMb: Math.round(process.memoryUsage().rss / 1e6) });
      if (request.method === "POST" && url.pathname === "/admin/open") {
        const browser = await chrome.open();
        openedOnPc = true;
        await browser.showWindow();
        return json(response, 200, { pid: browser.pid });
      }
      if (request.method === "POST" && url.pathname === "/admin/hide") {
        openedOnPc = false;
        await chrome.current?.hideWindow();
        watchIdle();
        return json(response, 200, {});
      }
      if (request.method === "POST" && url.pathname === "/admin/stop") {
        response.on("finish", () => void close());
        return json(response, 200, {});
      }
      return json(response, 404, { error: "Not found" });
    }

    if (url.pathname === "/api/session") return json(response, 200, { paired: device(request) !== null });

    if (request.method === "POST" && url.pathname === "/api/pair") {
      if (!trustedOrigin(request)) return json(response, 403, { error: "Unknown origin" });
      const { code, label } = JSON.parse(await readBody(request)) as { code?: unknown; label?: unknown };
      const token = auth.redeem(String(code ?? ""), String(label ?? ""));
      if (!token) return json(response, 401, { error: "That code is wrong or has expired" });
      const maxAge = 180 * 24 * 60 * 60;
      response.setHeader("Set-Cookie", `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`);
      return json(response, 200, { paired: true });
    }

    if (request.method === "POST" && url.pathname === "/api/upload") {
      if (!trustedOrigin(request) || !device(request)) return json(response, 401, { error: "Not paired" });
      return upload(request, response, url.searchParams);
    }

    if (request.method !== "GET") return json(response, 405, { error: "Not allowed" });
    if (url.pathname === "/api/download") {
      if (!device(request)) return json(response, 401, { error: "Not paired" });
      return sendFile(downloads.get(url.searchParams.get("id") ?? "")?.path, request, response);
    }
    serveStatic(url.pathname, response);
  }

  /**
   * Files come one by one, for the request with this id and no other. `choice` is one selection made on a phone: if the
   * same request is answered twice, as by a phone that was restarted meanwhile, the one of the later connection counts, whole. Whichever connection the phone has by then:
   * on a mobile network a large photo can outlive several. A repeated one, sent as its answer got lost, is fine.
   */
  type Batch = { choice: string; turn: number; paths: string[] };
  const batches = new Map<string, Batch>();
  let delivered = "";
  async function upload(request: IncomingMessage, response: ServerResponse, params: URLSearchParams): Promise<void> {
    const id = params.get("id") ?? "";
    const index = Number(params.get("index"));
    const choice = params.get("choice") ?? "";
    const answeredIn = Number(params.get("turn"));
    const isDelivered = () => delivered === `${id} ${choice}`;
    if (isDelivered()) return json(response, 200, { ok: true });
    const gone = () => json(response, 409, { error: "The page is no longer asking for this file" });
    if (!choice || !chrome.current?.expectsFiles(id)) return gone();
    for (const other of batches.keys()) if (!chrome.current.expectsFiles(other)) batches.delete(other);
    const batch: Batch = batches.get(id) ?? { choice, turn: answeredIn, paths: [] };
    batches.set(id, batch);
    if (batch.choice !== choice) {
      if (index !== 0 || !(answeredIn > batch.turn)) return gone();
      Object.assign(batch, { choice, turn: answeredIn, paths: [] });
    }
    const folder = join(uploads, randomBytes(8).toString("hex"));
    mkdirSync(folder, { recursive: true });
    const name = basename(params.get("name") ?? "").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_") || "file";
    const path = join(folder, name);
    try {
      await pipeline(request, createWriteStream(path));
    } catch {
      return rmSync(folder, { recursive: true, force: true }); // The connection broke. The phone sends it again.
    }
    if (isDelivered()) return json(response, 200, { ok: true });
    // The page may have been closed, or have asked again, while this was on its way.
    const browser = chrome.current;
    if (batch.choice !== choice || !browser?.expectsFiles(id) || !(index >= 0 && index <= batch.paths.length)) return gone();
    batch.paths.length = index;
    batch.paths.push(path);
    if (params.has("last")) {
      if (!(await browser.setFiles(id, batch.paths, () => batch.choice === choice))) return gone();
      delivered = `${id} ${choice}`;
    }
    return json(response, 200, { ok: true });
  }

  const runtimeFile = join(stateDir, "runtime.json");
  const { promise: closed, resolve: resolveClosed } = Promise.withResolvers<void>();
  let closing = false;
  function close(): Promise<void> {
    if (closing) return closed;
    closing = true;
    void (async () => {
      clearTimeout(idleTimer);
      for (const socket of sockets.clients) socket.terminate();
      await chrome.close();
      http.closeAllConnections();
      http.close(() => {
        rmSync(runtimeFile, { force: true });
        resolveClosed();
      });
    })();
    return closed;
  }
  let published = false;
  writeFileSync(`${runtimeFile}.tmp`, JSON.stringify({ port, publicHost, adminSecret }), { mode: 0o600 });
  renameSync(`${runtimeFile}.tmp`, runtimeFile);
  return {
    port,
    auth,
    get browser() {
      return chrome.current;
    },
    ready: () => void (published = true),
    closed,
    close,
  };
}

function readViewport(params: URLSearchParams): Viewport | null {
  const [width, height, dpr] = ["width", "height", "dpr"].map((name) => Number(params.get(name)));
  return width && height && dpr && width > 0 && height > 0 && dpr > 0 ? { width, height, dpr } : null;
}

/** Its name changes with its content. Null if the app is not built, as in tests. */
function appScript(): string | null {
  const page = join(DIST, "index.html");
  return existsSync(page) ? (readFileSync(page, "utf8").match(/src="(\/assets\/[^"]+\.js)"/)?.[1] ?? null) : null;
}

function serveStatic(pathname: string, response: ServerResponse): void {
  const file = normalize(join(DIST, decodeURIComponent(pathname)));
  const isAsset = extname(file) !== "" && file.startsWith(DIST + sep) && existsSync(file);
  const path = isAsset ? file : join(DIST, "index.html");
  response.writeHead(200, {
    "Content-Type": TYPES[extname(path)] ?? "application/octet-stream",
    "Cache-Control": pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    "Content-Security-Policy":
      "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(readFileSync(path));
}

/** In parts if asked, as phones do to go on with a download after the network dropped. */
async function sendFile(path: string | undefined, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const file = path === undefined ? undefined : statSync(path, { throwIfNoEntry: false });
  if (!path || !file?.isFile()) return json(response, 404, { error: "That file is gone" });
  const { size } = file;
  const etag = `"${size}-${Math.round(file.mtimeMs)}"`;
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
  const whole = !range || (request.headers["if-range"] ?? etag) !== etag;
  const start = whole ? 0 : Number(range[1]);
  const end = whole || !range[2] ? size - 1 : Math.min(Number(range[2]), size - 1);
  if (!whole && start > end) {
    response.writeHead(416, { "Content-Range": `bytes */${size}` });
    return void response.end();
  }
  response.writeHead(whole ? 200 : 206, {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(basename(path)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
    "Content-Length": end - start + 1,
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(whole ? {} : { "Content-Range": `bytes ${start}-${end}/${size}` }),
  });
  if (size === 0) return void response.end();
  // The phone may stop it, or lose the network.
  await pipeline(createReadStream(path, { start, end }), response).catch(() => response.destroy());
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > MAX_BODY) throw new Error("Request body too large");
  }
  return body;
}

function parse<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

// A tab can vanish between a tap and its delivery, so a failed command is logged, not fatal.
const report = (error: Error) => console.error(error.message);
