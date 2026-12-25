import type { ClientMessage, Field } from "../shared/protocol.ts";

/** What the keyboard is for when the page does not say, as when it draws its own text. */
const UNKNOWN: Field = { kind: "text", inputMode: "text", enterKeyHint: "", multiline: true };

/**
 * The bar where text is written on the phone, to reach the page all at once.
 *
 * Android opens its keyboard without fail only for a finger on a real field.
 * Asked by the page, seconds later on a slow network, it may not. So the field
 * is in sight, to be tapped when that happens.
 */
export class Keyboard {
  #form: HTMLFormElement;
  #area: HTMLTextAreaElement;
  /** Apart, as only this kind hides what is typed. */
  #password: HTMLInputElement;
  #erase: HTMLButtonElement;
  #send: (message: ClientMessage) => void;
  #changed: () => void;
  #field = UNKNOWN;
  #hiding = 0;

  constructor(form: HTMLFormElement, send: (message: ClientMessage) => void, changed: () => void) {
    this.#form = form;
    this.#area = form.querySelector("textarea")!;
    this.#password = form.querySelector("input")!;
    this.#erase = form.querySelector<HTMLButtonElement>(".erase")!;
    this.#send = send;
    this.#changed = changed;
    // A button that takes the focus would close the keyboard.
    for (const button of form.querySelectorAll("button")) button.addEventListener("mousedown", (event) => event.preventDefault());
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (this.#input.value) this.#submit(this.#input.value);
      else this.#send({ type: "key", key: "Enter" });
    });
    for (const input of [this.#area, this.#password]) {
      input.addEventListener("input", () => this.#update());
      input.addEventListener("keydown", (event) => {
        // Where a line break means nothing, Enter is Go, as in any field on the phone.
        if ((event as KeyboardEvent).key !== "Enter" || this.#field.multiline) return;
        event.preventDefault();
        this.#submit(`${this.#input.value}\n`);
      });
    }
    this.#repeat();
  }

  get #input(): HTMLTextAreaElement | HTMLInputElement {
    return this.#field.kind === "password" ? this.#password : this.#area;
  }

  get open(): boolean {
    return !this.#form.hidden;
  }

  /** The top edge of the bar on the screen. */
  get top(): number {
    return this.#form.getBoundingClientRect().top;
  }

  /** The field the page has in focus, even if the bar is to stay closed for now. */
  set field(field: Field | null) {
    this.#field = field ?? UNKNOWN;
    this.#area.hidden = this.#field.kind === "password";
    this.#password.hidden = !this.#area.hidden;
    this.#area.inputMode = this.#field.inputMode;
    this.#area.enterKeyHint = this.#field.multiline ? "enter" : this.#field.enterKeyHint || "go";
    this.#area.autocapitalize = this.#field.inputMode === "text" ? "sentences" : "none";
    this.#password.inputMode = this.#field.inputMode;
    this.#update();
  }

  show(): void {
    clearTimeout(this.#hiding);
    this.#form.hidden = false;
    this.#input.focus({ preventScroll: true });
    (navigator as { virtualKeyboard?: { show(): void } }).virtualKeyboard?.show();
    this.#changed();
  }

  /** What was written but not sent is still there the next time. */
  hide(): void {
    clearTimeout(this.#hiding);
    this.#input.blur();
    this.#form.hidden = true;
    this.#changed();
  }

  /** The page's field is gone. Pages often put another in its place, and nothing written here should vanish. */
  leave(): void {
    clearTimeout(this.#hiding);
    this.#hiding = window.setTimeout(() => {
      this.field = null;
      if (this.open && !this.#area.value) this.hide();
    }, 300);
  }

  #submit(text: string): void {
    this.#send({ type: "text", text });
    this.#input.value = "";
    this.#update();
  }

  /** With nothing written, the buttons are for the page: delete, and Enter. */
  #update(): void {
    const empty = !this.#input.value;
    this.#erase.hidden = !empty;
    const submit = this.#form.querySelector<HTMLButtonElement>(".submit")!;
    const [enter, send] = submit.querySelectorAll("svg");
    enter!.toggleAttribute("hidden", !empty);
    send!.toggleAttribute("hidden", empty);
    submit.ariaLabel = empty ? "Enter" : "Send";
    this.#changed();
  }

  #repeat(): void {
    let timer = 0;
    const erase = () => this.#send({ type: "key", key: "Backspace" });
    this.#erase.addEventListener("pointerdown", () => {
      clearTimeout(timer);
      erase();
      timer = window.setTimeout(function again() {
        erase();
        timer = window.setTimeout(again, 60);
      }, 450);
    });
    for (const type of ["pointerup", "pointercancel", "pointerleave"]) this.#erase.addEventListener(type, () => clearTimeout(timer));
    this.#erase.addEventListener("contextmenu", (event) => event.preventDefault());
  }
}
