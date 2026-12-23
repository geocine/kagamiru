import type { Browser } from "./browser.ts";

/** Runs at most one Chrome: started when first needed, and never while the last one is still closing its profile. */
export class BrowserLifecycle {
  #current: Browser | null = null;
  #opening: Promise<Browser> | null = null;
  #closing: Promise<void> = Promise.resolve();
  #launch: () => Promise<Browser>;
  #exited: () => void;

  /** `exited` runs when Chrome ends without `close`: someone closed its window, or it crashed. */
  constructor(launch: () => Promise<Browser>, exited: () => void) {
    this.#launch = launch;
    this.#exited = exited;
  }

  get current(): Browser | null {
    return this.#current;
  }

  open(): Promise<Browser> {
    if (this.#opening) return this.#opening;
    const opening = this.#closing.then(this.#launch).then(
      (browser) => {
        if (this.#opening === opening) this.#current = browser;
        browser.once("exit", () => {
          if (this.#current !== browser) return;
          this.#current = this.#opening = null;
          this.#exited();
        });
        return browser;
      },
      (error) => {
        if (this.#opening === opening) this.#opening = null;
        throw error;
      },
    );
    this.#opening = opening;
    return opening;
  }

  close(): Promise<void> {
    const opening = this.#opening;
    if (!opening) return this.#closing;
    this.#opening = this.#current = null;
    this.#closing = opening.then((browser) => browser.quit()).catch(() => {});
    return this.#closing;
  }
}
