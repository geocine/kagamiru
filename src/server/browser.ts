import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { BrowserState, ClientMessage, ServerMessage, TouchPoint, Viewport } from "../shared/protocol.ts";
import { Cdp } from "./cdp.ts";
import { PROJECT_ROOT } from "./config.ts";
import { resolveAddress } from "./url.ts";

const EXTENSION_ID = "ffcmgmlnljbjenofeekgifmfmndakjio"; // Follows from "key" in the extension manifest.
export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const DESKTOP_WIDTH = 1280;
const WORLD = "kagamiru";
const TAP_MS = 500;
const TAP_SLOP = 12;
const TITLE_POLL_MS = 1_500;
const AWAY = -20_000;
const PROFILE_WAIT_MS = 10_000;
const PAGE_SCRIPT = readFileSync(join(import.meta.dirname, "page.js"), "utf8");
const KEYS = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27 } as const;

type Page = {
  id: string;
  session: string;
  title: string;
  url: string;
  loading: boolean;
  openerId: string | undefined;
  back: boolean;
  forward: boolean;
};

export function findChrome(): string {
  const candidates = [
    process.env.KAGAMIRU_CHROME,
    ...[process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].map(
      (base) => base && join(base, "Google/Chrome/Application/chrome.exe"),
    ),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
  ];
  const found = candidates.find((path) => path && existsSync(path));
  if (!found) throw new Error("Google Chrome was not found. Set KAGAMIRU_CHROME to its path.");
  return found;
}

/**
 * After a crash the last Chrome can still be closing. Starting another on its profile would only open a window in
 * the old one, so wait. Chrome holds this file open while it runs, and Windows removes it when it ends.
 */
async function profileFree(profileDir: string): Promise<void> {
  for (const end = Date.now() + PROFILE_WAIT_MS; existsSync(join(profileDir, "lockfile")); ) {
    if (Date.now() > end) throw new Error("Another Chrome is still using the Kagamiru profile");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * The real Chrome and its tabs.
 * Emits "message" (ServerMessage for the phone), "capture" (the active tab or its size changed),
 * "frame" (JPEG fallback) and "exit".
 */
export class Browser extends EventEmitter {
  #process: ChildProcess;
  #cdp: Cdp;
  #pages = new Map<string, Page>();
  /** Session of a page or one of its cross-site frames, to the page it belongs to. */
  #owners = new Map<string, Page>();
  #activeId: string | null = null;
  #viewport: Viewport | null = null;
  #desktop = false;
  #screencast = false;
  #mobileAgent: object = {};
  #picker: { session: string; contextId: number } | null = null;
  #fileInput: { session: string; backendNodeId: number } | null = null;
  #dialogSession: string | null = null;
  #downloads = new Set<string>();
  #shown = false;
  #awayWindows = new Set<number>();
  #exited: Promise<void>;
  #touches: Promise<void> = Promise.resolve();
  #tap: { at: number; point: TouchPoint; inFrame: Promise<boolean> } | null = null;

  private constructor(process: ChildProcess) {
    super();
    this.#process = process;
    this.#cdp = new Cdp(process.stdio[3] as Writable, process.stdio[4] as Readable);
    this.#exited = new Promise((resolve) => {
      const ended = () => {
        this.#cdp.close();
        this.emit("exit");
        resolve();
      };
      process.once("exit", ended);
      process.once("error", ended); // It could not be started at all.
    });
    this.#listen();
  }

  static async launch(profileDir: string, extraArgs: string[] = []): Promise<Browser> {
    await profileFree(profileDir);
    const child = spawn(
      findChrome(),
      [
        "--remote-debugging-pipe",
        "--enable-unsafe-extension-debugging",
        `--allowlisted-extension-id=${EXTENSION_ID}`,
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--restore-last-session",
        "--hide-crash-restore-bubble",
        // Keep drawing at full speed while covered, minimized or behind the lock screen.
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-background-timer-throttling",
        "--disable-features=CalculateNativeWinOcclusion",
        // The debugging pipe makes Chrome tell sites a robot is in control (navigator.webdriver).
        // A person is, and sign-in pages turn robots away.
        "--disable-blink-features=AutomationControlled",
        "--window-size=1100,900",
        `--window-position=${AWAY},0`,
        ...extraArgs,
      ],
      // Hides Chrome's first window, not just consoles. It starts whenever a phone connects, and must not appear
      // in front of whoever is at the PC.
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true },
    );
    const browser = new Browser(child);
    try {
      await browser.#setup();
      return browser;
    } catch (error) {
      await browser.quit();
      throw error;
    }
  }

  async #setup(): Promise<void> {
    const { product } = await this.#cdp.send("Browser.getVersion");
    const version = String(product).split("/")[1] ?? "0";
    const major = version.split(".")[0];
    this.#mobileAgent = {
      userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`,
      platform: "Linux armv81",
      userAgentMetadata: {
        brands: ["Google Chrome", "Chromium"].map((brand) => ({ brand, version: major })),
        fullVersionList: ["Google Chrome", "Chromium"].map((brand) => ({ brand, version })),
        platform: "Android",
        platformVersion: "14.0.0",
        architecture: "",
        model: "",
        mobile: true,
      },
    };
    await this.#cdp.send("Extensions.loadUnpacked", { path: join(PROJECT_ROOT, "src", "extension") });
    await this.#cdp.send("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: true });
    await this.#cdp.send("Target.setDiscoverTargets", { discover: true, filter: [{ type: "page" }] });
    await this.#cdp.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: [{ type: "page" }],
    });
  }

  /** Starts the capture page, which connects back to the server at `port`. */
  async connectCapture(port: number, secret: string): Promise<void> {
    const args = `${JSON.stringify(String(port))}, ${JSON.stringify(secret)}`;
    // The worker shows up as a target before its script has run, so ask until it answers.
    const expression = `typeof connect === "function" && connect(${args}).then((activeId) => ({ activeId }))`;
    for (let attempt = 0; attempt < 50; attempt++) {
      const { targetInfos } = await this.#cdp.send("Target.getTargets", { filter: [{}] });
      const worker = targetInfos.find((t: any) => t.type === "service_worker" && t.url === `${EXTENSION_ORIGIN}/worker.js`);
      if (worker) {
        const { sessionId } = await this.#cdp.send("Target.attachToTarget", { targetId: worker.targetId, flatten: true });
        const { result, exceptionDetails } = await this.#cdp.send(
          "Runtime.evaluate",
          { expression, awaitPromise: true, returnByValue: true },
          sessionId,
        );
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? "The capture extension failed");
        await this.#cdp.send("Target.detachFromTarget", { sessionId });
        if (result.value) return this.#activate(result.value.activeId);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("The capture extension did not start");
  }

  async quit(): Promise<void> {
    const timer = setTimeout(() => this.#process.kill(), 5_000);
    this.#cdp.send("Browser.close").catch(() => {});
    await this.#exited;
    clearTimeout(timer);
  }

  /**
   * Windows hides only the first window Chrome shows (see `launch`). Any other, from the last session or a popup,
   * would appear on the PC, so all of them stay beyond every screen. Not minimized: Chrome restores and focuses a
   * minimized window when its capture starts.
   */
  async #tuckAway(targetId: string): Promise<void> {
    if (this.#shown) return;
    const { windowId, bounds } = await this.#cdp.send("Browser.getWindowForTarget", { targetId });
    if (this.#awayWindows.has(windowId)) return;
    this.#awayWindows.add(windowId);
    if (bounds.windowState !== "normal") await this.#setBounds(windowId, { windowState: "normal" });
    if (bounds.left !== AWAY) await this.#setBounds(windowId, { left: AWAY, top: 0 });
  }

  #setBounds(windowId: number, bounds: object): Promise<unknown> {
    return this.#cdp.send("Browser.setWindowBounds", { windowId, bounds });
  }

  /** Brings the browser up for whoever is at the PC, with the active tab in front. */
  async showWindow(): Promise<void> {
    this.#shown = true;
    for (const windowId of this.#awayWindows) {
      await this.#setBounds(windowId, { left: 80, top: 80 }).catch(() => {});
      // To Chrome a hidden window is already "normal", so only a change of state makes it appear.
      await this.#setBounds(windowId, { windowState: "minimized" }).catch(() => {});
      await this.#setBounds(windowId, { windowState: "normal" }).catch(() => {});
    }
    this.#awayWindows.clear();
    if (!this.#activeId) return;
    const { windowId, bounds } = await this.#cdp.send("Browser.getWindowForTarget", { targetId: this.#activeId });
    if (bounds.windowState === "minimized") await this.#setBounds(windowId, { windowState: "normal" });
    await this.#activeSend("Page.bringToFront");
  }

  get pid(): number | undefined {
    return this.#process.pid;
  }

  get downloading(): boolean {
    return this.#downloads.size > 0;
  }

  get activeId(): string | null {
    return this.#activeId;
  }

  /** What to ask of the capture: the phone's own pixels. */
  get captureSize(): { width: number; height: number } | null {
    if (!this.#viewport) return null;
    const even = (value: number) => Math.round(value / 2) * 2;
    return {
      width: even(this.#viewport.width * this.#viewport.dpr),
      height: even(this.#viewport.height * this.#viewport.dpr),
    };
  }

  get state(): BrowserState {
    const active = this.#active;
    return {
      tabs: [...this.#pages.values()].map(({ id, title, url }) => ({ id, title, url })),
      activeId: this.#activeId,
      loading: active?.loading ?? false,
      // Back on a fresh popup closes it, as on a phone.
      canGoBack: active !== undefined && (active.back || this.#pages.has(active.openerId ?? "")),
      canGoForward: active?.forward ?? false,
      desktop: this.#desktop,
    };
  }

  get #active(): Page | undefined {
    return this.#activeId ? this.#pages.get(this.#activeId) : undefined;
  }

  async handle(message: ClientMessage): Promise<void> {
    const page = this.#active;
    switch (message.type) {
      case "viewport":
        return this.setViewport(message.viewport);
      case "desktop":
        this.#desktop = message.on;
        await this.#emulateAll();
        this.#pushState();
        this.emit("capture");
        await this.#activeSend("Page.reload");
        return;
      case "newTab": {
        const url = message.url ? resolveAddress(message.url) : "about:blank";
        const { targetId } = await this.#cdp.send("Target.createTarget", { url, background: true });
        this.#activate(targetId);
        return;
      }
      case "activateTab":
        this.#activate(message.id);
        return;
      case "closeTab":
        if (this.#pages.has(message.id)) await this.#closeTab(message.id);
        return;
    }
    if (!page) return;
    const send = (method: string, params: object = {}) => this.#cdp.send(method, params, page.session);
    switch (message.type) {
      case "touch":
        return this.#touch(page, message.phase, message.points.map((point) => this.#toPage(point)));
      case "text":
        return this.#type(message.text, send);
      case "key": {
        const code = { key: message.key, code: message.key, windowsVirtualKeyCode: KEYS[message.key] };
        for (let i = 0; i < Math.min(message.count ?? 1, 1000); i++) {
          void send("Input.dispatchKeyEvent", {
            type: message.key === "Enter" ? "keyDown" : "rawKeyDown",
            ...code,
            ...(message.key === "Enter" ? { text: "\r" } : {}),
          }).catch(() => {});
          void send("Input.dispatchKeyEvent", { type: "keyUp", ...code }).catch(() => {});
        }
        return;
      }
      case "navigate": {
        const { errorText } = await send("Page.navigate", { url: resolveAddress(message.input) });
        if (errorText && errorText !== "net::ERR_ABORTED") this.#toast(`Could not open that page (${errorText})`);
        return;
      }
      case "history": {
        const { currentIndex, entries } = await send("Page.getNavigationHistory");
        const entry = entries[currentIndex + message.delta];
        if (entry) await send("Page.navigateToHistoryEntry", { entryId: entry.id });
        else if (message.delta === -1 && page.openerId && this.#pages.has(page.openerId)) await this.#closeTab(page.id);
        return;
      }
      case "reload":
        await send("Page.reload");
        return;
      case "stop":
        await send("Page.stopLoading");
        return;
      case "pick": {
        const picker = this.#picker;
        this.#picker = null;
        if (!picker) return;
        const args = [message.id, message.value, message.indexes].map((value) => JSON.stringify(value)).join(",");
        await this.#cdp.send(
          "Runtime.evaluate",
          { expression: `kagamiruPick(${args})`, contextId: picker.contextId, userGesture: true },
          picker.session,
        );
        return;
      }
      case "dialogReply":
        if (this.#dialogSession)
          await this.#cdp.send(
            "Page.handleJavaScriptDialog",
            { accept: message.accept, promptText: message.text ?? "" },
            this.#dialogSession,
          );
        return;
      case "fileCancel":
        this.#fileInput = null;
        return;
    }
  }

  /** Null hands the browser back to whoever sits at the PC, at its normal window size. */
  async setViewport(viewport: Viewport | null): Promise<void> {
    this.#viewport = viewport;
    await this.#emulateAll();
    if (!viewport) return;
    this.emit("capture");
    if (this.#screencast) await this.#startScreencast();
  }

  async setScreencast(on: boolean): Promise<void> {
    if (this.#screencast) await this.#activeSend("Page.stopScreencast");
    this.#screencast = on;
    if (on) await this.#startScreencast();
  }

  get expectsFiles(): boolean {
    return this.#fileInput !== null;
  }

  async setFiles(files: string[]): Promise<void> {
    const input = this.#fileInput;
    this.#fileInput = null;
    if (input) await this.#cdp.send("DOM.setFileInputFiles", { files, backendNodeId: input.backendNodeId }, input.session);
  }

  /**
   * Chrome misplaces touches inside another site's frame while a phone screen is emulated: they land off by
   * the frame's own offset times (1 - PC display scale / phone scale). Drags survive that, but a tap hits the
   * wrong thing, and sign-in, payment and CAPTCHA forms live in such frames. Mouse input is placed correctly,
   * so there a tap becomes a click.
   */
  #touch(page: Page, phase: string, points: TouchPoint[]): Promise<void> {
    const at = Date.now();
    const send = (method: string, params: object) => void this.#cdp.send(method, params, page.session).catch(() => {});
    this.#touches = this.#touches.then(async () => {
      const [first] = points;
      if (phase === "touchStart") {
        const single = first && points.length === 1 && this.#hasFrames(page);
        this.#tap = single ? { at, point: first, inFrame: this.#isInFrame(page, first) } : null;
      } else if (phase === "touchMove" && this.#tap && first) {
        const { x, y } = this.#tap.point;
        if (Math.hypot(first.x - x, first.y - y) > TAP_SLOP) this.#tap = null;
      } else if (phase === "touchEnd" && this.#tap) {
        const { point, inFrame, at: startedAt } = this.#tap;
        this.#tap = null;
        if (at - startedAt < TAP_MS && (await inFrame)) {
          send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
          const click = { x: point.x, y: point.y, button: "left", clickCount: 1 };
          send("Input.dispatchMouseEvent", { type: "mousePressed", ...click });
          send("Input.dispatchMouseEvent", { type: "mouseReleased", ...click });
          return;
        }
      }
      send("Input.dispatchTouchEvent", { type: phase, touchPoints: points });
    });
    return this.#touches;
  }

  #hasFrames(page: Page): boolean {
    return [...this.#owners].some(([session, owner]) => owner === page && session !== page.session);
  }

  async #isInFrame(page: Page, { x, y }: TouchPoint): Promise<boolean> {
    const send = (method: string, params: object = {}) => this.#cdp.send(method, params, page.session, 1_000);
    try {
      const { cssVisualViewport: view } = await send("Page.getLayoutMetrics");
      // Unlike elementFromPoint, this sees into closed shadow roots, where some CAPTCHAs sit.
      const { backendNodeId } = await send("DOM.getNodeForLocation", {
        x: Math.round(view.pageX + x / view.scale),
        y: Math.round(view.pageY + y / view.scale),
      });
      const { node } = await send("DOM.describeNode", { backendNodeId });
      return node.nodeName === "IFRAME";
    } catch {
      return false;
    }
  }

  #activeSend(method: string, params: object = {}): Promise<unknown> {
    const session = this.#active?.session;
    return session ? this.#cdp.send(method, params, session).catch(() => {}) : Promise.resolve();
  }

  #startScreencast(): Promise<unknown> {
    const size = this.captureSize;
    return this.#activeSend("Page.startScreencast", {
      format: "jpeg",
      quality: 70,
      maxWidth: size?.width,
      maxHeight: size?.height,
    });
  }

  #toPage({ id, x, y }: TouchPoint) {
    const scale = this.#desktop && this.#viewport ? DESKTOP_WIDTH / this.#viewport.width : 1;
    return { id, x: x * scale, y: y * scale };
  }

  async #type(text: string, send: (method: string, params?: object) => Promise<unknown>): Promise<void> {
    // One typed character goes in as a key press, because some sites only listen for those.
    if (/^[\x20-\x7e]$/.test(text)) {
      const upper = text.toUpperCase();
      const windowsVirtualKeyCode = /[A-Z0-9 ]/.test(upper) ? upper.charCodeAt(0) : 0;
      const key = { key: text, windowsVirtualKeyCode };
      void send("Input.dispatchKeyEvent", { type: "keyDown", ...key, text }).catch(() => {});
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
    } else {
      await send("Input.insertText", { text });
    }
  }

  #activate(id: string): void {
    if (this.#activeId === id || !this.#pages.has(id)) return;
    if (this.#screencast) void this.#activeSend("Page.stopScreencast");
    this.#activeId = id;
    this.#message({ type: "focus", field: null });
    this.#pushState();
    void this.#refreshHistory(this.#active!);
    this.emit("capture");
    if (this.#screencast) void this.#startScreencast();
  }

  async #closeTab(id: string): Promise<void> {
    // Chrome exits with its last tab.
    if (this.#pages.size === 1) await this.handle({ type: "newTab" });
    await this.#cdp.send("Target.closeTarget", { targetId: id });
  }

  async #emulateAll(): Promise<void> {
    await Promise.all([...this.#pages.values()].map((page) => this.#emulate(page.session).catch(() => {})));
  }

  async #emulate(session: string): Promise<void> {
    const send = (method: string, params: object = {}) => this.#cdp.send(method, params, session);
    const viewport = this.#viewport;
    if (!viewport) {
      await Promise.all([
        send("Emulation.clearDeviceMetricsOverride"),
        send("Emulation.setTouchEmulationEnabled", { enabled: false }),
        send("Emulation.setScrollbarsHidden", { hidden: false }),
        send("Emulation.setFocusEmulationEnabled", { enabled: false }),
        send("Emulation.setUserAgentOverride", { userAgent: "" }),
        send("Page.setInterceptFileChooserDialog", { enabled: false }),
      ]);
      return;
    }
    const scale = this.#desktop ? DESKTOP_WIDTH / viewport.width : 1;
    await Promise.all([
      send("Emulation.setDeviceMetricsOverride", {
        width: Math.round(viewport.width * scale),
        height: Math.round(viewport.height * scale),
        deviceScaleFactor: viewport.dpr / scale,
        mobile: !this.#desktop,
      }),
      send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }),
      send("Emulation.setScrollbarsHidden", { hidden: !this.#desktop }),
      // Fields keep their caret and focus while another window is in front on the PC.
      send("Emulation.setFocusEmulationEnabled", { enabled: true }),
      send("Emulation.setUserAgentOverride", this.#desktop ? { userAgent: "" } : this.#mobileAgent),
      send("Page.setInterceptFileChooserDialog", { enabled: true }),
    ]);
  }

  #listen(): void {
    const cdp = this.#cdp;
    cdp.on("Target.attachedToTarget", (event, parent) => void this.#attached(event, parent).catch(() => {}));
    cdp.on("Target.detachedFromTarget", ({ sessionId }) => this.#detached(sessionId));
    const updated = (info: { targetId: string; title: string; url: string }) => {
      const page = this.#pages.get(info.targetId);
      if (!page || (page.title === info.title && page.url === info.url)) return;
      page.title = info.title;
      page.url = info.url;
      this.#pushState();
      void this.#refreshHistory(page);
    };
    cdp.on("Target.targetInfoChanged", ({ targetInfo }) => updated(targetInfo));
    // Chrome sends no event when only the title changes.
    const titles = setInterval(async () => {
      if (!this.#viewport) return;
      const result = await cdp.send("Target.getTargets", { filter: [{ type: "page" }] }).catch(() => null);
      result?.targetInfos.forEach(updated);
    }, TITLE_POLL_MS);
    this.once("exit", () => clearInterval(titles));
    const loading = (value: boolean) => (event: any, session: string) => {
      const page = this.#owners.get(session);
      if (!page || page.session !== session || event.frameId !== page.id || page.loading === value) return;
      page.loading = value;
      this.#pushState();
      void this.#refreshHistory(page);
    };
    cdp.on("Page.frameStartedLoading", loading(true));
    cdp.on("Page.frameStoppedLoading", loading(false));
    cdp.on("Page.frameNavigated", ({ frame }, session: string) => void this.#bindFrame(session, frame.id));
    cdp.on("Runtime.bindingCalled", ({ payload, executionContextId }, session: string) => {
      if (!this.#isActive(session)) return;
      const message = JSON.parse(payload) as ServerMessage;
      if (message.type === "picker") this.#picker = { session, contextId: executionContextId };
      this.#message(message);
    });
    cdp.on("Page.javascriptDialogOpening", ({ type, message, defaultPrompt }, session: string) => {
      if (!this.#viewport) return;
      const page = this.#owners.get(session);
      if (page) this.#activate(page.id);
      this.#dialogSession = session;
      this.#message({ type: "dialog", kind: type, message, defaultText: defaultPrompt ?? "" });
    });
    cdp.on("Page.javascriptDialogClosed", () => {
      this.#dialogSession = null;
      this.#message({ type: "dialogClosed" });
    });
    cdp.on("Page.fileChooserOpened", ({ mode, backendNodeId }, session: string) => {
      if (!this.#isActive(session) || !backendNodeId) return;
      this.#fileInput = { session, backendNodeId };
      this.#message({ type: "file", multiple: mode === "selectMultiple" });
    });
    cdp.on("Browser.downloadWillBegin", ({ guid, suggestedFilename }) => {
      this.#downloads.add(guid);
      this.#toast(`Downloading ${suggestedFilename} to the PC`);
    });
    cdp.on("Browser.downloadProgress", ({ guid, state }) => {
      if (state !== "inProgress") this.#downloads.delete(guid);
      if (state === "completed") this.#toast("Download finished on the PC");
    });
    cdp.on("Page.screencastFrame", ({ data, sessionId }, session: string) => {
      // Chrome sends the next frame once this one is acknowledged, so a slow link gets fewer, not older, frames.
      const done = () => void cdp.send("Page.screencastFrameAck", { sessionId }, session).catch(() => {});
      if (this.#screencast && this.#isActive(session)) this.emit("frame", Buffer.from(data, "base64"), done);
      else done();
    });
  }

  async #attached({ sessionId, targetInfo }: any, parentSession?: string): Promise<void> {
    if (targetInfo.type !== "page" && targetInfo.type !== "iframe") return; // The capture worker, from connectCapture.
    const send = (method: string, params: object = {}) => this.#cdp.send(method, params, sessionId);
    const isPage = targetInfo.type === "page";
    const owner = parentSession ? this.#owners.get(parentSession) : undefined;
    const usable = isPage ? !/^(devtools|chrome-extension):/.test(targetInfo.url) : owner !== undefined;
    if (!usable) {
      await send("Runtime.runIfWaitingForDebugger");
      await this.#cdp.send("Target.detachFromTarget", { sessionId });
      return;
    }
    const page: Page = owner ?? {
      id: targetInfo.targetId,
      session: sessionId,
      title: targetInfo.title,
      url: targetInfo.url,
      loading: false,
      openerId: targetInfo.openerId,
      back: false,
      forward: false,
    };
    this.#owners.set(sessionId, page);
    if (isPage) this.#pages.set(page.id, page);
    // Queued on the pipe in order, so all of it applies before the page runs.
    const ready = Promise.allSettled([
      send("Page.enable"),
      send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_SCRIPT, worldName: WORLD, runImmediately: true }),
      send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "iframe" }],
      }),
      ...(isPage && this.#viewport ? [this.#emulate(sessionId)] : []),
      send("Runtime.runIfWaitingForDebugger"),
    ]);
    if (isPage) {
      void this.#tuckAway(page.id).catch(() => {});
      const openedByActive = page.openerId !== undefined && page.openerId === this.#activeId;
      if (this.#activeId === null || openedByActive) this.#activate(page.id);
      else this.#pushState();
    }
    await ready;
    // A tab from the last session is already loaded, so its frames will not navigate now.
    const { frameTree } = await send("Page.getFrameTree");
    const bindTree = ({ frame, childFrames }: any): void => {
      void this.#bindFrame(sessionId, frame.id);
      childFrames?.forEach(bindTree);
    };
    bindTree(frameTree);
  }

  /**
   * Lets the page script in this frame report back. Bindings by world name need Runtime.enable,
   * which pages can detect and sign-in pages can take for a bot, so find the world and bind it directly.
   */
  async #bindFrame(session: string, frameId: string): Promise<void> {
    try {
      const { executionContextId } = await this.#cdp.send("Page.createIsolatedWorld", { frameId, worldName: WORLD }, session);
      await this.#cdp.send("Runtime.addBinding", { name: "kagamiruReport", executionContextId }, session);
    } catch {
      // The frame navigated or closed meanwhile; its next page gets its own binding.
    }
  }

  #detached(session: string): void {
    const page = this.#owners.get(session);
    this.#owners.delete(session);
    if (!page || page.session !== session) return;
    this.#pages.delete(page.id);
    if (this.#activeId !== page.id) return this.#pushState();
    this.#activeId = null;
    const next = (page.openerId && this.#pages.get(page.openerId)) || [...this.#pages.values()].at(-1);
    if (next) this.#activate(next.id);
    else this.#pushState();
  }

  async #refreshHistory(page: Page): Promise<void> {
    const history = await this.#cdp.send("Page.getNavigationHistory", {}, page.session).catch(() => null);
    if (!history) return;
    const back = history.currentIndex > 0;
    const forward = history.currentIndex < history.entries.length - 1;
    if (back === page.back && forward === page.forward) return;
    page.back = back;
    page.forward = forward;
    this.#pushState();
  }

  #isActive(session: string): boolean {
    return this.#activeId !== null && this.#owners.get(session)?.id === this.#activeId;
  }
  #toast(text: string): void {
    this.#message({ type: "toast", text });
  }
  #pushState(): void {
    this.#message({ type: "state", state: this.state });
  }
  #message(message: ServerMessage): void {
    this.emit("message", message);
  }
}
