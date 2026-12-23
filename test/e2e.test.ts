// Drives a real Chrome through the real server, as a phone would. Uses a temporary profile.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { ClientMessage, ServerMessage } from "../src/shared/protocol.ts";

const stateDir = mkdtempSync(join(tmpdir(), "kagamiru-e2e-"));
const site = createServer((request, response) => {
  response.setHeader("Content-Type", "text/html");
  const pages: Record<string, string> = {
    "/second": "<title>Second</title>",
    "/frame": `<input type="email" style="width: 90%; height: 50px" />`,
  };
  const html = pages[request.url ?? ""] ?? readFileSync(join(import.meta.dirname, "fixture.html"), "utf8");
  // From another site, so Chrome gives the frame its own process, as it does for embedded sign-in forms.
  response.end(html.replace('src="/frame"', `src="http://127.0.0.1:${siteUrl.split(":")[1]}/frame"`));
});
let server: RunningServer;
let origin = "";
let siteUrl = "";
let phone: WebSocket;
let frames = 0;
let seen: ServerMessage[] = [];

const IDLE_MS = 1_000;

const send = (message: ClientMessage) => phone.send(JSON.stringify(message));
async function until<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  for (const end = Date.now() + 10_000; Date.now() < end; ) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
const next = <K extends ServerMessage["type"]>(type: K) =>
  until(type, () => {
    const index = seen.findIndex((message) => message.type === type);
    return index === -1 ? undefined : (seen.splice(0, index + 1).at(-1) as Extract<ServerMessage, { type: K }>);
  });
const activeTab = () => server.browser!.state.tabs.find((tab) => tab.id === server.browser!.state.activeId);
const titled = (title: string) => until(`title ${title}`, () => activeTab()?.title === title);
const tap = (y: number, x = 60) => {
  seen = [];
  send({ type: "touch", phase: "touchStart", points: [{ id: 0, x, y }] });
  send({ type: "touch", phase: "touchEnd", points: [] });
};
const pair = (code: string, from = origin) =>
  fetch(`${origin}/api/pair`, { method: "POST", headers: { origin: from }, body: JSON.stringify({ code, label: "Test" }) });
const refused = (headers: Record<string, string>) =>
  new Promise<boolean>((resolve) => {
    const socket = new WebSocket(`${origin.replace("http", "ws")}/ws`, { headers });
    socket.on("open", () => (socket.close(), resolve(false)));
    socket.on("error", () => resolve(true));
  });

let cookie = "";
async function connect(): Promise<void> {
  seen = [];
  phone = new WebSocket(`${origin.replace("http", "ws")}/ws`, { headers: { origin, cookie } });
  phone.on("message", (data, binary) => {
    if (binary) frames++;
    else seen.push(JSON.parse(String(data)));
  });
  await next("state");
  send({ type: "stream", transport: "jpeg" });
  send({ type: "viewport", viewport: { width: 412, height: 760, dpr: 2 } });
}
before(async () => {
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  siteUrl = `localhost:${(site.address() as { port: number }).port}`;
  server = await startServer({ stateDir, port: 0, publicHost: null, chromeArgs: ["--window-position=-4000,0"], idleMs: IDLE_MS });
  origin = `http://localhost:${server.port}`;
  const response = await pair(server.auth.issueCode().code);
  cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal(server.browser, null, "Chrome waits for a phone");
  await connect();
  send({ type: "navigate", input: siteUrl });
  await titled("Fixture");
  await until("a picture", () => frames > 0);
});
after(async () => {
  phone?.terminate();
  await server?.close();
  site.close();
  rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("strangers are refused", async () => {
  assert.equal((await pair("WRONGCODE")).status, 401);
  assert.equal((await pair(server.auth.issueCode().code, "https://evil.example")).status, 403);
  assert.ok(await refused({ origin }));
  assert.ok(await refused({ origin: "https://evil.example", cookie }));
  assert.equal((await fetch(`${origin}/api/upload`, { method: "POST", headers: { origin }, body: "x" })).status, 401);
  assert.equal((await fetch(`${origin}/admin/devices`, { headers: { cookie } })).status, 401);
});

test("a dropdown opens on the phone and the choice reaches the page", async () => {
  tap(146);
  const { picker } = await next("picker");
  assert.deepEqual(picker.options.map(({ label }) => label), ["One", "Two", "Three"]);
  send({ type: "pick", id: picker.id, value: "", indexes: [2] });
  tap(146);
  assert.equal((await next("picker")).picker.value, "Three");
});

test("page dialogs are answered from the phone", async () => {
  tap(204);
  assert.equal((await next("dialog")).message, "Really?");
  send({ type: "dialogReply", accept: true });
  await next("dialogClosed");
});

test("a file goes from the phone to the page", async () => {
  tap(253);
  await next("file");
  const response = await fetch(`${origin}/api/upload?name=${encodeURIComponent("..\\..\\a:b.txt")}&last=1`, {
    method: "POST",
    headers: { origin, cookie },
    body: "hello",
  });
  assert.equal(response.status, 200);
  assert.equal(server.browser!.expectsFiles, false);
});

test("a file from a cancelled request is not sent to the next one", async () => {
  const upload = (name: string, last = "") =>
    fetch(`${origin}/api/upload?name=${name}${last}`, { method: "POST", headers: { origin, cookie }, body: name });
  tap(253);
  await next("file");
  assert.equal((await upload("private.txt")).status, 200);
  send({ type: "fileCancel" });
  await until("the cancel", () => !server.browser!.expectsFiles);
  tap(253);
  await next("file");
  assert.equal((await upload("wanted.txt", "&last=1")).status, 200);
  await titled("Files: wanted.txt");
  send({ type: "navigate", input: siteUrl });
  await titled("Fixture");
});

test("tapping a field asks for the keyboard", async () => {
  tap(443);
  assert.equal((await next("focus")).field?.kind, "text");
  send({ type: "text", text: "héllo" });
});

test("fields inside another site's frame work too", async () => {
  tap(515, 100);
  // The field above reports losing focus first.
  await until("the email field", () => seen.some((message) => message.type === "focus" && message.field?.inputMode === "email"));
});

test("a popup becomes the active tab, and Back closes it", async () => {
  tap(79);
  await titled("Second");
  assert.equal(server.browser!.state.canGoBack, true);
  send({ type: "history", delta: -1 });
  await titled("Fixture");
  assert.equal(server.browser!.state.tabs.length, 1);
});

test("desktop site is laid out wide, and pinching zooms into it", async () => {
  send({ type: "desktop", on: true });
  await until("desktop mode", () => server.browser!.state.desktop && !server.browser!.state.loading);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const fingers = (gap: number) => [{ id: 0, x: 200, y: 300 - gap }, { id: 1, x: 200, y: 300 + gap }];
  send({ type: "touch", phase: "touchStart", points: fingers(40) });
  for (let gap = 50; gap <= 140; gap += 10) {
    send({ type: "touch", phase: "touchMove", points: fingers(gap) });
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
  send({ type: "touch", phase: "touchEnd", points: [] });
  await titled("Zoomed at 1280");
});

test("Chrome sleeps when nobody is using it, and wakes with the same tabs", async () => {
  send({ type: "newTab", url: `http://${siteUrl}/second` });
  await titled("Second");
  send({ type: "newTab", url: `http://${siteUrl}/frame` });
  await until("three tabs", () => server.browser!.state.tabs.length === 3 && activeTab()?.url.endsWith("/frame"));
  const urls = () => server.browser!.state.tabs.map((tab) => tab.url).sort();
  const before = urls();
  send({ type: "activateTab", id: server.browser!.state.tabs.find((tab) => tab.title === "Second")!.id });
  await titled("Second");
  await new Promise((resolve) => setTimeout(resolve, IDLE_MS * 2));
  assert.ok(server.browser, "stays awake while a phone is watching");

  send({ type: "visible", visible: false });
  await until("sleep", () => server.browser === null);
  await connect();
  await until("the same tabs", () => server.browser!.state.tabs.length === 3);
  assert.deepEqual(urls(), before);
  assert.ok(activeTab()?.url.endsWith("/second"), "the tab in front is in front again");
});

test("a size sent before the stream request does not start the picture twice", async () => {
  phone.terminate();
  await connect();
  phone.terminate();
  seen = [];
  phone = new WebSocket(`${origin.replace("http", "ws")}/ws`, { headers: { origin, cookie } });
  phone.on("message", (data, binary) => void (binary || seen.push(JSON.parse(String(data)))));
  await new Promise((resolve) => phone.once("open", resolve));
  const viewport = { type: "viewport", viewport: { width: 400, height: 700, dpr: 2 } } as const;
  send(viewport);
  send({ type: "stream", transport: "webrtc" });
  send(viewport);
  const offers = () => seen.filter((message) => message.type === "signal" && "description" in message.signal).length;
  await until("an offer", () => offers() > 0);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(offers(), 1);
});
