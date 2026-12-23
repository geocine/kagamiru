import type { Connection, Speed } from "./connection.ts";

const KEY = "speed";
const EVERY_MS = 1_000;
/** The way through Tailscale can change, but seldom does. */
const PATH_EVERY = 10;

/** A page that stands still sends nothing, which is not a fault. */
export function describe({ pingMs, fps, bitsPerSecond, loss, pictures }: Speed): string {
  const megabits = bitsPerSecond / 1e6;
  return [
    pingMs === null ? "… ms" : `${Math.round(pingMs)} ms`,
    fps < 0.5 ? "still" : `${Math.round(fps)} fps`,
    `${megabits.toFixed(megabits < 10 ? 1 : 0)} Mb/s`,
    ...(loss >= 0.001 ? [`${(loss * 100).toFixed(1)}% lost`] : []),
    ...(pictures ? ["pictures"] : []),
  ].join(" · ");
}

/** The small line in the corner that tells how fast it goes. */
export class Meter {
  #box: HTMLElement;
  #connection: Connection;
  #timer = 0;
  #path = "";

  constructor(box: HTMLElement, connection: Connection) {
    this.#box = box;
    this.#connection = connection;
    if (localStorage.getItem(KEY)) this.toggle();
  }

  get on(): boolean {
    return this.#timer !== 0;
  }

  toggle(): void {
    if (this.on) {
      clearInterval(this.#timer);
      this.#timer = 0;
      localStorage.removeItem(KEY);
    } else {
      let round = 0;
      const update = () => {
        if (document.visibilityState !== "visible") return;
        this.#connection.ping();
        if (round++ % PATH_EVERY === 0) this.#connection.send({ type: "path" });
        void this.#connection.speed().then((speed) => speed && (this.#box.textContent = describe(speed) + this.#path));
      };
      this.#timer = window.setInterval(update, EVERY_MS);
      localStorage.setItem(KEY, "1");
      this.#box.textContent = "Measuring…";
      update();
    }
    this.#box.hidden = !this.on;
  }

  setPath(relay: string | null): void {
    this.#path = relay ? ` · relay ${relay}` : " · direct";
  }
}
