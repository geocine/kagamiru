import type { BrowserState, Download, ServerMessage, Viewport } from "../shared/protocol.ts";
import { Connection, getSession } from "./connection.ts";
import { Keyboard } from "./keyboard.ts";
import { Meter } from "./meter.ts";
import { closePrompt, showContext, showCopied, showDialog, showMenu, showPicker, showSignIn, showTabs, showUpload } from "./sheet.ts";
import { forwardTouches } from "./touch.ts";

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

const MAX_PASTE = 200_000;

let toastTimer = 0;
function toast(text: string, stay = false): void {
  $("#toast").textContent = text;
  clearTimeout(toastTimer);
  if (!stay) toastTimer = window.setTimeout(() => ($("#toast").textContent = ""), 3_500);
}

const formatSize = (bytes: number): string =>
  bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e9).toFixed(1)} GB`;

/** Has the phone's keyboard cover the app rather than resize it, and keeps its height in `--keyboard`. */
function followKeyboard(changed: () => void): void {
  type VirtualKeyboard = EventTarget & { overlaysContent: boolean; boundingRect: DOMRect };
  const { virtualKeyboard } = navigator as { virtualKeyboard?: VirtualKeyboard };
  if (virtualKeyboard) virtualKeyboard.overlaysContent = true;
  const update = () => {
    const height = virtualKeyboard?.boundingRect.height || innerHeight - visualViewport!.height - visualViewport!.offsetTop;
    document.documentElement.style.setProperty("--keyboard", `${Math.max(0, height)}px`);
    changed();
  };
  virtualKeyboard?.addEventListener("geometrychange", update);
  visualViewport!.addEventListener("resize", update);
  visualViewport!.addEventListener("scroll", update);
}

function startPairing(): void {
  $("#pair").hidden = false;
  followKeyboard(() => {});
  const input = $<HTMLInputElement>("#pair-code");
  const token = new URLSearchParams(location.hash.slice(1)).get("token");
  // Out of the address bar and history before anything else happens.
  history.replaceState(null, "", "/pair");
  if (token) input.value = token;
  else $("#pair-text").textContent = "On your PC, run “npm run pair”, then scan the code or type it here.";
  $("#pair-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("#pair-error").textContent = "";
    const model = /Android[^;]*; ([^;)]+)/.exec(navigator.userAgent)?.[1];
    const label = model && model !== "K" ? model : /Android/.test(navigator.userAgent) ? "Android phone" : "Browser";
    const response = await fetch("/api/pair", { method: "POST", body: JSON.stringify({ code: input.value, label }) }).catch(() => null);
    if (response?.ok) return location.replace("/");
    $("#pair-error").textContent = response
      ? `${(await response.json()).error}. Run “npm run pair” on your PC for a new one.`
      : "Could not reach your PC. Check that Tailscale is on.";
  });
}

function startBrowser(): void {
  $("#browser").hidden = false;
  const stage = $("#stage");
  const video = $<HTMLVideoElement>("#video");
  const canvas = $<HTMLCanvasElement>("#fallback");
  const address = $<HTMLInputElement>("#address");
  let state: BrowserState = { tabs: [], activeId: null, loading: false, canGoBack: false, canGoForward: false, desktop: false, crashed: false };
  let installPrompt: (Event & { prompt(): Promise<void> }) | null = null;
  let lastTouchY = 0;
  let lastTouchAt = 0;
  let editingAddress = false;
  /** File requests whose files are on their way. */
  const uploading = new Set<string>();
  /** Of each file request, the newest `turn`: it is asked again on every connection. */
  const turns = new Map<string, number>();

  const connection = new Connection(video, canvas, {
    open: () => sendViewport(),
    viewport: () => measure(),
    message: receive,
    status: (text, action) => {
      $("#status span").textContent = text;
      const button = $<HTMLButtonElement>("#status button");
      button.hidden = !action;
      button.textContent = action?.label ?? "";
      button.onclick = action?.run ?? null;
    },
  });
  const send = connection.send.bind(connection);
  const meter = new Meter($("#meter"), connection);
  const keyboard = new Keyboard($<HTMLFormElement>("#write"), send, () => makeRoom());

  // The page keeps its size while the keyboard is up, as in Chrome. Only a rotation or a real resize changes it.
  let viewport: Viewport | null = null;
  let resizeTimer = 0;
  // Beyond 3 a phone screen shows no more detail, and the video costs far more.
  const measure = (): Viewport => ({ width: stage.clientWidth, height: stage.clientHeight, dpr: Math.min(devicePixelRatio, 3) });
  function sendViewport(): void {
    viewport = measure();
    send({ type: "viewport", viewport });
  }
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      if (stage.clientWidth !== viewport?.width || stage.clientHeight !== viewport.height) sendViewport();
    }, 200);
  }).observe(stage);

  // Slide the picture up when the keyboard, or the bar on top of it, would cover the field that was tapped.
  let shift = 0;
  function makeRoom(): void {
    const { top } = stage.getBoundingClientRect();
    const visible = keyboard.open ? Math.max(0, keyboard.top - top) : stage.clientHeight;
    shift = Math.max(0, Math.min(lastTouchY + 60 - visible, stage.clientHeight - visible));
    video.style.transform = canvas.style.transform = shift ? `translateY(${-shift}px)` : "";
    document.documentElement.style.setProperty("--covered", `${stage.clientHeight - visible}px`);
  }
  followKeyboard(makeRoom);

  stage.addEventListener("touchend", () => (lastTouchAt = Date.now()), { passive: true });
  stage.addEventListener("touchstart", (event) => {
    lastTouchY = event.touches[0]!.clientY - stage.getBoundingClientRect().top + shift;
    if (document.activeElement === address) address.blur();
    // Sound needs a touch first.
    if (video.muted) video.muted = false;
    if (video.paused) void video.play().catch(() => {});
  }, { passive: true });
  forwardTouches(stage, send, () => shift);
  // Android can pause it while another app is in front, such as the photo picker.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && video.paused) void video.play().catch(() => {});
  });

  function receive(message: ServerMessage): void {
    switch (message.type) {
      case "state":
        state = message.state;
        return render();
      case "focus":
        if (!message.field) return keyboard.leave();
        keyboard.field = message.field;
        // Like Chrome on Android, stay closed when a page focuses a field by itself.
        if (keyboard.open || Date.now() - lastTouchAt < 3_000) keyboard.show();
        return;
      case "picker":
        return showPicker(message.picker, send);
      case "context":
        return showContext(message.target, send, toast, paste);
      case "copy":
        // Refused if the app is not in front, or the tap is too long ago. Then it takes another one.
        return void navigator.clipboard.writeText(message.text).then(() => toast("Copied"), () => showCopied(message.text, toast));
      case "dialog":
        return showDialog(message, send);
      case "signIn":
        return showSignIn(message.signIn, send);
      case "promptClosed":
        return closePrompt(message.id);
      case "file":
        turns.set(message.id, message.turn);
        if (uploading.has(message.id)) return;
        return showUpload(message, send, (files) => void upload(message.id, files));
      case "path":
        return meter.setPath(message.relay);
      case "downloads":
        return offerDownload(message.files);
      case "toast":
        return toast(message.text);
    }
  }

  function render(): void {
    const active = state.tabs.find((tab) => tab.id === state.activeId);
    // Blank and chrome:// pages show the start screen instead.
    const url = active && /^https?:/.test(active.url) ? active.url : "";
    $("#start").hidden = url !== "" || !active;
    $("#crashed").hidden = !state.crashed;
    // No picture will come to take "Starting…" away.
    if (state.crashed) $("#status span").textContent = "";
    $("#progress").hidden = !state.loading;
    $("#tab-count").textContent = String(state.tabs.length);
    $<HTMLButtonElement>("#back").disabled = !state.canGoBack;
    if (!editingAddress) {
      address.dataset.url = url;
      address.value = url && new URL(url).host.replace(/^www\./, "");
    }
  }

  /** One at a time. The next one follows once this one is answered. */
  function offerDownload(files: Download[]): void {
    const [file] = files;
    $("#download").hidden = !file;
    if (!file) return;
    toast("");
    const more = files.length > 1 ? ` · ${files.length - 1} more` : "";
    $("#download span").textContent = file.name;
    $("#download small").textContent = `${formatSize(file.size)}${more}`;
    const [save, dismiss] = document.querySelectorAll<HTMLButtonElement>("#download button");
    save!.onclick = () => {
      const link = document.createElement("a");
      link.href = `/api/download?id=${encodeURIComponent(file.id)}`;
      link.download = file.name;
      link.click();
      send({ type: "downloadSeen", id: file.id });
    };
    dismiss!.onclick = () => send({ type: "downloadSeen", id: file.id });
  }

  async function paste(): Promise<void> {
    const text = await navigator.clipboard.readText().catch(() => null);
    if (text === null) return toast("Allow this app to see the clipboard, or paste with your keyboard");
    if (!text) return toast("There is no text to paste");
    if (text.length > MAX_PASTE) return toast("That is too long to paste");
    send({ type: "paste", text });
  }

  async function upload(id: string, files: File[]): Promise<void> {
    if (files.length === 0) return send({ type: "fileCancel", id });
    uploading.add(id);
    const choice = crypto.randomUUID();
    const turn = String(turns.get(id));
    for (const [index, file] of files.entries()) {
      toast(files.length === 1 ? `Sending ${file.name}…` : `Sending ${index + 1} of ${files.length}…`, true);
      const query = new URLSearchParams({ id, choice, turn, index: String(index), name: file.name });
      if (index === files.length - 1) query.set("last", "1");
      if (await post(`/api/upload?${query}`, file)) continue;
      uploading.delete(id);
      send({ type: "fileCancel", id });
      return toast("That could not be sent. Try again on the page.");
    }
    toast(files.length === 1 ? "Sent" : `Sent ${files.length} files`);
  }

  /** Again if the network drops, but not if the PC says no. */
  async function post(url: string, body: File): Promise<boolean> {
    for (const wait of [1_000, 3_000, 6_000, 0]) {
      const response = await fetch(url, { method: "POST", body }).catch(() => null);
      if (response) return response.ok;
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    }
    return false;
  }

  address.addEventListener("focus", () => {
    editingAddress = true;
    keyboard.hide();
    address.value = address.dataset.url ?? "";
    address.select();
  });
  address.addEventListener("blur", () => {
    editingAddress = false;
    render();
  });
  $("#address-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = address.value.trim();
    address.blur();
    if (input) send({ type: "navigate", input });
  });
  $("#crashed button").onclick = () => send({ type: "reload" });
  $("#back").onclick = () => send({ type: "history", delta: -1 });
  $("#keyboard").onclick = () => (keyboard.open ? keyboard.hide() : keyboard.show());
  $("#tabs").onclick = () => showTabs(state, send);
  $("#menu").onclick = () => {
    const prompt = installPrompt;
    showMenu(state, send, paste, meter, prompt && (() => void prompt.prompt().then(() => (installPrompt = null))));
  };
  addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event as typeof installPrompt;
  });

  // Android's Back goes back in the page. The spare history entry absorbs the press.
  history.pushState(null, "");
  addEventListener("popstate", () => {
    history.pushState(null, "");
    if ($<HTMLDialogElement>("#sheet").open) $<HTMLDialogElement>("#sheet").close();
    else send({ type: "history", delta: -1 });
  });

  connection.connect();
}

const slow = setTimeout(() => ($("#offline").hidden = false), 2_000);
let session = await getSession();
while (!session) {
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  session = await getSession();
}
clearTimeout(slow);
$("#offline").hidden = true;
if (session.paired && !location.hash.includes("token=")) startBrowser();
else startPairing();
