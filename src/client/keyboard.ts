import type { ClientMessage, Field } from "../shared/protocol.ts";

/** Spaces the phone's keyboard can delete, so Backspace is noticed even when nothing was typed here. */
const PADDING = " ".repeat(64);

/** What turns `before` into `after`, typing at the end: delete some characters, then add some. */
export function diff(before: string, after: string): { remove: number; insert: string } {
  const a = [...before];
  const b = [...after];
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  return { remove: a.length - same, insert: b.slice(same).join("") };
}

/**
 * Mirrors a hidden input into the page. Android keyboards rewrite whole words
 * (autocorrect, swipe, composition) and send no usable key events, so this
 * compares text instead of listening for keys.
 */
export class Keyboard {
  #input: HTMLInputElement;
  #send: (message: ClientMessage) => void;
  #sent = PADDING;

  constructor(input: HTMLInputElement, send: (message: ClientMessage) => void) {
    this.#input = input;
    this.#send = send;
    input.addEventListener("input", () => this.#sync());
    input.addEventListener("paste", (event) => {
      const text = event.clipboardData?.getData("text/plain");
      if (!text) return;
      // This field has a single line, and would drop the line breaks.
      event.preventDefault();
      this.#send({ type: "paste", text });
      this.#reset();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== "Tab") return;
      event.preventDefault();
      this.#send({ type: "key", key: event.key });
      this.#reset();
    });
  }

  get open(): boolean {
    return document.activeElement === this.#input;
  }

  show(field: Field): void {
    this.#input.type = field.kind;
    this.#input.inputMode = field.inputMode;
    this.#input.enterKeyHint = field.enterKeyHint;
    this.#input.autocapitalize = field.inputMode === "text" && field.kind === "text" ? "sentences" : "none";
    this.#reset();
    this.#input.focus({ preventScroll: true });
    (navigator as { virtualKeyboard?: { show(): void } }).virtualKeyboard?.show();
  }

  hide(): void {
    this.#input.blur();
    this.#reset();
  }

  #reset(): void {
    this.#input.value = this.#sent = PADDING;
    this.#input.setSelectionRange(PADDING.length, PADDING.length);
  }

  #sync(): void {
    const { remove, insert } = diff(this.#sent, this.#input.value);
    this.#sent = this.#input.value;
    if (remove) this.#send({ type: "key", key: "Backspace", count: remove });
    if (insert) this.#send({ type: "text", text: insert });
    if (this.#sent.length < 8) this.#reset();
  }
}
