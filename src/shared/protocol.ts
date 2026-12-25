/** Messages between the phone and the server, sent as JSON over /ws. */

export type Viewport = { width: number; height: number; dpr: number };
export type TouchPoint = { id: number; x: number; y: number };
export type Signal =
  | { description: { type: "offer" | "answer"; sdp: string } }
  | { candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } };

export type Tab = { id: string; title: string; url: string };

export type BrowserState = {
  tabs: Tab[];
  activeId: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  desktop: boolean;
  /** The page in front has crashed or hangs, and needs to be loaded again. */
  crashed: boolean;
};

export type Field = { kind: "text" | "password"; inputMode: string; enterKeyHint: string; multiline: boolean };

export type Picker = {
  id: number;
  kind: "select" | "date" | "time" | "datetime-local" | "month" | "week" | "color";
  value: string;
  multiple: boolean;
  options: { label: string; group: string; selected: boolean; disabled: boolean }[];
};

/** Chrome's own "Sign in with…" box. `accounts` is empty when it only asks to go on. */
export type SignIn = { id: string; title: string; accounts: { name: string; email: string; isNew: boolean }[] };

export type ContextTarget = { link: string; image: string; selection: string; editable: boolean };

/** A file that a page saved on the PC, for the phone to fetch from /api/download. */
export type Download = { id: string; name: string; size: number };

export type ServerMessage =
  /** Sent first: the phone app being served now. An open one that is older reloads. */
  | { type: "app"; script: string }
  | { type: "state"; state: BrowserState }
  /** `peer` numbers the WebRTC connection, so that nothing of an earlier one is taken for the current. */
  | { type: "signal"; peer: number; signal: Signal }
  | { type: "focus"; field: Field | null }
  | { type: "picker"; picker: Picker }
  | { type: "context"; target: ContextTarget }
  /** The page put this on the clipboard. */
  | { type: "copy"; text: string }
  /** These three wait for an answer, and come again with the same id when a phone reconnects. */
  | { type: "dialog"; id: string; kind: string; message: string; defaultText: string }
  | { type: "signIn"; signIn: SignIn }
  /** `turn` counts phone connections, so that an answer from an earlier one cannot replace a later one. */
  | { type: "file"; id: string; multiple: boolean; accept: string; turn: number }
  /** Answered, or no longer asked. */
  | { type: "promptClosed"; id: string }
  | { type: "toast"; text: string }
  /** Those the phone has neither fetched nor turned down. */
  | { type: "downloads"; files: Download[] }
  /** This page cannot be sent as video. Ask for pictures instead. */
  | { type: "noVideo" }
  | { type: "pong" }
  /** The Tailscale relay between phone and PC, or null when they reach each other directly. */
  | { type: "path"; relay: string | null }
  | { type: "replaced" }
  | { type: "closed" };

export type ClientMessage =
  /** Answered with a pong at once, even while Chrome is still starting. */
  | { type: "ping" }
  /** Asks for a `path`. */
  | { type: "path" }
  /** A JPEG picture has arrived. Only then is the next one sent. */
  | { type: "frame" }
  | { type: "viewport"; viewport: Viewport }
  | { type: "visible"; visible: boolean }
  | { type: "stream"; transport: "webrtc" | "jpeg" }
  /** Video has arrived. Until then pictures go on, if they were on. */
  | { type: "video" }
  | { type: "signal"; peer: number; signal: Signal }
  | { type: "touch"; phase: "touchStart" | "touchMove" | "touchEnd" | "touchCancel"; points: TouchPoint[] }
  /** Written on the phone. A line break at the end presses Enter, others are part of the text. */
  | { type: "text"; text: string }
  /** From the phone's clipboard. */
  | { type: "paste"; text: string }
  | { type: "key"; key: "Enter" | "Backspace" | "Tab" | "Escape" }
  | { type: "navigate"; input: string }
  | { type: "history"; delta: -1 | 1 }
  | { type: "reload" }
  | { type: "stop" }
  | { type: "newTab"; url?: string }
  | { type: "activateTab"; id: string }
  | { type: "closeTab"; id: string }
  | { type: "desktop"; on: boolean }
  | { type: "pick"; id: number; value: string; indexes: number[] }
  | { type: "dialogReply"; id: string; accept: boolean; text?: string }
  /** `account` is an index, or null to go on without one. Leave `accept` false to dismiss. */
  | { type: "signInReply"; id: string; accept: boolean; account: number | null }
  | { type: "fileCancel"; id: string }
  /** The phone has seen it, and fetches it or does not want it. */
  | { type: "downloadSeen"; id: string };

/** Messages between the server and the capture extension, over /capture. */
export type CaptureCommand =
  | { type: "start"; targetId: string; width: number; height: number; restart: boolean }
  | { type: "activate"; targetId: string }
  | { type: "stop" }
  | { type: "audible" }
  | { type: "signal"; peer: number; signal: Signal };
export type CaptureEvent =
  | { type: "signal"; peer: number; signal: Signal }
  | { type: "audible"; audible: boolean }
  /** That tab is now the one in front in its window. */
  | { type: "shown"; targetId: string }
  /** `noVideo` when the active tab could not be captured. */
  | { type: "error"; message: string; noVideo: boolean };
