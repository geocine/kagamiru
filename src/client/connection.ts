import type { ClientMessage, ServerMessage, Signal, Viewport } from "../shared/protocol.ts";

type Handlers = {
  message: (message: ServerMessage) => void;
  open: () => void;
  viewport: () => Viewport;
  status: (text: string, action?: { label: string; run: () => void }) => void;
};

type VideoStats = { type: string; kind?: string; framesDecoded: number; bytesReceived: number; packetsReceived: number; packetsLost: number };
export type Speed = {
  /** To the PC and back, the way touches go. Null until it is known. */
  pingMs: number | null;
  fps: number;
  bitsPerSecond: number;
  /** Share of the video that got lost on the way, from 0 to 1. */
  loss: number;
  /** Pictures rather than video. */
  pictures: boolean;
};

const WEBRTC_TIMEOUT_MS = 8_000;
/** WebRTC often finds its way back by itself after a short gap. */
const DISCONNECTED_MS = 4_000;
const PING_MS = 5_000;
/** Without a word from the PC for this long, the connection is dead, whatever the socket says. */
const SILENCE_MS = 15_000;
/** The same, when there is reason for doubt: the phone was asleep, or changed networks. */
const DOUBT_MS = 4_000;
const MAX_RETRY_MS = 15_000;

const isVisible = () => document.visibilityState === "visible";

/** Whether this phone is linked. Null if the PC cannot be reached. */
export const getSession = (): Promise<{ paired: boolean } | null> =>
  fetch("/api/session", { signal: AbortSignal.timeout(6_000) }).then((response) => response.json()).catch(() => null);

/** After an update the open page would not understand new messages. Once per version, so it can never loop. */
function reloadIfOlder(script: string): void {
  const mine = document.querySelector<HTMLScriptElement>("script[src^='/assets/']")?.getAttribute("src");
  if (!mine || mine === script || sessionStorage.getItem("updated") === script) return;
  sessionStorage.setItem("updated", script);
  location.reload();
}

/** The control socket, plus the picture: WebRTC, or JPEG frames when WebRTC cannot connect. */
export class Connection {
  #socket: WebSocket | null = null;
  #peer: RTCPeerConnection | null = null;
  #peerId = 0;
  #timer = 0;
  #retry = 0;
  /** Tries in a row that did not get as far as Chrome. */
  #failures = 0;
  #deadline = Infinity;
  /** Taken over by another device. Stays so until someone asks for it back here. */
  #replaced = false;
  #handlers: Handlers;
  #video: HTMLVideoElement;
  #canvas: HTMLCanvasElement;
  #signals = Promise.resolve();
  #drawing = false;
  #nextFrame: Blob | null = null;
  /** When each ping that waits for its pong was sent. They come back in order. */
  #pings: number[] = [];
  #pingMs: number | null = null;
  #pictures = { framesDecoded: 0, bytesReceived: 0, packetsReceived: 0, packetsLost: 0 };
  #measured: { at: number; source: unknown; counts: Omit<VideoStats, "type" | "kind"> } | null = null;
  readonly forceJpeg = new URLSearchParams(location.search).get("transport") === "jpeg";

  constructor(video: HTMLVideoElement, canvas: HTMLCanvasElement, handlers: Handlers) {
    this.#video = video;
    this.#canvas = canvas;
    this.#handlers = handlers;
    document.addEventListener("visibilitychange", () => {
      this.send({ type: "visible", visible: isVisible() });
      this.#check();
    });
    addEventListener("online", () => this.#check());
    // Between Wi-Fi and mobile data. It also fires when only the speed changes.
    const network = (navigator as { connection?: EventTarget & { type?: string } }).connection;
    let type = network?.type;
    network?.addEventListener("change", () => {
      if (network.type !== type) this.#check();
      type = network.type;
    });
    setInterval(() => {
      if (!isVisible() || !this.#socket) return;
      if (Date.now() > this.#deadline) this.connect();
      else this.ping();
    }, PING_MS);
  }

  /** After something that may have cut the connection without a sign: ask, rather than wait. */
  #check(): void {
    if (!isVisible() || this.#replaced) return;
    if (this.#socket?.readyState === WebSocket.CONNECTING && Date.now() < this.#deadline) return;
    if (this.#socket?.readyState !== WebSocket.OPEN) return this.connect();
    const socket = this.#socket;
    this.ping();
    this.#deadline = Date.now() + DOUBT_MS;
    setTimeout(() => socket === this.#socket && isVisible() && Date.now() >= this.#deadline && this.connect(), DOUBT_MS + 50);
    // A better network may carry real video again.
    if (!this.#canvas.hidden && !this.forceJpeg) this.#stream("webrtc");
  }

  connect(): void {
    clearTimeout(this.#retry);
    this.#socket?.close();
    this.#closePeer();
    this.#replaced = false;
    this.#pings = [];
    this.#pingMs = null;
    this.#deadline = Date.now() + SILENCE_MS;
    this.#handlers.status("Connecting…");
    // With the size, so that Chrome, if it has to start, loads its tabs for this screen.
    const size = new URLSearchParams(Object.entries(this.#handlers.viewport()).map(([name, value]) => [name, String(value)]));
    const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws?${size}`);
    socket.binaryType = "blob";
    this.#socket = socket;
    let stopped = false;
    let started = false;
    socket.onopen = () => {
      if (socket !== this.#socket) return;
      this.#handlers.status("Starting Chrome on your PC…");
      this.send({ type: "visible", visible: isVisible() });
    };
    socket.onmessage = ({ data }) => {
      if (socket !== this.#socket) return;
      this.#deadline = Date.now() + SILENCE_MS;
      if (data instanceof Blob) {
        this.send({ type: "frame" });
        this.#pictures.framesDecoded++;
        this.#pictures.bytesReceived += data.size;
        return void this.#draw(data);
      }
      const message = JSON.parse(data) as ServerMessage;
      if (message.type === "app") return reloadIfOlder(message.script);
      // The first state means Chrome is up, which takes a moment if it was asleep.
      if (message.type === "state" && !started) {
        started = true;
        this.#failures = 0;
        // Before the size, which is what starts the picture. The other way round starts it twice,
        // and the two WebRTC offers can cross.
        this.#stream(this.forceJpeg ? "jpeg" : "webrtc");
        this.#handlers.open();
      }
      if (message.type === "signal") this.#signals = this.#signals.then(() => this.#signal(message.peer, message.signal)).catch(console.error);
      else if (message.type === "replaced") this.#replaced = true;
      else if (message.type === "closed") stopped = true;
      else if (message.type === "noVideo") this.#stream("jpeg");
      else if (message.type === "pong") this.#pingMs = performance.now() - this.#pings.shift()!;
      else this.#handlers.message(message);
    };
    socket.onclose = async () => {
      if (socket !== this.#socket) return;
      this.#socket = null;
      this.#closePeer();
      if (this.#replaced) return this.#handlers.status("Open on another device", { label: "Use it here", run: () => this.connect() });
      const wait = Math.min(500 * 2 ** this.#failures++, MAX_RETRY_MS);
      const again = { label: "Try now", run: () => this.connect() };
      this.#handlers.status(stopped ? "Chrome stopped on your PC. Starting it again…" : "Reconnecting…", again);
      this.#retry = window.setTimeout(() => isVisible() && !this.#socket && this.connect(), wait);
      if ((await getSession())?.paired === false) location.reload();
    };
  }

  send(message: ClientMessage): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }

  ping(): void {
    if (this.#socket?.readyState !== WebSocket.OPEN) return;
    this.#pings.push(performance.now());
    this.send({ type: "ping" });
  }

  /** Since the last call. Null for the first one of a connection. */
  async speed(): Promise<Speed | null> {
    const pictures = !this.#canvas.hidden;
    const source = pictures ? this.#pictures : this.#peer;
    const at = performance.now();
    const reports = source instanceof RTCPeerConnection ? [...((await source.getStats()) as unknown as Map<string, VideoStats>).values()] : [];
    const video = pictures ? this.#pictures : reports.find(({ type, kind }) => type === "inbound-rtp" && kind === "video");
    const before = this.#measured;
    if (!video) return (this.#measured = null);
    const { framesDecoded, bytesReceived, packetsReceived, packetsLost } = video;
    const counts = { framesDecoded, bytesReceived, packetsReceived, packetsLost };
    this.#measured = { at, source, counts };
    if (!before || before.source !== source || at <= before.at) return null;
    const seconds = (at - before.at) / 1_000;
    // A packet that comes after all lowers the count again.
    const lost = Math.max(0, packetsLost - before.counts.packetsLost);
    return {
      pingMs: this.#pingMs,
      fps: (framesDecoded - before.counts.framesDecoded) / seconds,
      bitsPerSecond: ((bytesReceived - before.counts.bytesReceived) * 8) / seconds,
      loss: lost / Math.max(1, lost + packetsReceived - before.counts.packetsReceived),
      pictures,
    };
  }

  #stream(transport: "webrtc" | "jpeg"): void {
    clearTimeout(this.#timer);
    const jpeg = transport === "jpeg";
    // Going back to video, the last picture stays until there is a new one.
    if (jpeg) this.#showCanvas(true);
    if (jpeg) this.#closePeer();
    else this.#timer = window.setTimeout(() => this.#stream("jpeg"), WEBRTC_TIMEOUT_MS);
    this.send({ type: "stream", transport });
  }

  /** From pictures to video, once it has something to show. If that takes too long, the timer stays with pictures. */
  async #upgrade(peer: RTCPeerConnection): Promise<void> {
    for (;;) {
      const reports = [...((await peer.getStats()) as unknown as Map<string, { type: string; kind?: string; framesDecoded?: number }>).values()];
      if (peer !== this.#peer) return;
      if (reports.some(({ type, kind, framesDecoded }) => type === "inbound-rtp" && kind === "video" && framesDecoded)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    clearTimeout(this.#timer);
    this.#showCanvas(false);
    this.send({ type: "video" });
    this.#handlers.status("");
  }

  #showCanvas(on: boolean): void {
    this.#canvas.hidden = !on;
    this.#video.hidden = on;
  }

  #closePeer(): void {
    clearTimeout(this.#timer);
    this.#peer?.close();
    this.#peer = null;
  }

  async #signal(id: number, signal: Signal): Promise<void> {
    if ("candidate" in signal) {
      if (id === this.#peerId) await this.#peer?.addIceCandidate(signal.candidate);
      return;
    }
    this.#peer?.close();
    const peer = (this.#peer = new RTCPeerConnection());
    this.#peerId = id;
    let lost = 0;
    peer.onicecandidate = ({ candidate }) =>
      candidate && this.send({ type: "signal", peer: id, signal: { candidate: candidate.toJSON() as { candidate: string } } });
    peer.ontrack = ({ receiver, streams }) => {
      // Show each frame as it arrives: this is a remote control, not a film.
      receiver.jitterBufferTarget = 0;
      if (streams[0]) this.#video.srcObject = streams[0];
    };
    peer.onconnectionstatechange = () => {
      if (peer !== this.#peer) return;
      clearTimeout(lost);
      if (peer.connectionState === "connected") {
        if (!this.#canvas.hidden) return void this.#upgrade(peer);
        clearTimeout(this.#timer);
        this.#handlers.status("");
      } else if (peer.connectionState === "disconnected") {
        lost = window.setTimeout(() => peer === this.#peer && this.#stream("webrtc"), DISCONNECTED_MS);
      } else if (peer.connectionState === "failed") {
        this.#stream("webrtc");
      }
    };
    await peer.setRemoteDescription(signal.description);
    await peer.setLocalDescription();
    const { type, sdp } = peer.localDescription!;
    this.send({ type: "signal", peer: id, signal: { description: { type: type as "answer", sdp } } });
  }

  async #draw(blob: Blob): Promise<void> {
    // Skip to the newest frame, but never lose it: a page that stops moving sends no other.
    this.#nextFrame = blob;
    if (this.#drawing || this.#canvas.hidden) return;
    this.#drawing = true;
    try {
      while (this.#nextFrame) {
        const frame: Blob = this.#nextFrame;
        this.#nextFrame = null;
        const image = await createImageBitmap(frame);
        if (this.#canvas.width !== image.width) this.#canvas.width = image.width;
        if (this.#canvas.height !== image.height) this.#canvas.height = image.height;
        this.#canvas.getContext("2d")!.drawImage(image, 0, 0);
        image.close();
        this.#handlers.status("");
      }
    } finally {
      this.#drawing = false;
    }
  }
}
