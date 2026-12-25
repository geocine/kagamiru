// Drives a real Chrome through the real server, as a phone would. Uses a temporary profile.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { Cdp } from "../src/server/cdp.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { ClientMessage, ServerMessage } from "../src/shared/protocol.ts";

/** What a site such as Google answers when Chrome shows its "Sign in with…" box. */
const signInProvider = (path: string): object | undefined =>
  ({
    "/.well-known/web-identity": { provider_urls: [`http://${siteUrl}/idp.json`] },
    "/idp.json": { accounts_endpoint: "/accounts", id_assertion_endpoint: "/token", login_url: "/second" },
    "/accounts": {
      accounts: ["ann", "ben"].map((id) => ({ id, name: id.toUpperCase(), email: `${id}@example.com`, approved_clients: ["1"] })),
    },
    "/token": { token: "ben" },
  })[path];

const stateDir = mkdtempSync(join(tmpdir(), "kagamiru-e2e-"));
const agents: string[] = [];
let posts = 0;
const site = createServer((request, response) => {
  if (request.url === "/second") agents.push(request.headers["user-agent"] ?? "");
  if (request.method === "POST" && request.url === "/paid") posts++;
  const provider = signInProvider(request.url ?? "");
  if (provider) {
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Access-Control-Allow-Origin", request.headers.origin ?? "*");
    response.setHeader("Access-Control-Allow-Credentials", "true");
    return void response.end(JSON.stringify(provider));
  }
  if (request.url === "/report") {
    response.setHeader("Content-Disposition", "attachment; filename*=UTF-8''r%C3%A9port%20(1).txt");
    return void response.end("0123456789");
  }
  response.setHeader("Content-Type", "text/html");
  const pages: Record<string, string> = {
    "/second": "<title>Second</title>",
    "/remember": `<title>Set</title><script>document.cookie = "kept=1; max-age=9999"; document.cookie = "session=1"</script>`,
    "/compose": `<title>Compose</title><style>*{margin:0}textarea{display:block;width:100%;height:100px}input{width:40px;height:100px}</style>
      <textarea oninput="document.title = 'Written ' + JSON.stringify(value)" onkeydown="if (event.key === 'Enter') { event.preventDefault(); document.title = 'Sent ' + JSON.stringify(value); }"></textarea>
      ${'<input maxlength="1" oninput="nextElementSibling?.focus(); document.title = `Code ${[...document.querySelectorAll(`input`)].map((box) => box.value).join(``)}`" />'.repeat(6)}`,
    "/account": `<title>Account</title><script>document.title = document.cookie.split("; ").sort().join()</script>`,
    "/login": `<title>Login</title><script>
      navigator.credentials.get({ identity: { providers: [{ configURL: "http://localhost:" + location.port + "/idp.json", clientId: "1", nonce: "1" }] } })
        .then(({ token }) => (document.title = "Signed in as " + token), (error) => (document.title = "Refused: " + error.name));
    </script>`,
    "/form": `<title>Form</title><form method="post" action="/paid"><button style="width: 90%; height: 200px">Pay</button></form>`,
    "/paid": "<title>Paid</title>",
    "/draft": `<title>Draft</title><body onclick="document.title = 'Dirty'"><p style="height: 400px">Text</p><script>onbeforeunload = (event) => event.preventDefault()</script>`,
    "/late": `<title>Late</title><body onclick="setTimeout(() => (document.title = 'Said ' + confirm('Late?')), 500)"><p style="height: 400px">Text</p>`,
    "/pictures": `<title>Pictures</title><style>* { margin: 0 } input, iframe { display: block; width: 100%; height: 200px; border: 0 }</style>
      <input type="file" accept="image/*" multiple onchange="document.title = 'Got ' + [...files].map((file) => file.name + file.size)" />
      <iframe src="http://127.0.0.1:${siteUrl.split(":")[1]}/framed-picture"></iframe>
      <script>onmessage = ({ data }) => (document.title = data); if (window.showOpenFilePicker) document.title = "Would open a window on the PC";</script>`,
    "/chat": `<title>Chat</title><body><button style="width: 100%; height: 100px">Attach</button><script>
      document.querySelector("button").onclick = () => {
        const input = document.createElement("input");
        input.type = "file";
        input.onchange = () => (document.title = "Chat got " + input.files[0].name);
        input.oncancel = () => (document.title = "Chat got nothing");
        input.click();
      };
      onkeydown = () => { for (const end = Date.now() + 400; Date.now() < end; ); history.pushState(null, "", "/chat/second"); document.title = "Second chat"; };</script>`,
    "/clipboard": `<title>Clipboard</title><style>* { margin: 0 } button, textarea, div { display: block; width: 100%; height: 100px }</style>
      <button onclick="navigator.clipboard.writeText('by text')">1</button>
      <button onclick="navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob(['by item'], { type: 'text/plain' }) })])">2</button>
      <button onclick="const area = document.createElement('textarea'); area.value = 'by command'; document.body.append(area); area.select();
        area.oncopy = (event) => event.stopPropagation(); document.execCommand('copy'); area.remove()">3</button>
      <textarea oninput="document.title = JSON.stringify(value)"></textarea>
      <div contenteditable onpaste="event.preventDefault(); document.title = 'Editor ' + JSON.stringify(event.clipboardData.getData('text/plain'))"></div>
      <p style="height: 40px">Words <b>to</b> copy</p><a href="/second" style="display: block; height: 100px">Link</a>`,
    "/busy": `<title>Busy</title><body onclick="for (;;);"><p style="height: 400px">Text</p>`,
    "/framed-picture": `<style>* { margin: 0 } input { display: block; width: 100%; height: 200px }</style>
      <input type="file" accept=".png" onchange="parent.postMessage('Framed ' + files[0].name, '*')" />`,
    "/frame": `<input type="email" style="width: 90%; height: 50px" />`,
  };
  const html = pages[(request.url ?? "").split("?")[0]!] ?? readFileSync(join(import.meta.dirname, "fixture.html"), "utf8");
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

// To reach what only goes wrong by accident: a lost capture page, a crashed tab.
let captureSocket: WebSocket | undefined;
const { handleUpgrade } = WebSocketServer.prototype;
WebSocketServer.prototype.handleUpgrade = function (request, socket, head, done) {
  handleUpgrade.call(this, request, socket, head, (ws, req) => {
    if (request.url?.startsWith("/capture")) {
      captureSocket = ws;
      ws.on("message", (data: Buffer) => void (String(data).includes('"shown"') && (shown = true)));
    }
    done(ws, req);
  });
};
let cdp: Cdp;
/** Session of the page last touched. */
let tapped = "";
let sized = "";
let shown = false;
const cdpSend = Cdp.prototype.send;
Cdp.prototype.send = function (...args) {
  cdp = this;
  if (args[0] === "Emulation.setDeviceMetricsOverride" && shown) sized = args[2]!;
  if (args[0] === "Input.dispatchTouchEvent") tapped = args[2]!;
  return cdpSend.apply(this, args) as Promise<any>;
};

const send = (message: ClientMessage) => phone.send(JSON.stringify(message));
async function until<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, ms = 10_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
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
let confirming = true;
async function connect(transport: "jpeg" | "webrtc" = "jpeg"): Promise<void> {
  seen = [];
  const socket = (phone = new WebSocket(`${origin.replace("http", "ws")}/ws?width=412&height=760&dpr=2`, { headers: { origin, cookie } }));
  phone.on("message", (data, binary) => {
    if (binary) frames++;
    else seen.push(JSON.parse(String(data)));
    if (binary && confirming) socket.send(JSON.stringify({ type: "frame" }));
  });
  await next("state");
  send({ type: "stream", transport });
  send({ type: "viewport", viewport: { width: 412, height: 760, dpr: 2 } });
}
before(async () => {
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  siteUrl = `localhost:${(site.address() as { port: number }).port}`;
  // Not into the Downloads folder of whoever runs this.
  mkdirSync(join(stateDir, "profile", "Default"), { recursive: true });
  writeFileSync(join(stateDir, "profile", "Default", "Preferences"), JSON.stringify({ download: { default_directory: join(stateDir, "downloads") } }));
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
  const { id, message } = await next("dialog");
  assert.equal(message, "Really?");
  send({ type: "dialogReply", id, accept: true });
  assert.equal((await next("promptClosed")).id, id);
});

test("Chrome's own sign-in box is answered from the phone, also after reconnecting", async () => {
  const login = async () => {
    seen = [];
    send({ type: "navigate", input: `http://${siteUrl}/login` });
    return (await next("signIn")).signIn;
  };
  await login();
  phone.terminate();
  await connect();
  const { id, accounts } = (await next("signIn")).signIn;
  assert.deepEqual(accounts.map(({ email }) => email), ["ann@example.com", "ben@example.com"]);
  send({ type: "signInReply", id, accept: true, account: 1 });
  await titled("Signed in as ben");
  send({ type: "signInReply", id: (await login()).id, accept: false, account: null });
  await until("refusal", () => activeTab()?.title.startsWith("Refused"));
  send({ type: "navigate", input: siteUrl });
  await titled("Fixture");
});

const upload = (id: string, index: number, name: string, last = false, choice = "1", turn = 1) =>
  fetch(`${origin}/api/upload?${new URLSearchParams({ id, choice, turn: String(turn), index: String(index), name, ...(last ? { last: "1" } : {}) })}`, {
    method: "POST",
    headers: { origin, cookie },
    body: "hello",
  }).then(({ status }) => status);
const go = async (path: string, title: string) => {
  send({ type: "navigate", input: `http://${siteUrl}${path}` });
  await titled(title);
};

test("pictures go from the phone to the page, whatever the connection does meanwhile", async () => {
  await go("/pictures", "Pictures");
  tap(100);
  const { id, accept, multiple } = await next("file");
  assert.deepEqual([accept, multiple], ["image/*", true]);
  assert.equal(await upload(id, 0, "..\\..\\a:b.png"), 200);
  phone.terminate();
  await connect();
  assert.equal((await next("file")).id, id, "asked again, as the same request");
  assert.equal(await upload(id, 2, "c.png"), 409, "one is missing");
  assert.equal(await upload(id, 1, "c.png"), 200);
  assert.equal(await upload(id, 1, "c.png", true), 200, "sent again, as the answer got lost");
  await titled("Got a_b.png5,c.png5");
  assert.equal(await upload(id, 1, "c.png", true), 200);
});

test("a picture reaches a field inside another site's frame", async () => {
  tap(300);
  const { id, accept } = await next("file");
  assert.equal(accept, ".png");
  assert.equal(await upload(id, 0, "d.png", true), 200);
  await titled("Framed d.png");
});

test("files for a request that is over go nowhere", async () => {
  tap(100);
  const { id } = await next("file");
  assert.equal(await upload(id, 0, "private.txt"), 200);
  send({ type: "fileCancel", id });
  await next("promptClosed");
  tap(100);
  const second = await next("file");
  assert.equal(await upload(id, 1, "late.txt", true), 409);
  assert.equal(await upload(second.id, 0, "wanted.txt", true), 200);
  await titled("Got wanted.txt5");
  tap(100);
  const third = await next("file");
  await go("", "Fixture");
  assert.equal(await upload(third.id, 0, "x.txt", true), 409, "the page is gone");
});

test("two selections for one request are never mixed", async () => {
  await go("/pictures", "Pictures");
  tap(100);
  const { id } = await next("file");
  assert.equal(await upload(id, 0, "a1.png", false, "A"), 200);
  assert.equal(await upload(id, 0, "b1.png", false, "B", 2), 200);
  assert.equal(await upload(id, 1, "a2.png", true, "A"), 409);
  assert.equal(await upload(id, 0, "a1.png", false, "A"), 409);
  assert.equal(await upload(id, 0, "c1.png", false, "C"), 409, "from before B, though it comes later");
  assert.equal(await upload(id, 1, "b2.png", true, "B", 2), 200);
  await titled("Got b1.png5,b2.png5");
});

test("a field the page never displayed gets its file, or hears that there is none", async () => {
  await go("/chat", "Chat");
  tap(50);
  const { id } = await next("file");
  await cdp.send("HeapProfiler.collectGarbage", {}, tapped);
  assert.equal(await upload(id, 0, "menu.png", true), 200);
  await titled("Chat got menu.png");
  tap(50);
  send({ type: "fileCancel", id: (await next("file")).id });
  await titled("Chat got nothing");
});

test("a file does not follow into another conversation", async () => {
  tap(50);
  const { id } = await next("file");
  assert.equal(await upload(id, 0, "first.png"), 200);
  // Still busy with the move when the last file comes, so Chrome has not told of it yet.
  send({ type: "key", key: "Escape" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await upload(id, 1, "private.png", true), 409);
  await titled("Second chat");
});

test("a page stuck in its own script says so, and can be loaded again", async () => {
  await go("/busy", "Busy");
  tap(200);
  await until("the check", () => server.browser!.state.crashed, 25_000);
  const before = frames;
  send({ type: "reload" });
  await until("a picture again", () => !server.browser!.state.crashed && frames > before);
  await go("", "Fixture");
});

test("a question asked while no phone was there is waiting for the next one", async () => {
  await go("/late", "Late");
  tap(200);
  await new Promise((resolve) => setTimeout(resolve, 200));
  phone.terminate();
  await new Promise((resolve) => setTimeout(resolve, 700));
  await connect();
  send({ type: "dialogReply", id: (await next("dialog")).id, accept: true });
  await titled("Said true");
});

test("closing a tab asks about unsaved changes", async () => {
  await go("/draft", "Draft");
  tap(200);
  await titled("Dirty");
  send({ type: "closeTab", id: activeTab()!.id });
  const { id, kind } = await next("dialog");
  assert.equal(kind, "beforeunload");
  send({ type: "dialogReply", id, accept: false });
  await next("promptClosed");
  assert.equal(activeTab()?.title, "Dirty");
  send({ type: "closeTab", id: activeTab()!.id });
  send({ type: "dialogReply", id: (await next("dialog")).id, accept: true });
  await until("the blank tab", () => server.browser!.state.tabs.length === 1 && activeTab()?.url === "about:blank");
  await go("", "Fixture");
});

test("a finger that was down when the phone left does not swallow the next tap", async () => {
  send({ type: "touch", phase: "touchStart", points: [{ id: 0, x: 300, y: 600 }] });
  await new Promise((resolve) => setTimeout(resolve, 200));
  phone.terminate();
  await connect();
  tap(146);
  send({ type: "pick", id: (await next("picker")).picker.id, value: "", indexes: [0] });
});

test("a crashed page says so, and can be loaded again", async () => {
  void cdp.send("Page.crash", {}, tapped).catch(() => {});
  await until("the crash", () => server.browser!.state.crashed);
  const before = frames;
  send({ type: "reload" });
  await until("a picture again", () => !server.browser!.state.crashed && frames > before + 1);
});

test("a phone that is behind on pictures gets no more of them until it has caught up", async () => {
  confirming = false;
  const before = frames;
  for (let step = 0; step < 40; step++) {
    send({ type: "touch", phase: step ? "touchMove" : "touchStart", points: [{ id: 0, x: 200, y: 700 - step * 12 }] });
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  send({ type: "touch", phase: "touchEnd", points: [] });
  confirming = true;
  assert.ok(frames - before <= 4, `${frames - before} pictures were sent`);
  assert.ok(frames > before);
  phone.terminate();
  await connect();
  await go("", "Fixture");
});

test("a new tab gets the phone's size once more when it is in front, as Chrome forgets it", async () => {
  shown = false;
  sized = "";
  send({ type: "newTab", url: `http://${siteUrl}/second` });
  await until("its size", () => sized, 1_400); // Before the regular check would do it.
  await titled("Second");
  send({ type: "closeTab", id: activeTab()!.id });
  await titled("Fixture");
});

test("tapping a field asks for the keyboard", async () => {
  tap(443);
  assert.equal((await next("focus")).field?.kind, "text");
  const log = async (text: string) =>
    until(text, async () => (await cdp.send("Runtime.evaluate", { expression: "log.textContent" }, tapped)).result.value === text);
  send({ type: "text", text: "héllo" });
  await log("text héllo");
  send({ type: "text", text: " you\n" });
  await log("enter héllo you");
});

test("text written on the phone arrives whole, and only a line break at its end is Enter", async () => {
  send({ type: "newTab", url: `http://${siteUrl}/compose` });
  await titled("Compose");
  tap(50);
  assert.equal((await next("focus")).field?.multiline, true);
  send({ type: "text", text: "one\ntwo" });
  await titled(`Written ${JSON.stringify("one\ntwo")}`);
  send({ type: "text", text: "\nthree\n" });
  await titled(`Sent ${JSON.stringify("one\ntwo\nthree")}`);
  // A tap elsewhere takes the focus away, but not the field the text was meant for.
  tap(400);
  await until("the field to lose the focus", () => seen.some((message) => message.type === "focus" && !message.field));
  send({ type: "text", text: "!" });
  await titled(`Written ${JSON.stringify("one\ntwo\nthree!")}`);
  // Boxes for a code, each taking one digit and passing the focus on.
  tap(150, 20);
  await until("the first box", () => seen.some((message) => message.type === "focus" && message.field?.multiline === false));
  send({ type: "text", text: "123456" });
  await titled("Code 123456");
  send({ type: "closeTab", id: activeTab()!.id });
  await titled("Fixture");
});

test("what a page copies reaches the phone, and what the phone pastes reaches the page", async () => {
  send({ type: "newTab", url: `http://${siteUrl}/clipboard` });
  await titled("Clipboard");
  for (const [y, text] of [[50, "by text"], [150, "by item"], [250, "by command"]] as const) {
    tap(y);
    assert.equal((await next("copy")).text, text);
  }
  tap(350);
  await next("focus");
  send({ type: "paste", text: "one\ntwo" });
  await titled(JSON.stringify("one\ntwo"));
  tap(450);
  await until("the editor", () => seen.some((message) => message.type === "focus" && message.field));
  send({ type: "paste", text: "three\nfour" });
  await titled(`Editor ${JSON.stringify("three\nfour")}`);
  // Holding a finger there.
  const hold = async (y: number) => {
    seen = [];
    send({ type: "touch", phase: "touchStart", points: [{ id: 0, x: 60, y }] });
    const { target } = await next("context");
    send({ type: "touch", phase: "touchEnd", points: [] });
    return target;
  };
  assert.deepEqual(await hold(350), { link: "", image: "", selection: "one\ntwo", editable: true });
  assert.deepEqual(await hold(510), { link: "", image: "", selection: "Words to copy", editable: false });
  assert.deepEqual(await hold(560), { link: `http://${siteUrl}/second`, image: "", selection: "Link", editable: false });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.match(activeTab()!.url, /clipboard$/, "the link is not followed");
  send({ type: "closeTab", id: activeTab()!.id });
  await titled("Fixture");
});

test("a download can be fetched by the phone, whole or in part, also after reconnecting", async () => {
  seen = [];
  send({ type: "navigate", input: `http://${siteUrl}/report` });
  const { files } = await until("the file", () =>
    seen.find((message): message is Extract<ServerMessage, { type: "downloads" }> => message.type === "downloads" && message.files.length > 0),
  );
  assert.deepEqual(files.map(({ name, size }) => [name, size]), [["réport (1).txt", 10]]);
  phone.terminate();
  await connect();
  const again = await next("downloads").catch(() => null);
  assert.deepEqual(again?.files, files);
  const fetchFile = (headers: Record<string, string>, id = files[0]!.id) => fetch(`${origin}/api/download?id=${id}`, { headers });
  assert.equal((await fetchFile({})).status, 401);
  assert.equal((await fetchFile({ cookie }, "../devices.json")).status, 404);
  const whole = await fetchFile({ cookie });
  assert.equal(whole.headers.get("content-disposition"), "attachment; filename*=UTF-8''r%C3%A9port%20%281%29.txt");
  assert.equal(await whole.text(), "0123456789");
  const rest = await fetchFile({ cookie, range: "bytes=4-", "if-range": whole.headers.get("etag")! });
  assert.deepEqual([rest.status, rest.headers.get("content-range"), await rest.text()], [206, "bytes 4-9/10", "456789"]);
  assert.equal((await fetchFile({ cookie, range: "bytes=4-", "if-range": '"old"' })).status, 200);
  assert.equal((await fetchFile({ cookie, range: "bytes=10-" })).status, 416);
  seen = [];
  send({ type: "downloadSeen", id: files[0]!.id });
  assert.deepEqual((await next("downloads")).files, []);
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
  send({ type: "newTab", url: `http://${siteUrl}/second` });
  await titled("Second");
  assert.equal(server.browser!.state.desktop, false, "only that tab");
  send({ type: "closeTab", id: activeTab()!.id });
  await until("the first tab", () => server.browser!.state.desktop);
});

test("Chrome sleeps when nobody is using it, and wakes with the same tabs and logins", async () => {
  send({ type: "navigate", input: `http://${siteUrl}/remember` });
  await titled("Set");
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
  assert.equal(server.browser!.state.desktop, false);
  // The site is asked for the page a phone gets, though Chrome first asks for these tabs as a PC.
  await until("a phone's request", () => agents.at(-1)?.includes("Mobile"));
  send({ type: "navigate", input: `http://${siteUrl}/account` });
  await titled("kept=1,session=1");
});

test("a file reaches a page that came back with Chrome", async () => {
  await go("/pictures?a=%E6%97%A5 b", "Pictures");
  send({ type: "visible", visible: false });
  await until("sleep", () => server.browser === null);
  await connect();
  await until("the page", () => activeTab()?.title === "Pictures" && !server.browser!.state.loading);
  await new Promise((resolve) => setTimeout(resolve, 500));
  tap(100);
  const { id } = await next("file");
  assert.equal(await upload(id, 0, "woken.png", true), 200);
  await titled("Got woken.png5");
});

test("a sent form is never sent again by itself", async () => {
  await go("/form", "Form");
  tap(100);
  await titled("Paid");
  assert.equal(posts, 1);
  send({ type: "desktop", on: true });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(posts, 1, "nor for the desktop site");
  send({ type: "visible", visible: false });
  await until("sleep", () => server.browser === null);
  await connect();
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.equal(posts, 1, "nor when Chrome wakes");
});

test("video comes back after the capture page or Chrome is lost", async () => {
  const offers = () => seen.filter((message) => message.type === "signal" && "description" in message.signal).length;
  phone.terminate();
  await connect("webrtc");
  await until("an offer", () => offers() === 1);
  captureSocket!.terminate();
  await until("another offer", () => offers() === 2);
  process.kill(server.browser!.pid!);
  await next("closed");
  await connect("webrtc");
  await until("an offer from the new Chrome", () => offers() === 1);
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
