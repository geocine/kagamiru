import type { ClientMessage, ServerMessage, Signal } from "../shared/protocol.ts";

type Handlers = {
  message: (message: ServerMessage) => void;
  open: () => void;
  status: (text: string, action?: { label: string; run: () => void }) => void;
};

const WEBRTC_TIMEOUT_MS = 8_000;

/** The control socket, plus the picture: WebRTC, or JPEG frames when WebRTC cannot connect. */
export class Connection {
  #socket: WebSocket | null = null;
  #peer: RTCPeerConnection | null = null;
  #timer = 0;
  #retry = 0;
  #handlers: Handlers;
  #video: HTMLVideoElement;
  #canvas: HTMLCanvasElement;
  #signals = Promise.resolve();
  #drawing = false;
  #nextFrame: Blob | null = null;
  readonly forceJpeg = new URLSearchParams(location.search).get("transport") === "jpeg";

  constructor(video: HTMLVideoElement, canvas: HTMLCanvasElement, handlers: Handlers) {
    this.#video = video;
    this.#canvas = canvas;
    this.#handlers = handlers;
    document.addEventListener("visibilitychange", () => {
      const visible = document.visibilityState === "visible";
      if (visible && !this.#socket) this.connect();
      else this.send({ type: "visible", visible });
    });
  }

  connect(): void {
    clearTimeout(this.#retry);
    this.#socket?.close();
    this.#handlers.status("Connecting…");
    const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws`);
    socket.binaryType = "blob";
    this.#socket = socket;
    let ended = "";
    let started = false;
    socket.onopen = () => this.#handlers.status("Starting Chrome on your PC…");
    socket.onmessage = ({ data }) => {
      if (socket !== this.#socket) return;
      if (data instanceof Blob) return void this.#draw(data);
      const message = JSON.parse(data) as ServerMessage;
      // The first state means Chrome is up, which takes a moment if it was asleep.
      if (message.type === "state" && !started) {
        started = true;
        // Before the size, which is what starts the picture. The other way round starts it twice,
        // and the two WebRTC offers can cross.
        this.#stream(this.forceJpeg ? "jpeg" : "webrtc");
        this.#handlers.open();
      }
      if (message.type === "signal") this.#signals = this.#signals.then(() => this.#signal(message.signal)).catch(console.error);
      else if (message.type === "replaced") ended = "Open on another device";
      else if (message.type === "closed") ended = "Chrome was closed on your PC";
      else this.#handlers.message(message);
    };
    socket.onclose = async () => {
      if (socket !== this.#socket) return;
      this.#socket = null;
      this.#closePeer();
      if (ended) return this.#handlers.status(ended, { label: "Use it here", run: () => this.connect() });
      this.#handlers.status("Reconnecting…");
      const session = await fetch("/api/session").then((r) => r.json()).catch(() => null);
      if (session && !session.paired) return location.reload();
      if (document.visibilityState === "visible" && !this.#socket) this.#retry = window.setTimeout(() => this.connect(), 1_500);
    };
  }

  send(message: ClientMessage): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }

  #stream(transport: "webrtc" | "jpeg"): void {
    clearTimeout(this.#timer);
    const jpeg = transport === "jpeg";
    this.#canvas.hidden = !jpeg;
    this.#video.hidden = jpeg;
    if (jpeg) this.#closePeer();
    else this.#timer = window.setTimeout(() => this.#stream("jpeg"), WEBRTC_TIMEOUT_MS);
    this.send({ type: "stream", transport });
  }

  #closePeer(): void {
    clearTimeout(this.#timer);
    this.#peer?.close();
    this.#peer = null;
  }

  async #signal(signal: Signal): Promise<void> {
    if ("candidate" in signal) {
      await this.#peer?.addIceCandidate(signal.candidate);
      return;
    }
    this.#peer?.close();
    const peer = (this.#peer = new RTCPeerConnection());
    peer.onicecandidate = ({ candidate }) =>
      candidate && this.send({ type: "signal", signal: { candidate: candidate.toJSON() as { candidate: string } } });
    peer.ontrack = ({ receiver, streams }) => {
      // Show each frame as it arrives: this is a remote control, not a film.
      receiver.jitterBufferTarget = 0;
      if (streams[0]) this.#video.srcObject = streams[0];
    };
    peer.onconnectionstatechange = () => {
      if (peer !== this.#peer) return;
      if (peer.connectionState === "connected") {
        clearTimeout(this.#timer);
        this.#handlers.status("");
      } else if (peer.connectionState === "failed") {
        this.#stream("webrtc");
      }
    };
    await peer.setRemoteDescription(signal.description);
    await peer.setLocalDescription();
    const { type, sdp } = peer.localDescription!;
    this.send({ type: "signal", signal: { description: { type: type as "answer", sdp } } });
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
