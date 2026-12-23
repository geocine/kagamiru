import type { Readable, Writable } from "node:stream";
import { EventEmitter } from "node:events";

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

/**
 * Chrome DevTools Protocol over --remote-debugging-pipe. A pipe rather than a
 * port: anything that reaches a debugging port controls every signed-in account.
 * Events are emitted as `method` with (params, sessionId).
 */
export class Cdp extends EventEmitter {
  #nextId = 1;
  #pending = new Map<number, Pending>();
  #chunks: Buffer[] = [];
  #input: Writable;

  constructor(input: Writable, output: Readable) {
    super();
    this.setMaxListeners(100);
    this.#input = input;
    input.on("error", () => this.close());
    output.on("error", () => this.close());
    output.on("close", () => this.close());
    output.on("data", (chunk: Buffer) => this.#read(chunk));
  }

  send<T = any>(method: string, params: object = {}, sessionId?: string, timeoutMs = 15_000): Promise<T> {
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#input.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }

  close(): void {
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new Error("Chrome closed"));
    }
    this.#pending.clear();
  }

  #read(chunk: Buffer): void {
    let start = 0;
    for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
      this.#chunks.push(chunk.subarray(start, end));
      const text = Buffer.concat(this.#chunks).toString("utf8");
      this.#chunks = [];
      start = end + 1;
      this.#dispatch(JSON.parse(text));
    }
    if (start < chunk.length) this.#chunks.push(chunk.subarray(start));
  }

  #dispatch(message: any): void {
    if (message.id === undefined) {
      this.emit(message.method, message.params, message.sessionId);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(`CDP: ${message.error.message}`));
    else pending.resolve(message.result);
  }
}
