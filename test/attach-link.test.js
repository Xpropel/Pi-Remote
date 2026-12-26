"use strict";
/**
 * Frame flow for `attach --link` (driven by a fake WebSocketImpl, no real relay):
 * pair_request -> pair_request_result display (prints link, pairing code, check digits, ASCII QR)
 * -> pair_result reuses pairMain persistence to write .env; also covers expiry, old relay,
 * disconnect, Ctrl-C, and local link window page.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const attach = require("../deploy/attach.cjs");

const RELAY = "ws://127.0.0.1:17001";
const DEVICE_ID = "11111111-2222-3333-4444-555555555555";

class FakeWS extends EventEmitter {
  static instances = [];
  static reset() {
    FakeWS.instances = [];
  }
  constructor(url) {
    super();
    this.url = url;
    this.sent = [];
    this.closed = false;
    FakeWS.instances.push(this);
    queueMicrotask(() => this.emit("open"));
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.emit("close"));
  }
  push(obj) {
    this.emit("message", JSON.stringify(obj));
  }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-link-"));
}

async function until(fn, what, ms = 3000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error("Timed out waiting for: " + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function baseOpts(extra = {}) {
  return {
    env: {},
    platform: "darwin",
    WebSocketImpl: FakeWS,
    writeOut: () => {},
    writeErr: () => {},
    timeoutMs: 3000,
    bindSignals: false,
    linkWindow: false,
    doneLingerMs: 0,
    regenGraceMs: 0,
    terminalWidth: 120,
    ...extra,
  };
}

function startLink(t, extra = {}) {
  FakeWS.reset();
  const dir = tmpDir();
  t.after(() => {
    // Clean up pending attempts on mid-test assertion failure so the process does not wait for code expiry
    for (const ws of FakeWS.instances) {
      try {
        ws.emit("close");
      } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const envPath = path.join(dir, ".env");
  const logs = [];
  const errs = [];
  const opts = baseOpts({
    writeOut: (line) => logs.push(String(line)),
    writeErr: (line) => errs.push(String(line)),
    ...extra,
  });
  const promise = attach.linkMain({ relay: opts.relay || RELAY }, envPath, opts);
  return { dir, envPath, logs, errs, promise };
}

async function firstWs() {
  return until(() => FakeWS.instances[0], "first WS connection");
}

async function sentRequest(ws) {
  return until(() => ws.sent.find((f) => f.type === "pair_request"), "initial pair_request frame");
}

test("--link happy path: pair_request -> display -> pair_result writes .env", async (t) => {
  const { envPath, logs, errs, promise } = startLink(t);
  const ws = await firstWs();
  const req = await sentRequest(ws);
  assert.equal(req.proto, 5);
  assert.equal(req.device.platform, "macos");
  assert.equal(typeof req.device.name, "string");
  assert.ok(req.device.name.length > 0);

  ws.push({ type: "pair_request_result", proto: 5, ok: true, serverTime: Date.now(), code: req.code, expiresAt: Date.now() + 120000, checkDigits: "42" });
  const shown = await until(() => logs.join("\n").includes("Device pairing code: " + attach.formatPairCode(req.code)) && logs, "terminal pairing code output");
  const text = shown.join("\n");
  assert.ok(text.includes("http://127.0.0.1:7002/#pair=" + req.code), "should print full URL (viewer origin + #pair=code)");
  assert.ok(text.includes("Verification digits: 42"), "should print relay check digits");
  assert.ok(text.includes("do not share screenshots"), "should print anti-forwarding warning");
  assert.doesNotMatch(text, /█|Scan the QR/, "a loopback target is usable only on this computer");

  ws.push({ type: "pair_result", proto: 5, ok: true, accountId: "admin", deviceId: DEVICE_ID, keyRegistered: true });
  const rc = await promise;
  assert.equal(rc, 0, errs.join("\n"));
  const cfg = attach.loadConfig(envPath, {});
  assert.equal(cfg.deviceId, DEVICE_ID);
  assert.equal(cfg.deviceToken, "");
  assert.equal(attach.deviceKeyState(envPath, { env: {}, deviceId: cfg.deviceId }).state, "ok");
  assert.equal(cfg.relay, RELAY, "--relay URL should be persisted alongside device credentials");
  assert.equal(logs.join("\n").includes(attach.deviceKeyState(envPath, { env: {}, deviceId: cfg.deviceId }).keys.sign.priv), false);
  assert.match(logs.join("\n"), /Linked:/);
  if (process.platform !== "win32") assert.equal((fs.statSync(envPath).mode & 0o777).toString(8), "600");
});

test("--link expired: local timeout exits 1 without writing .env", async (t) => {
  const { envPath, logs, errs, promise } = startLink(t);
  const ws = await firstWs();
  const req = await sentRequest(ws);
  ws.push({ type: "pair_request_result", proto: 5, ok: true, serverTime: Date.now(), code: req.code, expiresAt: Date.now() + 60, checkDigits: "42" });
  const rc = await promise;
  assert.equal(rc, 1);
  assert.match(errs.join("\n"), /expired/i);
  assert.match(logs.join("\n"), /--link/, "expiry hint should suggest re-running --link");
  assert.equal(fs.existsSync(envPath), false, "must not write token file when expired");
});

test("--link expired frame: relay pair_expired exits immediately", async (t) => {
  const { envPath, errs, promise } = startLink(t);
  const ws = await firstWs();
  const req = await sentRequest(ws);
  ws.push({ type: "pair_request_result", proto: 5, ok: true, serverTime: Date.now(), code: req.code, expiresAt: Date.now() + 120000, checkDigits: "01" });
  await new Promise((r) => setTimeout(r, 20));
  ws.push({ type: "pair_expired" });
  const rc = await promise;
  assert.equal(rc, 1);
  assert.match(errs.join("\n"), /expired/i);
  assert.equal(fs.existsSync(envPath), false);
});

test("--link old relay: refuses an unsupported relay without changing configuration", async (t) => {
  const { envPath, errs, promise } = startLink(t);
  const ws = await firstWs();
  await sentRequest(ws);
  ws.push({ type: "error", code: "unknown_type", error: "unknown frame type" });
  const rc = await promise;
  assert.equal(rc, 1);
  const text = errs.join("\n");
  assert.match(text, /unsupported/, "error line should include unsupported code");
  assert.match(text, /protocol v5/i);
  assert.doesNotMatch(text, /--pair/);
  assert.equal(fs.existsSync(envPath), false);
});

test("--link disconnect while waiting: relay close exits with offline", async (t) => {
  const { envPath, errs, promise } = startLink(t);
  const ws = await firstWs();
  const req = await sentRequest(ws);
  ws.push({ type: "pair_request_result", proto: 5, ok: true, serverTime: Date.now(), code: req.code, expiresAt: Date.now() + 120000, checkDigits: "01" });
  ws.emit("close");
  const rc = await promise;
  assert.equal(rc, 1);
  assert.match(errs.join("\n"), /offline/);
  assert.equal(fs.existsSync(envPath), false);
});

test("--link narrow terminal fallback: omits ASCII QR and prints URL and code only", async (t) => {
  // This URL's ASCII QR is 37 columns wide; terminal width 30 must degrade gracefully
  const { logs, promise } = startLink(t, { terminalWidth: 30, relay: "wss://example.invalid:17001" });
  const ws = await firstWs();
  const req = await sentRequest(ws);
  ws.push({ type: "pair_request_result", proto: 5, ok: true, serverTime: Date.now(), code: req.code, expiresAt: Date.now() + 120000, checkDigits: "07" });
  await until(() => logs.join("\n").includes("Device pairing code: " + attach.formatPairCode(req.code)), "pairing code output");
  const text = logs.join("\n");
  assert.ok(!logs.some((line) => line.includes("█")), "narrow terminal must not draw ASCII QR");
  assert.ok(text.includes("QR code omitted"), "should explain why QR was omitted");
  assert.ok(text.includes("https://example.invalid:7002/#pair=" + req.code));
  ws.push({ type: "pair_result", proto: 5, ok: true, accountId: "admin", deviceId: DEVICE_ID, keyRegistered: true });
  assert.equal(await promise, 0);
});

test("--link Ctrl-C: clean exit (closes socket, exit code 130, nothing persisted)", async (t) => {
  const signals = new EventEmitter();
  const { envPath, promise } = startLink(t, { bindSignals: true, signalSource: signals });
  const ws = await firstWs();
  const req = await sentRequest(ws);
  ws.push({ type: "pair_request_result", proto: 5, ok: true, serverTime: Date.now(), code: req.code, expiresAt: Date.now() + 120000, checkDigits: "01" });
  signals.emit("SIGINT");
  const rc = await promise;
  assert.equal(rc, 130);
  assert.equal(ws.closed, true, "closing waiting socket invalidates the code");
  assert.equal(fs.existsSync(envPath), false);
  assert.equal(signals.listenerCount("SIGINT"), 0, "signal listener removed on exit");
});

test("--link window page: local page drives 4 states from /state, reaches phase=done on success", async (t) => {
  const { logs, promise } = startLink(t, { relay: "wss://example.invalid:17001", linkWindow: true, openBrowser: false, doneLingerMs: 30 });
  const winLine = await until(() => logs.find((l) => l.startsWith("Link window: ")), "link window URL printed");
  const base = winLine.slice("Link window: ".length).split(" (")[0];
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/$/, "window binds only to 127.0.0.1 random port");

  const pageRes = await fetch(base);
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.ok(html.includes("Link this device"));
  assert.ok(html.includes('data-pane="4"'), "all four state panes present in HTML");
  assert.ok(!html.includes("traffic"), "page must not contain traffic-light window chrome");

  const ws = await firstWs();
  const req = await sentRequest(ws);
  ws.push({ type: "pair_request_result", proto: 5, ok: true, serverTime: Date.now(), code: req.code, expiresAt: Date.now() + 120000, checkDigits: "42" });
  const st = await until(async () => {
    const r = await fetch(base + "state");
    const j = await r.json();
    return j.phase === "waiting" ? j : null;
  }, "/state enters waiting");
  assert.equal(st.codeFormatted, attach.formatPairCode(req.code));
  assert.equal(st.checkDigits, "42");
  assert.ok(st.qrSvg.startsWith("<svg"), "/state includes real SVG QR");
  assert.ok(st.url.endsWith("#pair=" + req.code));

  assert.ok(logs.some(line => line.includes("█")), "draw a QR for reachable viewer addresses");
  assert.equal((await fetch(base + "regen", { method: "POST" })).status, 403);
  const regenRes = await fetch(base + "regen", { method: "POST", headers: { "X-Pi-Link": st.windowRequest } });
  assert.equal(regenRes.status, 409, "a waiting request cannot be replaced by regeneration");

  ws.push({ type: "pair_result", proto: 5, ok: true, accountId: "admin", deviceId: DEVICE_ID, keyRegistered: true });
  assert.equal(await promise, 0);
});

test("--link window page regen after expiry: requests a fresh code in the same process", async (t) => {
  const { logs, promise } = startLink(t, { linkWindow: true, openBrowser: false, doneLingerMs: 0, regenGraceMs: 5000 });
  const winLine = await until(() => logs.find((l) => l.startsWith("Link window: ")), "link window URL printed");
  const base = winLine.slice("Link window: ".length).split(" (")[0];
  const ws1 = await firstWs();
  const req = await sentRequest(ws1);
  ws1.push({ type: "pair_request_result", proto: 5, ok: true, serverTime: Date.now(), code: req.code, expiresAt: Date.now() + 60, checkDigits: "42" });
  const expired = await until(async () => {
    const r = await fetch(base + "state");
    const j = await r.json();
    return j.phase === "expired" ? j : null;
  }, "/state enters expired", 5000);
  assert.ok(expired);
  assert.equal(expired.url, "");
  assert.equal(expired.codeFormatted, "");
  assert.equal(expired.qrSvg, "");
  assert.equal((await fetch(base + "regen", { method: "POST", headers: { "X-Pi-Link": expired.windowRequest } })).status, 204);
  const ws2 = await until(() => FakeWS.instances[1], "second connection after regen");
  const req2 = await sentRequest(ws2);
  assert.equal(req2.type, "pair_request");
  ws2.push({ type: "pair_request_result", proto: 5, ok: true, serverTime: Date.now(), code: req2.code, expiresAt: Date.now() + 120000, checkDigits: "07" });
  const stale = await fetch(base + "cancel", { method: "POST", headers: { "X-Pi-Link": expired.windowRequest } });
  assert.equal(stale.status, 403);
  ws2.push({ type: "pair_result", proto: 5, ok: true, accountId: "admin", deviceId: DEVICE_ID, keyRegistered: true });
  assert.equal(await promise, 0);
});

test("--link keeps same-computer approval usable without showing an unreachable phone QR", async t => {
  const { logs, promise } = startLink(t, { keeperFactory: () => ({
    async ensureRelay() {}, origin: () => "http://127.0.0.1:7089/", lanInfo: () => ({ hint: "Local only" }),
    setOnOriginChange() {}, async stop() {},
  }) });
  const ws = await firstWs();
  const req = await sentRequest(ws);
  ws.push({ type: "pair_request_result", proto: 5, ok: true, serverTime: Date.now(), code: req.code, expiresAt: Date.now() + 120000, checkDigits: "42" });
  await until(() => logs.some(line => line.includes(attach.formatPairCode(req.code))), "same-computer link");
  const text = logs.join("\n");
  assert.match(text, /same computer/);
  assert.ok(text.includes("http://127.0.0.1:7089/#pair=" + req.code));
  assert.doesNotMatch(text, /█|Scan the QR/);
  ws.push({ type: "pair_result", proto: 5, ok: true, accountId: "admin", deviceId: DEVICE_ID, keyRegistered: true });
  assert.equal(await promise, 0);
});


test("linking rejects a different signed code and an unversioned response", async t => {
  for (const mismatch of ["code", "proto"]) {
    const { envPath, promise } = startLink(t);
    const ws = await firstWs();
    const req = await sentRequest(ws);
    const code = (req.code[0] === "A" ? "B" : "A") + req.code.slice(1);
    ws.push({ type: "pair_request_result", ok: true, proto: mismatch === "proto" ? 4 : 5,
      code: mismatch === "code" ? code : req.code, serverTime: Date.now(), expiresAt: Date.now() + 60000, checkDigits: "03" });
    assert.equal(await promise, 1);
    assert.equal(fs.existsSync(envPath), false);
  }
});

test("--link manual loopback keeps the digits visible until cancellation and writes no login", async t => {
  const { logs, envPath, promise } = startLink(t, {
    relay: "ws://[::1]:17001", linkWindow: true, openBrowser: false, keeperFactory: null,
  });
  const base = (await until(() => logs.find(line => line.startsWith("Link window: ")), "window URL")).split(" ")[2];
  const ws = await firstWs();
  const { code } = await sentRequest(ws);
  // A clock on another computer can be hours behind the viewer.
  const then = Date.now() - 7200000;
  ws.push({ type: "pair_request_result", proto: 5, ok: true, code, serverTime: then, expiresAt: then + 60000, checkDigits: "01" });
  const before = await (await fetch(base + "state")).json();
  assert.equal(before.localOnly, true);
  assert.equal(before.qrSvg, "");
  assert.equal(before.phase, "waiting");
  assert.ok(before.expiresAt > Date.now() && before.expiresAt <= Date.now() + 60000);
  assert.equal(new URL(before.url).hostname, "[::1]");
  assert.doesNotMatch(logs.join("\n"), /█|Scan the QR/);
  ws.push({ type: "pair_claimed" });
  const response = await fetch(base + "state");
  const claimed = await response.json();
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(claimed.phase, "processing");
  assert.equal(claimed.checkDigits, "01");
  assert.equal(claimed.windowRequest, before.windowRequest);
  assert.equal((await fetch(base + "cancel", { method: "POST" })).status, 403);
  assert.equal((await fetch(base + "cancel", { method: "POST", headers: { "X-Pi-Link": claimed.windowRequest } })).status, 204);
  assert.equal(await promise, 130);
  assert.equal(ws.closed, true);
  assert.equal(fs.existsSync(envPath), false);
});

test("--link accepts a single timed, two-digit review and ignores late details", async t => {
  for (const invalid of [{ checkDigits: "0" }, { checkDigits: 72 }, { serverTime: undefined },
    { serverTime: 100, expiresAt: 100 }, { expiresAt: Infinity }]) {
    const { envPath, logs, promise } = startLink(t);
    const ws = await firstWs();
    const { code } = await sentRequest(ws);
    ws.push({ type: "pair_request_result", proto: 5, ok: true, code, serverTime: Date.now(), expiresAt: Date.now() + 60000,
      checkDigits: "43", ...invalid });
    assert.equal(await promise, 1);
    assert.equal(fs.existsSync(envPath), false);
    assert.ok(!logs.some(line => line.includes(code)));
  }
  const { logs, promise } = startLink(t);
  const ws = await firstWs();
  const { code } = await sentRequest(ws);
  const valid = { type: "pair_request_result", proto: 5, ok: true, code, serverTime: Date.now(), expiresAt: Date.now() + 60000 };
  ws.push({ ...valid, checkDigits: "02" });
  ws.push({ ...valid, checkDigits: "12" });
  assert.equal(logs.filter(line => line.startsWith("Verification digits")).length, 1);
  assert.ok(logs.some(line => line.startsWith("Verification digits: 02")));
  ws.push({ type: "pair_expired" });
  assert.equal(await promise, 1);
});
