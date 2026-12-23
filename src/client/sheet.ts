import type { BrowserState, ClientMessage, ContextTarget, Picker, SignIn } from "../shared/protocol.ts";

const sheet = document.querySelector<HTMLDialogElement>("#sheet")!;
let onDismiss: (() => void) | null = null;
/** The page's question on show, if it is one. */
let promptId = "";

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/** `dismissed` runs only if the sheet closes without a choice being made. */
function open(children: Node[], dismissed: (() => void) | null = null, id = ""): void {
  // Asked again after a reconnect. What was typed stays, and the phone's own file picker may be open over it.
  if (id && id === promptId) return;
  closeSheet();
  promptId = id;
  sheet.replaceChildren(...children);
  onDismiss = dismissed;
  sheet.showModal();
}

export function closeSheet(): void {
  onDismiss = null;
  promptId = "";
  if (sheet.open) sheet.close();
}

/** The page's question was answered elsewhere, or is no longer asked. */
export function closePrompt(id: string): void {
  if (id === promptId) closeSheet();
}

const choose = (action: () => void) => () => {
  closeSheet();
  action();
};

sheet.addEventListener("click", (event) => {
  if (event.target === sheet) sheet.close();
});
sheet.addEventListener("close", () => {
  // This comes a moment after closing. By then the next sheet can be open, and this is not about that one.
  if (sheet.open) return;
  const dismissed = onDismiss;
  onDismiss = null;
  promptId = "";
  dismissed?.();
});

const item = (label: string, action: () => void, className = "") =>
  element("button", { className: `item ${className}`, onclick: choose(action) }, label);
const heading = (text: string) => element("h2", {}, text);
const actions = (...buttons: HTMLButtonElement[]) => element("div", { className: "actions" }, ...buttons);
type Send = (message: ClientMessage) => void;

export function showMenu(state: BrowserState, send: Send, paste: () => void, meter: { on: boolean; toggle(): void }, install: (() => void) | null): void {
  const rows = [
    item("New tab", () => send({ type: "newTab" })),
    item(state.loading ? "Stop" : "Reload", () => send({ type: state.loading ? "stop" : "reload" })),
    ...(state.canGoForward ? [item("Forward", () => send({ type: "history", delta: 1 }))] : []),
    item(state.desktop ? "Mobile site" : "Desktop site", () => send({ type: "desktop", on: !state.desktop })),
    item("Paste", paste),
    item(meter.on ? "Hide speed" : "Show speed", () => meter.toggle()),
    ...(install ? [item("Install as an app", install)] : []),
  ];
  open(rows.map((row) => element("div", { className: "row" }, row)));
}

export function showTabs(state: BrowserState, send: Send): void {
  open([
    heading(`${state.tabs.length} open ${state.tabs.length === 1 ? "tab" : "tabs"}`),
    ...state.tabs.map((tab) => {
      const isWeb = /^https?:/.test(tab.url);
      const title = isWeb ? tab.title || tab.url : "New tab";
      const main = item(title, () => send({ type: "activateTab", id: tab.id }), tab.id === state.activeId ? "selected" : "");
      if (isWeb) main.append(element("small", {}, tab.url));
      const close = element("button", { ariaLabel: `Close ${title}`, onclick: choose(() => send({ type: "closeTab", id: tab.id })) }, "✕");
      return element("div", { className: "row" }, main, close);
    }),
    actions(element("button", { className: "primary", onclick: choose(() => send({ type: "newTab" })) }, "New tab")),
  ]);
}

export function showPicker(picker: Picker, send: Send): void {
  const pick = (value: string, indexes: number[]) => send({ type: "pick", id: picker.id, value, indexes });
  if (picker.kind !== "select") {
    const input = element("input", { type: picker.kind, value: picker.value, className: "field", ariaLabel: "Value" });
    open([
      heading("Choose a value"),
      input,
      actions(
        element("button", { onclick: closeSheet }, "Cancel"),
        element("button", { className: "primary", onclick: () => choose(() => pick(input.value, []))() }, "Set"),
      ),
    ]);
    return;
  }
  const chosen = new Set(picker.options.flatMap((option, index) => (option.selected ? [index] : [])));
  const nodes: Node[] = [];
  let group = "";
  picker.options.forEach((option, index) => {
    if (option.group !== group) nodes.push(heading((group = option.group)));
    const button = element("button", { className: "item", disabled: option.disabled }, option.label || "—");
    button.classList.toggle("selected", chosen.has(index));
    button.onclick = picker.multiple
      ? () => {
          if (!chosen.delete(index)) chosen.add(index);
          button.classList.toggle("selected", chosen.has(index));
        }
      : choose(() => pick("", [index]));
    nodes.push(element("div", { className: "row" }, button));
  });
  if (picker.multiple)
    nodes.push(actions(element("button", { className: "primary", onclick: choose(() => pick("", [...chosen])) }, "Done")));
  open(nodes);
  sheet.querySelector(".selected")?.scrollIntoView({ block: "center" });
}

const copier = (toast: (text: string) => void) => (text: string) => () =>
  void navigator.clipboard.writeText(text).then(() => toast("Copied"), () => toast("Could not copy"));

/** The page copied something, but the phone wants a tap for it. */
export function showCopied(text: string, toast: (text: string) => void): void {
  open([
    heading("The page copied this"),
    element("p", {}, text.length > 300 ? `${text.slice(0, 300)}…` : text),
    actions(element("button", { className: "primary", onclick: choose(copier(toast)(text)) }, "Copy to this phone")),
  ]);
}

export function showContext(target: ContextTarget, send: Send, toast: (text: string) => void, paste: () => void): void {
  const copy = copier(toast);
  const rows = [
    ...(target.link
      ? [
          item("Open in new tab", () => send({ type: "newTab", url: target.link })),
          item("Copy link", copy(target.link)),
        ]
      : []),
    ...(target.image ? [item("Open image in new tab", () => send({ type: "newTab", url: target.image }))] : []),
    ...(target.selection ? [item("Copy text", copy(target.selection))] : []),
    ...(target.editable ? [item("Paste", paste)] : []),
  ];
  const title = target.link || target.image || target.selection.slice(0, 120);
  open([...(title ? [heading(title)] : []), ...rows.map((row) => element("div", { className: "row" }, row))]);
}

export function showDialog(dialog: { id: string; kind: string; message: string; defaultText: string }, send: Send): void {
  const input = dialog.kind === "prompt" ? element("input", { className: "field", value: dialog.defaultText, ariaLabel: "Answer" }) : null;
  const reply = (accept: boolean) => send({ type: "dialogReply", id: dialog.id, accept, ...(input ? { text: input.value } : {}) });
  const leaving = dialog.kind === "beforeunload";
  open(
    [
      element("p", {}, leaving ? "Leave this page? Changes you made may not be saved." : dialog.message),
      ...(input ? [input] : []),
      actions(
        ...(dialog.kind === "alert" ? [] : [element("button", { onclick: choose(() => reply(false)) }, leaving ? "Stay" : "Cancel")]),
        element("button", { className: "primary", onclick: choose(() => reply(true)) }, leaving ? "Leave" : "OK"),
      ),
    ],
    () => reply(dialog.kind === "alert"),
    dialog.id,
  );
}

export function showSignIn({ id, title, accounts }: SignIn, send: Send): void {
  const reply = (accept: boolean, account: number | null = null) => send({ type: "signInReply", id, accept, account });
  const rows = accounts.map(({ name, email, isNew }, index) => {
    const row = item(name || email, () => reply(true, index));
    const note = [name && email, isNew && "makes a new account here"].filter(Boolean).join(" · ");
    if (note) row.append(element("small", {}, note));
    return element("div", { className: "row" }, row);
  });
  open(
    [
      heading(title),
      ...rows,
      actions(
        element("button", { onclick: () => sheet.close() }, "Cancel"),
        ...(rows.length ? [] : [element("button", { className: "primary", onclick: choose(() => reply(true)) }, "Continue")]),
      ),
    ],
    () => reply(false),
    id,
  );
}

type FileRequest = { id: string; multiple: boolean; accept: string };

export function showUpload({ id, multiple, accept }: FileRequest, send: Send, upload: (files: File[]) => void): void {
  const input = element("input", { type: "file", multiple, accept, hidden: true });
  input.onchange = () => choose(() => upload([...(input.files ?? [])]))();
  open(
    [
      heading(accept.startsWith("image/") ? "This page wants a picture" : "This page wants a file"),
      input,
      actions(
        element("button", { onclick: () => sheet.close() }, "Cancel"),
        element("button", { className: "primary", onclick: () => input.click() }, "Choose from phone"),
      ),
    ],
    () => send({ type: "fileCancel", id }),
    id,
  );
}
