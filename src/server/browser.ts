import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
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
const HOLD_MS = 500;
const TAP_SLOP = 12;
const TITLE_POLL_MS = 1_500;
const AWAY = -20_000;
const PROFILE_WAIT_MS = 10_000;
const PAGE_CHECK_MS = 8_000;
/** Unanswered checks in a row, each of 15 seconds, before Chrome counts as stuck. */
const MAX_SILENCE = 3;
/** Event by which the page's world tells ours what was copied. No page can know its name beforehand. */
const COPIED = randomUUID();
const PAGE_SCRIPT = readFileSync(join(import.meta.dirname, "page.js"), "utf8").replace("__COPIED__", COPIED);
/** Runs in the page's own world, as only there navigator.clipboard is seen being used. */
const TELL_COPIED = `(() => {
  const { prototype } = globalThis.Clipboard ?? {};
  if (!prototype) return;
  const tell = (detail) => dispatchEvent(new CustomEvent("${COPIED}", { detail }));
  const watch = (name, read) => (prototype[name] = new Proxy(prototype[name], {
    apply(target, self, args) {
      const result = Reflect.apply(target, self, args);
      result.then(() => read(args[0])).then(tell).catch(() => {});
      return result;
    },
  }));
  watch("writeText", String);
  watch("write", async (items) => {
    for (const item of items) if (item.types.includes("text/plain")) return (await item.getType("text/plain")).text();
  });
})()`;
/**
 * These open a window on the PC that a phone can neither see nor answer. Sites check for them, as Firefox and Safari
 * have none, and then use an ordinary file field or download, which do work from a phone.
 */
const NO_FILE_PICKERS = "for (const name of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) delete globalThis[name]";
const KEYS = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27 } as const;

type Send = (method: string, params?: object) => Promise<unknown>;

type Page = {
  id: string;
  session: string;
  title: string;
  url: string;
  /** The same, but only as navigation events tell. `url` can be ahead of them. */
  location: string;
  /** How often it went to another address. */
  moves: number;
  loading: boolean;
  openerId: string | undefined;
  back: boolean;
  forward: boolean;
  desktop: boolean;
  crashed: boolean;
  /** Does not react. Unlike a crashed page it may recover. */
  hung: boolean;
};

/** Something a page waits to have answered. Kept while no phone is there, for the one that connects next. */
type Prompt = {
  session: string;
  page: Page | undefined;
  message: Extract<ServerMessage, { type: "dialog" | "signIn" | "file" }>;
  /** For a file: the field it goes in. Holding it keeps the page from discarding one it never displayed. */
  input?: string;
  /** And the address the page had then, in its own words. */
  address?: string;
  /** For Chrome's sign-in box: which kind. */
  dialogType?: string;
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
  #screencast = false;
  #mobileAgent: object = {};
  #picker: { session: string; contextId: number } | null = null;
  /** Where the field with the focus is. */
  #focused: { session: string; contextId: number } | null = null;
  /** Of the page in front, the frame that had it last. */
  #lastFocused: { session: string; contextId: number } | null = null;
  #prompts = new Map<string, Prompt>();
  /** Names of those on their way, by id. */
  #downloads = new Map<string, string>();
  #shown = false;
  #restored = new Set<string>();
  #fitted = "";
  #awayWindows = new Set<number>();
  #exited: Promise<void>;
  #touches: Promise<void> = Promise.resolve();
  #placing = new WeakMap<Page, NodeJS.Timeout>();
  #checking = false;
  /** The page that has fingers on it. */
  #touching: string | null = null;
  /** A finger that stays where it is. Chrome on a PC takes that for a tap, so it is told here. */
  #hold: { timer: NodeJS.Timeout; at: TouchPoint } | null = null;
  /** The finger brought up a menu on the phone, so the page gets no more of it. */
  #spent = false;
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

  /** `viewport` is the phone it opens for, so tabs from the last session load at its size. */
  static async launch(profileDir: string, extraArgs: string[] = [], viewport: Viewport | null = null): Promise<Browser> {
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
        "--disable-features=CalculateNativeWinOcclusion,BackForwardCache",
        // The debugging pipe makes Chrome tell sites a robot is in control (navigator.webdriver).
        // A person is, and sign-in pages turn robots away.
        "--disable-blink-features=AutomationControlled",
        "--window-size=1100,900",
        `--window-position=${AWAY},0`,
        // While it streams a tab, Chrome draws it at twice this, so at the phone's own scale. See #setSize.
        ...(viewport ? [`--force-device-scale-factor=${viewport.dpr / 2}`] : []),
        // Has the phone show each frame at once, as game streaming does, rather than hold it back to even out the network.
        "--force-fieldtrials=WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/",
        ...extraArgs,
      ],
      // Hides Chrome's first window, not just consoles. It starts whenever a phone connects, and must not appear
      // in front of whoever is at the PC.
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true },
    );
    const browser = new Browser(child);
    browser.#viewport = viewport;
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
        if (result.value) {
          this.#activate(result.value.activeId);
          this.#restored = new Set(this.#pages.keys());
          this.#asPhone();
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("The capture extension did not start");
  }

  /**
   * Chrome asks for the tabs of the last session before it can be told to act as a phone, so some sites send their
   * desktop page. Asks again once such a tab is in front. A page that says it fits a phone is left alone.
   */
  #asPhone(): void {
    const page = this.#active;
    if (!page || !this.#viewport || !this.#restored.delete(page.id) || page.desktop) return;
    const expression = `/width\\s*=\\s*device-width/.test(document.querySelector("meta[name=viewport]")?.content)`;
    // Not waited for: a slow page must not hold up the picture.
    this.#cdp
      .send("Runtime.evaluate", { expression, returnByValue: true }, page.session)
      .then(({ result }) => (result.value ? undefined : this.#askAgain(page)))
      .catch(() => {});
  }

  /**
   * Gets the page again from its address. Never Page.reload, which repeats a form that was sent, such as a payment,
   * and Chrome does not say reliably which pages came from one.
   */
  async #askAgain(page: Page): Promise<void> {
    const { currentIndex, entries } = await this.#cdp.send("Page.getNavigationHistory", {}, page.session);
    const entry = entries[currentIndex];
    if (/^https?:/.test(entry?.url) && entry.transitionType !== "form_submit")
      await this.#cdp.send("Page.navigate", { url: entry.url }, page.session);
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
      // Filling the screen, as at the phone's scale the window can be larger than it.
      await this.#setBounds(windowId, { windowState: "maximized" }).catch(() => {});
    }
    this.#awayWindows.clear();
    if (!this.#activeId) return;
    const { windowId, bounds } = await this.#cdp.send("Browser.getWindowForTarget", { targetId: this.#activeId });
    if (bounds.windowState === "minimized") await this.#setBounds(windowId, { windowState: "normal" });
    await this.#activeSend("Page.bringToFront");
    if (this.#viewport) await this.#refit();
    else await this.#emulateAll(); // No phone: whoever is at the PC gets normal pages.
  }

  /** Puts it away again. The phone goes on. */
  async hideWindow(): Promise<void> {
    this.#shown = false;
    for (const id of this.#pages.keys()) await this.#tuckAway(id).catch(() => {});
    await this.#refit();
  }

  /** A change to its window gives the page the window's size, and the phone would see all of it. Back to phone size. */
  async #refit(): Promise<void> {
    if (!this.#activeId || !this.#viewport) return;
    const { bounds } = await this.#cdp.send("Browser.getWindowForTarget", { targetId: this.#activeId });
    const now = JSON.stringify([this.#activeId, bounds.width, bounds.height, bounds.windowState]);
    if (now === this.#fitted) return;
    this.#fitted = now;
    await this.#activeSend("Emulation.clearDeviceMetricsOverride");
    await this.#emulateAll();
    this.emit("capture");
  }

  get pid(): number | undefined {
    return this.#process.pid;
  }

  get downloading(): boolean {
    return this.#downloads.size > 0;
  }

  /** The newest unanswered question of the page in front. */
  get prompt(): ServerMessage | null {
    return [...this.#prompts.values()].findLast(({ page }) => page?.id === this.#activeId)?.message ?? null;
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
      desktop: active?.desktop ?? false,
      crashed: active !== undefined && (active.crashed || active.hung),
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
      case "desktop":
        page.desktop = message.on;
        await this.#emulateAll();
        this.#pushState();
        this.emit("capture");
        return this.#askAgain(page);
      case "touch":
        return this.#touch(page, message.phase, message.points.map((point) => this.#toPage(page, point)));
      case "text":
        return this.#type(message.text, send);
      case "paste":
        return this.#paste(message.text, send);
      case "key":
        return this.#press(message.key, send);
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
        // Ends a script that never does, or the page would not get around to loading.
        if (page.hung) await send("Runtime.terminateExecution");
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
      case "signInReply": {
        const prompt = this.#prompts.get(message.id);
        if (!prompt) return;
        const { session, dialogType } = prompt;
        if (message.type === "dialogReply") {
          const reply = { accept: message.accept, promptText: message.text ?? "" };
          await this.#cdp.send("Page.handleJavaScriptDialog", reply, session);
          return;
        }
        const dialogId = message.id;
        const fedCm = (method: string, params: object = {}) => this.#cdp.send(`FedCm.${method}`, { dialogId, ...params }, session);
        if (!message.accept) await fedCm("dismissDialog", { triggerCooldown: false });
        else if (message.account !== null) await fedCm("selectAccount", { accountIndex: message.account });
        else await fedCm("clickDialogButton", { dialogButton: dialogType === "Error" ? "ErrorGotIt" : "ConfirmIdpLoginContinue" });
        return;
      }
      case "fileCancel": {
        const { session, input } = this.#prompts.get(message.id) ?? {};
        // As Chrome does, for a page that waits for either.
        const functionDeclaration = "function () { this.dispatchEvent(new Event('cancel', { bubbles: true })) }";
        if (input) void this.#cdp.send("Runtime.callFunctionOn", { objectId: input, functionDeclaration }, session).catch(() => {});
        this.#answered(message.id);
        return;
      }
    }
  }

  /** Null when the phone leaves. */
  async setViewport(viewport: Viewport | null): Promise<void> {
    if (!viewport) this.releaseTouch();
    // Chrome was started at this size already. Setting it again would start the picture twice.
    else if (JSON.stringify(viewport) === JSON.stringify(this.#viewport)) return;
    this.#viewport = viewport;
    // Unseen pages stay as they are. At the window's size they would zoom to fill it, and be saved that way.
    if (viewport || this.#shown) await this.#emulateAll();
    if (!viewport) return;
    this.#asPhone();
    this.emit("capture");
    if (this.#screencast) await this.#startScreencast();
  }

  async setScreencast(on: boolean): Promise<void> {
    if (this.#screencast) await this.#activeSend("Page.stopScreencast");
    this.#screencast = on;
    if (on) await this.#startScreencast();
  }

  /** Whether the page still waits for the files asked for under this id. */
  expectsFiles(id: string): boolean {
    return this.#prompts.get(id)?.message.type === "file";
  }

  async #addressOf({ session }: Page): Promise<string> {
    const { result } = await this.#cdp.send("Runtime.evaluate", { expression: "location.href", returnByValue: true }, session);
    return result.value;
  }

  /** False if the page has moved on, as to another conversation, or `wanted` no longer holds. */
  async setFiles(id: string, files: string[], wanted: () => boolean): Promise<boolean> {
    const page = this.#prompts.get(id)?.page;
    if (!page) return false;
    // Chrome may not have told of a move yet. The page itself knows.
    const address = await this.#addressOf(page);
    const prompt = this.#prompts.get(id);
    if (!prompt || address !== prompt.address || !wanted()) return false;
    const { session, input } = prompt;
    // Sent first: answering lets go of the field.
    const done = this.#cdp.send("DOM.setFileInputFiles", { files, objectId: input }, session);
    this.#answered(id);
    await done;
    return true;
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
    this.#touching = points.length ? page.session : null;
    if (phase === "touchStart" && points.length === 1) this.#spent = false;
    if (this.#spent) return this.#touches;
    const [finger] = points;
    if (phase !== "touchMove" || !this.#hold || !finger || Math.hypot(finger.x - this.#hold.at.x, finger.y - this.#hold.at.y) > TAP_SLOP) {
      clearTimeout(this.#hold?.timer);
      this.#hold = null;
    }
    if (phase === "touchStart" && finger && points.length === 1) {
      // Leads to a contextmenu event, which page.js answers with a "context" message if there is something to offer.
      const click = { x: finger.x, y: finger.y, button: "right", clickCount: 1 };
      const timer = setTimeout(() => {
        send("Input.dispatchMouseEvent", { type: "mousePressed", ...click });
        send("Input.dispatchMouseEvent", { type: "mouseReleased", ...click });
      }, HOLD_MS);
      this.#hold = { timer, at: finger };
    }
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

  /** Lifts fingers whose phone or tab is gone. Chrome would take the next tap for one more finger. */
  releaseTouch(): void {
    clearTimeout(this.#hold?.timer);
    this.#hold = null;
    const session = this.#touching;
    this.#touching = null;
    if (!session) return;
    this.#touches = this.#touches.then(() => {
      this.#tap = null;
      void this.#cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] }, session).catch(() => {});
    });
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

  #toPage({ desktop }: Page, { id, x, y }: TouchPoint) {
    const scale = desktop && this.#viewport ? DESKTOP_WIDTH / this.#viewport.width : 1;
    return { id, x: x * scale, y: y * scale };
  }

  async #type(text: string, send: Send): Promise<void> {
    if (!this.#focused && this.#lastFocused) {
      const { session, contextId } = this.#lastFocused;
      await this.#cdp.send("Runtime.evaluate", { expression: "kagamiruRefocus()", contextId }, session).catch(() => {});
    }
    const enter = text.endsWith("\n");
    const body = enter ? text.slice(0, -1) : text;
    // Only as a paste do editors keep line breaks, and chats not send at the first one.
    if (body.includes("\n")) await this.#paste(body, send);
    // Something short goes in as key presses: some sites listen for those, or move to the next box after each.
    else if (/^[\x20-\x7e]{1,32}$/.test(body)) for (const character of body) this.#typeKey(character, send);
    else if (body) await send("Input.insertText", { text: body });
    if (!enter) return;
    // Gives the page time to take in the text, before it is told to act on it.
    await new Promise((resolve) => setTimeout(resolve, 100));
    this.#press("Enter", send);
  }

  #typeKey(text: string, send: Send): void {
    const upper = text.toUpperCase();
    const windowsVirtualKeyCode = /[A-Z0-9 ]/.test(upper) ? upper.charCodeAt(0) : 0;
    const key = { key: text, windowsVirtualKeyCode };
    void send("Input.dispatchKeyEvent", { type: "keyDown", ...key, text }).catch(() => {});
    void send("Input.dispatchKeyEvent", { type: "keyUp", ...key }).catch(() => {});
  }

  #press(key: keyof typeof KEYS, send: Send): void {
    const code = { key, code: key, windowsVirtualKeyCode: KEYS[key] };
    const down = key === "Enter" ? { type: "keyDown", text: "\r" } : { type: "rawKeyDown" };
    void send("Input.dispatchKeyEvent", { ...down, ...code }).catch(() => {});
    void send("Input.dispatchKeyEvent", { type: "keyUp", ...code }).catch(() => {});
  }

  async #paste(text: string, send: Send): Promise<void> {
    const { session, contextId } = this.#focused ?? {};
    const expression = `kagamiruPaste(${JSON.stringify(text)})`;
    const pasted = session && (await this.#cdp.send("Runtime.evaluate", { expression, contextId, userGesture: true }, session).catch(() => null));
    if (!pasted?.result?.value) await send("Input.insertText", { text });
  }

  #activate(id: string): void {
    if (this.#activeId === id || !this.#pages.has(id)) return;
    this.releaseTouch();
    if (this.#screencast) void this.#activeSend("Page.stopScreencast");
    this.#activeId = id;
    this.#focused = this.#lastFocused = null;
    this.#message({ type: "focus", field: null });
    this.#pushState();
    void this.#refreshHistory(this.#active!);
    this.emit("capture");
    if (this.#screencast) void this.#startScreencast();
    this.#asPhone();
    if (this.prompt) this.#message(this.prompt);
  }

  async #closeTab(id: string): Promise<void> {
    // Chrome exits with its last tab.
    if (this.#pages.size === 1) await this.handle({ type: "newTab" });
    const page = this.#pages.get(id);
    // Lets the page ask about unsaved changes first. A crashed one cannot.
    if (page && !page.crashed) await this.#cdp.send("Page.close", {}, page.session);
    else await this.#cdp.send("Target.closeTarget", { targetId: id });
  }

  /** Done once the page in front is. Others follow, as one that is busy would hold up the picture. */
  async #emulateAll(): Promise<void> {
    const pages = [...this.#pages.values()].map((page) => ({ page, done: this.#emulate(page).catch(() => {}) }));
    for (const [session, page] of this.#owners)
      if (session !== page.session) void this.#emulateFrame(session, page).catch(() => {});
    await pages.find(({ page }) => page.id === this.#activeId)?.done;
  }

  /**
   * A tab that has not been in front yet, such as a new one or one from the last session, takes the size of its window
   * when it first gets there, and forgets the phone's. The phone would then see the whole window.
   */
  async shown(id: string): Promise<void> {
    const page = this.#pages.get(id);
    if (page) await this.#setSize(page);
  }

  /**
   * Leaves the scale (0) to Chrome. One set here would apply to the page but not to frames of other sites inside it,
   * which would then fill only a part of their place.
   */
  async #setSize({ session, desktop }: Page, zoom = 1): Promise<void> {
    if (!this.#viewport) return;
    const { width, height } = this.#viewport;
    const scale = desktop ? DESKTOP_WIDTH / width : 1;
    const size = { width: Math.round(width * scale), height: Math.round(height * scale), deviceScaleFactor: 0 };
    await this.#cdp.send("Emulation.setDeviceMetricsOverride", { ...size, scale: zoom, mobile: !desktop }, session);
  }

  /**
   * Chrome now and then misses where a new frame of another site is, and gives its touches to the page around it until
   * something moves. So everything moves by a hair and back, which the page itself does not notice.
   */
  #placeFrames(page: Page): void {
    clearTimeout(this.#placing.get(page));
    const place = async (again: boolean) => {
      await this.#setSize(page, 0.998);
      await new Promise((resolve) => setTimeout(resolve, 60));
      await this.#setSize(page);
      if (again) this.#placing.set(page, setTimeout(run, 1_000, false));
    };
    const run = (again: boolean) => void place(again).catch(() => {});
    this.#placing.set(page, setTimeout(run, 200, true));
  }

  /** A frame of another site has a session of its own, and settings that do not come from its page. */
  async #emulateFrame(session: string, { desktop }: Page): Promise<void> {
    const enabled = this.#viewport !== null;
    await Promise.all([
      this.#cdp.send("Page.setInterceptFileChooserDialog", { enabled }, session),
      this.#cdp.send("Emulation.setScrollbarsHidden", { hidden: enabled && !desktop }, session),
    ]);
  }

  async #emulate(page: Page): Promise<void> {
    const { session, desktop } = page;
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
    await Promise.all([
      this.#setSize(page),
      send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }),
      send("Emulation.setScrollbarsHidden", { hidden: !desktop }),
      // Fields keep their caret and focus while another window is in front on the PC.
      send("Emulation.setFocusEmulationEnabled", { enabled: true }),
      send("Emulation.setUserAgentOverride", desktop ? { userAgent: "" } : this.#mobileAgent),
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
      const moved = page.url !== info.url;
      page.title = info.title;
      page.url = info.url;
      this.#pushState();
      if (moved) void this.#refreshHistory(page);
    };
    cdp.on("Target.targetInfoChanged", ({ targetInfo }) => updated(targetInfo));
    // Chrome sends no event when only the title changes.
    let polling = false;
    let silence = 0;
    const titles = setInterval(async () => {
      if (!this.#viewport || polling) return;
      polling = true;
      const result = await cdp.send("Target.getTargets", { filter: [{ type: "page" }] }).catch(() => null);
      polling = false;
      silence = result ? 0 : silence + 1;
      if (silence === MAX_SILENCE) {
        console.error("Chrome does not answer any more, so it is started again");
        this.#process.kill();
      }
      result?.targetInfos.forEach(updated);
      void this.#checkPage();
      if (this.#shown) await this.#refit().catch(() => {}); // Someone at the PC may have resized the window.
      // Whatever else may cost the page its phone size. It cannot tell itself, and does not notice if nothing changes.
      const page = this.#active;
      if (page) void this.#setSize(page).catch(() => {});
    }, TITLE_POLL_MS);
    this.once("exit", () => clearInterval(titles));
    const loading = (value: boolean) => (event: any, session: string) => {
      const page = this.#owners.get(session);
      if (page && page.session !== session && !value) this.#placeFrames(page);
      if (!page || page.session !== session || event.frameId !== page.id || page.loading === value) return;
      page.loading = value;
      if (value) page.crashed = page.hung = false;
      this.#pushState();
      void this.#refreshHistory(page);
    };
    cdp.on("Page.frameStartedLoading", loading(true));
    cdp.on("Page.frameStoppedLoading", loading(false));
    cdp.on("Target.targetCrashed", ({ targetId }) => {
      const page = this.#pages.get(targetId);
      if (!page) return;
      page.crashed = true;
      page.loading = false;
      this.#drop((prompt) => prompt.page === page);
      this.#pushState();
    });
    cdp.on("Page.frameNavigated", ({ frame }, session: string) => {
      void this.#bindFrame(session, frame.id);
      const page = this.#owners.get(session);
      // The field that asked for files went with its page.
      if (page?.id !== frame.id) return;
      if (this.#focused && this.#isActive(session)) {
        this.#focused = null;
        this.#message({ type: "focus", field: null });
      }
      page!.location = frame.url + (frame.urlFragment ?? "");
      page!.moves++;
      this.#dropFiles(page!);
    });
    // A chat site moves between conversations without loading a page, and often keeps the same field.
    cdp.on("Page.navigatedWithinDocument", ({ frameId, url }, session: string) => {
      const page = this.#owners.get(session);
      if (page?.id !== frameId || page!.location === url) return;
      page!.location = url;
      page!.moves++;
      this.#dropFiles(page!);
    });
    cdp.on("Runtime.bindingCalled", ({ payload, executionContextId }, session: string) => {
      const message = JSON.parse(payload) as ServerMessage;
      if (message.type === "picker" && !this.#viewport) {
        // Someone at the PC, with no phone to show it on.
        const expression = `kagamiruOpen(${message.picker.id})`;
        void cdp.send("Runtime.evaluate", { expression, contextId: executionContextId, userGesture: true }, session).catch(() => {});
        return;
      }
      if (!this.#isActive(session)) return;
      if (message.type === "context" && this.#touching) {
        this.releaseTouch();
        this.#spent = true;
      }
      if (message.type === "focus") {
        // Frames report on their own, so one can say it lost the focus after another said it has it.
        const { session: holder, contextId } = this.#focused ?? {};
        if (!message.field && holder && (holder !== session || contextId !== executionContextId)) return;
        this.#focused = message.field && { session, contextId: executionContextId };
        this.#lastFocused = this.#focused ?? this.#lastFocused;
      }
      if (message.type === "picker") this.#picker = { session, contextId: executionContextId };
      this.#message(message);
    });
    cdp.on("Page.javascriptDialogOpening", ({ type, message, defaultPrompt }, session: string) => {
      this.#ask({ session, message: { type: "dialog", id: randomUUID(), kind: type, message, defaultText: defaultPrompt ?? "" } });
    });
    cdp.on("Page.javascriptDialogClosed", (_event, session: string) =>
      this.#drop((prompt) => prompt.session === session && prompt.message.type === "dialog"),
    );
    // "Sign in with Google" and others can use Chrome's own account box. It is not part of the page, so not in the picture.
    cdp.on("FedCm.dialogShown", ({ dialogId, dialogType, accounts, title, subtitle }, session: string) => {
      if (dialogType === "AutoReauthn") return; // Only says who is being signed in.
      console.log(`Sign-in box: ${dialogType}, ${accounts.length} account(s)`);
      const account = ({ name, email, loginState }: any) => ({ name, email, isNew: loginState === "SignUp" });
      const signIn = {
        id: dialogId,
        title: [title, subtitle].filter(Boolean).join(" "),
        accounts: dialogType === "AccountChooser" ? accounts.map(account) : [],
      };
      this.#ask({ session, dialogType, message: { type: "signIn", signIn } });
    });
    cdp.on("FedCm.dialogClosed", ({ dialogId }) => this.#answered(dialogId));
    cdp.on("Page.fileChooserOpened", async ({ mode, backendNodeId }, session: string) => {
      const page = this.#owners.get(session);
      if (!page || !this.#isActive(session) || !backendNodeId) return;
      const { moves } = page;
      const [described, resolved, address] = await Promise.all([
        cdp.send("DOM.describeNode", { backendNodeId }, session).catch(() => null),
        cdp.send("DOM.resolveNode", { backendNodeId }, session).catch(() => null),
        this.#addressOf(page).catch(() => ""),
      ]);
      if (!resolved) return;
      const input = resolved.object.objectId;
      if (page.moves !== moves) return void cdp.send("Runtime.releaseObject", { objectId: input }, session).catch(() => {});
      const attributes: string[] = described?.node.attributes ?? [];
      const at = attributes.findIndex((name, index) => index % 2 === 0 && name === "accept");
      const accept = at === -1 ? "" : (attributes[at + 1] ?? "");
      // Each request replaces the last, and has an id of its own, so files meant for that one cannot end up here.
      this.#dropFiles(page);
      // The server fills in the turn.
      this.#ask({ session, input, address, message: { type: "file", id: randomUUID(), multiple: mode === "selectMultiple", accept, turn: 0 } });
    });
    cdp.on("Browser.downloadWillBegin", ({ guid, suggestedFilename }) => {
      this.#downloads.set(guid, suggestedFilename);
      this.#toast(`Downloading ${suggestedFilename}…`);
    });
    cdp.on("Browser.downloadProgress", ({ guid, state, filePath }) => {
      const name = this.#downloads.get(guid);
      if (state === "inProgress" || name === undefined) return;
      this.#downloads.delete(guid);
      if (state === "canceled") this.#toast(`${name} was not downloaded`);
      else if (filePath) this.emit("download", guid, filePath);
      else this.#toast(`${name} is on the PC`);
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
      location: targetInfo.url,
      moves: 0,
      loading: false,
      openerId: targetInfo.openerId,
      back: false,
      forward: false,
      desktop: this.#pages.get(targetInfo.openerId)?.desktop ?? false,
      crashed: false,
      hung: false,
    };
    this.#owners.set(sessionId, page);
    if (isPage) this.#pages.set(page.id, page);
    // Queued on the pipe in order, so all of it applies before the page runs.
    const ready = Promise.allSettled([
      send("Page.enable"),
      send("FedCm.enable"),
      send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_SCRIPT, worldName: WORLD, runImmediately: true }),
      send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "iframe" }],
      }),
      send("Page.addScriptToEvaluateOnNewDocument", { source: NO_FILE_PICKERS, runImmediately: true }),
      send("Page.addScriptToEvaluateOnNewDocument", { source: TELL_COPIED, runImmediately: true }),
      ...(isPage && this.#viewport ? [this.#emulate(page)] : []),
      ...(isPage ? [] : [this.#emulateFrame(sessionId, page)]),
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

  /** A page that is stuck in its own script still has a picture, so nothing else would tell. */
  async #checkPage(): Promise<void> {
    const page = this.#active;
    // One that shows a dialog waits for its answer, rightly.
    const asking = [...this.#prompts.values()].some(({ message }) => message.type === "dialog");
    if (!page || page.crashed || asking || this.#checking) return;
    this.#checking = true;
    const answers = () => this.#cdp.send("Runtime.evaluate", { expression: "1" }, page.session, PAGE_CHECK_MS).then(() => true, () => false);
    const hung = !(await answers()) && !(await answers());
    this.#checking = false;
    const askedMeanwhile = [...this.#prompts.values()].some(({ message }) => message.type === "dialog");
    if (page.hung === hung || (hung && askedMeanwhile) || !this.#pages.has(page.id)) return;
    page.hung = hung;
    this.#pushState();
  }

  #ask(prompt: Omit<Prompt, "page">): void {
    const { message } = prompt;
    const page = this.#owners.get(prompt.session);
    this.#prompts.set(message.type === "signIn" ? message.signIn.id : message.id, { ...prompt, page });
    // Switching to its tab sends the question too.
    if (page && this.#viewport && page.id !== this.#activeId) this.#activate(page.id);
    else this.#message(message);
  }

  #answered(id: string): void {
    const prompt = this.#prompts.get(id);
    if (!prompt) return;
    this.#prompts.delete(id);
    if (prompt.input) void this.#cdp.send("Runtime.releaseObject", { objectId: prompt.input }, prompt.session).catch(() => {});
    this.#message({ type: "promptClosed", id });
    if (this.prompt) this.#message(this.prompt);
  }

  #dropFiles(page: Page): void {
    this.#drop((prompt) => prompt.page === page && prompt.message.type === "file");
  }

  #drop(matches: (prompt: Prompt) => boolean): void {
    for (const [id, prompt] of [...this.#prompts]) if (matches(prompt)) this.#answered(id);
  }

  #detached(session: string): void {
    this.#drop((prompt) => prompt.session === session);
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
