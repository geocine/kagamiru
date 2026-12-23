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
};

export type Field = { kind: "text" | "password"; inputMode: string; enterKeyHint: string };

export type Picker = {
  id: number;
  kind: "select" | "date" | "time" | "datetime-local" | "month" | "week" | "color";
  value: string;
  multiple: boolean;
  options: { label: string; group: string; selected: boolean; disabled: boolean }[];
};

export type ContextTarget = { link: string; image: string; selection: string };

export type ServerMessage =
  | { type: "state"; state: BrowserState }
  | { type: "signal"; signal: Signal }
  | { type: "focus"; field: Field | null }
  | { type: "picker"; picker: Picker }
  | { type: "context"; target: ContextTarget }
  | { type: "dialog"; kind: string; message: string; defaultText: string }
  | { type: "dialogClosed" }
  | { type: "file"; multiple: boolean }
  | { type: "toast"; text: string }
  | { type: "replaced" }
  | { type: "closed" };

export type ClientMessage =
  | { type: "viewport"; viewport: Viewport }
  | { type: "visible"; visible: boolean }
  | { type: "stream"; transport: "webrtc" | "jpeg" }
  | { type: "signal"; signal: Signal }
  | { type: "touch"; phase: "touchStart" | "touchMove" | "touchEnd" | "touchCancel"; points: TouchPoint[] }
  | { type: "text"; text: string }
  | { type: "key"; key: "Enter" | "Backspace" | "Tab" | "Escape"; count?: number }
  | { type: "navigate"; input: string }
  | { type: "history"; delta: -1 | 1 }
  | { type: "reload" }
  | { type: "stop" }
  | { type: "newTab"; url?: string }
  | { type: "activateTab"; id: string }
  | { type: "closeTab"; id: string }
  | { type: "desktop"; on: boolean }
  | { type: "pick"; id: number; value: string; indexes: number[] }
  | { type: "dialogReply"; accept: boolean; text?: string }
  | { type: "fileCancel" };

/** Messages between the server and the capture extension, over /capture. */
export type CaptureCommand =
  | { type: "start"; targetId: string; width: number; height: number; restart: boolean }
  | { type: "activate"; targetId: string }
  | { type: "stop" }
  | { type: "audible" }
  | { type: "signal"; signal: Signal };
export type CaptureEvent =
  | { type: "signal"; signal: Signal }
  | { type: "audible"; audible: boolean }
  | { type: "error"; message: string };
