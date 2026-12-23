import type { BrowserState, ServerMessage, Viewport } from "../shared/protocol.ts";
import { Connection } from "./connection.ts";
import { Keyboard } from "./keyboard.ts";
import { closeSheet, showContext, showDialog, showMenu, showPicker, showTabs, showUpload } from "./sheet.ts";
import { forwardTouches } from "./touch.ts";

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

let toastTimer = 0;
function toast(text: string): void {
  $("#toast").textContent = text;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => ($("#toast").textContent = ""), 3_500);
}

function startPairing(): void {
  $("#pair").hidden = false;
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
  let state: BrowserState = { tabs: [], activeId: null, loading: false, canGoBack: false, canGoForward: false, desktop: false };
  let installPrompt: (Event & { prompt(): Promise<void> }) | null = null;
  let lastTouchY = 0;
  let lastTouchAt = 0;
  let editingAddress = false;

  const connection = new Connection(video, canvas, {
    open: () => sendViewport(),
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
  const keyboard = new Keyboard($<HTMLInputElement>("#ime"), send);

  // The page keeps its size while the keyboard is up, as in Chrome. Only a rotation or a real resize changes it.
  let viewport: Viewport | null = null;
  let resizeTimer = 0;
  function sendViewport(): void {
    viewport = {
      width: stage.clientWidth,
      height: stage.clientHeight,
      // Beyond 3 a phone screen shows no more detail, and the video costs far more.
      dpr: Math.min(devicePixelRatio, 3),
    };
    send({ type: "viewport", viewport });
  }
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      if (stage.clientWidth !== viewport?.width || stage.clientHeight !== viewport.height) sendViewport();
    }, 200);
  }).observe(stage);

  // Slide the picture up when the keyboard would cover the field that was tapped.
  let shift = 0;
  function avoidKeyboard(): void {
    const visible = Math.min(visualViewport!.height, stage.clientHeight);
    const covered = keyboard.open && visible < stage.clientHeight;
    shift = covered ? Math.max(0, Math.min(lastTouchY + 60 - visible, stage.clientHeight - visible)) : 0;
    video.style.transform = canvas.style.transform = shift ? `translateY(${-shift}px)` : "";
  }
  visualViewport!.addEventListener("resize", avoidKeyboard);

  stage.addEventListener("touchend", () => (lastTouchAt = Date.now()), { passive: true });
  stage.addEventListener("touchstart", (event) => {
    lastTouchY = event.touches[0]!.clientY - stage.getBoundingClientRect().top + shift;
    if (document.activeElement === address) address.blur();
    // Sound needs a touch first.
    if (video.muted) video.muted = false;
    if (video.paused) void video.play().catch(() => {});
  }, { passive: true });
  forwardTouches(stage, send, () => shift);

  function receive(message: ServerMessage): void {
    switch (message.type) {
      case "state":
        state = message.state;
        return render();
      case "focus":
        // Like Chrome on Android, stay closed when a page focuses a field by itself.
        if (message.field && (keyboard.open || Date.now() - lastTouchAt < 1_500)) keyboard.show(message.field);
        else if (message.field) return;
        else keyboard.hide();
        return avoidKeyboard();
      case "picker":
        return showPicker(message.picker, send);
      case "context":
        return showContext(message.target, send, toast);
      case "dialog":
        return showDialog(message, send);
      case "dialogClosed":
        return closeSheet();
      case "file":
        return showUpload(message.multiple, send, upload);
      case "toast":
        return toast(message.text);
    }
  }

  function render(): void {
    const active = state.tabs.find((tab) => tab.id === state.activeId);
    // Blank and chrome:// pages show the start screen instead.
    const url = active && /^https?:/.test(active.url) ? active.url : "";
    $("#start").hidden = url !== "" || !active;
    $("#progress").hidden = !state.loading;
    $("#tab-count").textContent = String(state.tabs.length);
    $<HTMLButtonElement>("#back").disabled = !state.canGoBack;
    if (!editingAddress) {
      address.dataset.url = url;
      address.value = url && new URL(url).host.replace(/^www\./, "");
    }
  }

  async function upload(files: File[]): Promise<void> {
    if (files.length === 0) return send({ type: "fileCancel" });
    toast(files.length === 1 ? `Sending ${files[0]!.name}…` : `Sending ${files.length} files…`);
    for (const [index, file] of files.entries()) {
      const query = new URLSearchParams({ name: file.name, ...(index === files.length - 1 ? { last: "1" } : {}) });
      const response = await fetch(`/api/upload?${query}`, { method: "POST", body: file }).catch(() => null);
      if (!response?.ok) {
        send({ type: "fileCancel" });
        return toast("The file could not be sent");
      }
    }
    toast("Sent");
  }

  address.addEventListener("focus", () => {
    editingAddress = true;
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
  $("#back").onclick = () => send({ type: "history", delta: -1 });
  $("#tabs").onclick = () => showTabs(state, send);
  $("#menu").onclick = () => {
    const prompt = installPrompt;
    showMenu(state, send, prompt && (() => void prompt.prompt().then(() => (installPrompt = null))));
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

const { paired } = await fetch("/api/session").then((response) => response.json());
if (paired && !location.hash.includes("token=")) startBrowser();
else startPairing();
