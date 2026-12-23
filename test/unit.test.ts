import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { diff } from "../src/client/keyboard.ts";
import { describe } from "../src/client/meter.ts";
import { Auth, PAIRING_TTL_MS, SESSION_TTL_MS } from "../src/server/auth.ts";
import { fromPc, fromPhone } from "../src/server/ice.ts";
import { lockHolder, takeLock } from "../src/server/lock.ts";
import { taskXml } from "../src/server/service.ts";
import { isTailnetAddress, relayTo, serveTarget } from "../src/server/tailscale.ts";
import { resolveAddress } from "../src/server/url.ts";

const authAt = (clock: { now: number }) =>
  new Auth(join(mkdtempSync(join(tmpdir(), "kagamiru-")), "devices.json"), () => clock.now);

test("a pairing code works once, however it is typed", () => {
  const auth = authAt({ now: 0 });
  const { code } = auth.issueCode();
  const token = auth.redeem(` ${code.toLowerCase().replace(/(.{4})/g, "$1-")}`, "Phone");
  assert.ok(token);
  assert.equal(auth.authenticate(token)?.label, "Phone");
  assert.equal(auth.redeem(code, "Other"), null);
});

test("the speed line says what matters", () => {
  const speed = { pingMs: 41.6, fps: 59.7, bitsPerSecond: 3_140_000, loss: 0, pictures: false };
  assert.equal(describe(speed), "42 ms · 60 fps · 3.1 Mb/s");
  assert.equal(describe({ pingMs: null, fps: 0, bitsPerSecond: 0, loss: 0.021, pictures: true }), "… ms · still · 0.0 Mb/s · 2.1% lost · pictures");
});

test("the way to the phone is direct, through a relay, or unknown", () => {
  const status = (peer: object) => ({ Peer: { key: { TailscaleIPs: ["100.64.0.2"], Active: true, Relay: "sin", CurAddr: "", PeerRelay: "", ...peer } } });
  assert.equal(relayTo(status({ CurAddr: "192.0.2.1:41641" }), "100.64.0.2"), null);
  assert.equal(relayTo(status({}), "100.64.0.2"), "sin");
  assert.equal(relayTo(status({ PeerRelay: "192.0.2.9:7777:vni:1" }), "100.64.0.2"), "of yours");
  assert.equal(relayTo(status({ Active: false }), "100.64.0.2"), undefined);
  assert.equal(relayTo(status({}), "100.64.0.3"), undefined);
});

test("codes and sessions expire, and revoking ends a session", () => {
  const clock = { now: 0 };
  const auth = authAt(clock);
  const late = auth.issueCode().code;
  clock.now = PAIRING_TTL_MS + 1;
  assert.equal(auth.redeem(late, ""), null);
  const token = auth.redeem(auth.issueCode().code, "")!;
  auth.revoke(auth.list()[0]!.id);
  assert.equal(auth.authenticate(token), null);
  const next = auth.redeem(auth.issueCode().code, "")!;
  clock.now += SESSION_TTL_MS + 1;
  assert.equal(auth.authenticate(next), null);
});

test("guessing is cut off", () => {
  const auth = authAt({ now: 0 });
  const { code } = auth.issueCode();
  for (let i = 0; i < 10; i++) auth.redeem("WRONG", "");
  assert.equal(auth.redeem(code, ""), null);
});

test("address bar: addresses, searches, and no local files", () => {
  assert.equal(resolveAddress("example.com/a?b"), "https://example.com/a?b");
  assert.equal(resolveAddress("localhost:3000"), "http://localhost:3000/");
  assert.equal(resolveAddress("192.168.1.1"), "http://192.168.1.1/");
  assert.equal(resolveAddress("https://a.b/c"), "https://a.b/c");
  for (const text of ["node.js vs bun", "file:///C:/x", "chrome://settings", "javascript:alert(1)", "what is 3.5"])
    assert.match(resolveAddress(text), /^https:\/\/www\.google\.com\/search\?q=/);
});

test("ICE candidates are rewritten for the tailnet", () => {
  const candidate = (address: string) => ({ candidate: { candidate: `candidate:1 1 udp 2 ${address} 5000 typ host` } });
  assert.deepEqual(fromPhone(candidate("ab-cd.local"), "100.99.1.2"), candidate("100.99.1.2"));
  assert.deepEqual(fromPhone(candidate("ab-cd.local"), null), candidate("ab-cd.local"));
  assert.deepEqual(fromPc(candidate("ab-cd.local"), "100.99.1.2"), candidate("100.99.1.2"));
  assert.equal(fromPc(candidate("192.168.1.5"), "100.99.1.2"), null);
  assert.ok(fromPc(candidate("192.168.1.5"), null));
});

test("tailnet addresses and Serve ownership", () => {
  assert.ok(isTailnetAddress("100.64.0.1") && isTailnetAddress("fd7a:115c:a1e0::1"));
  assert.ok(!isTailnetAddress("100.128.0.1") && !isTailnetAddress("192.168.1.1") && !isTailnetAddress(""));
  const web = (Handlers: object) => ({ Web: { "pc.ts.net:7443": { Handlers } } });
  assert.equal(serveTarget(null, 7443), null);
  assert.equal(serveTarget(web({ "/": { Proxy: "http://127.0.0.1:1" } }), 7443), "http://127.0.0.1:1");
  assert.equal(serveTarget(web({ "/": { Proxy: "http://127.0.0.1:1" }, "/x": {} }), 7443), "other");
  assert.equal(serveTarget({ TCP: { 7443: { TCPForward: "x" } } }, 7443), "other");
});

test("keyboard changes become deletes and inserts", () => {
  assert.deepEqual(diff("  teh", "  the "), { remove: 2, insert: "he " });
  assert.deepEqual(diff("ab", "a"), { remove: 1, insert: "" });
  assert.deepEqual(diff("a", "a😀"), { remove: 0, insert: "😀" });
});

test("the startup task quotes its paths and escapes them for XML", () => {
  const xml = taskXml({ user: "PC\\A&B", conhost: "conhost.exe", node: "C:\\Program Files\\node.exe", cli: "C:\\k\\cli.ts", cwd: "C:\\k" });
  assert.ok(xml.includes("<UserId>PC\\A&amp;B</UserId>"));
  assert.ok(xml.includes("--headless &quot;C:\\Program Files\\node.exe&quot; &quot;C:\\k\\cli.ts&quot; serve --service"));
});

test("one server per state folder, however the folder is written", { skip: process.platform !== "win32" }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "kagamiru-"));
  assert.equal(await lockHolder(folder, "server"), null);
  assert.equal(await takeLock(folder, "server"), true);
  assert.equal(await takeLock(folder.toUpperCase(), "server"), false);
  assert.equal(await lockHolder(folder, "server"), process.pid);
  assert.equal(await takeLock(folder, "setup"), true);
});
