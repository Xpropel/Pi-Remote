"use strict";
// Off-page notification orchestrator (R2-2 / P2-4b): normalization / dedupe / preference matrix / webhook / config.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EVENT_KINDS, sanitizeNotifyEvents, buildEvent, createWebhookChannel, createNotifier } = require("../relay/notify");
const { loadConfig } = require("../relay/config");
const { observeRoomTurnEvent } = require("../relay/rooms");

const ALL_ON = { turn_done: true, turn_error: true, dialog_waiting: true };
const ROOM = { id: "room-1", label: "Test Session" };

function makeNotifier({ cfg = {}, fetchImpl } = {}) {
  const calls = [];
  const logs = [];
  const notifier = createNotifier(
    { notifyWebhookUrl: "http://127.0.0.1:9/placeholder-topic", notifyEvents: { ...ALL_ON }, ...cfg },
    {
      log: (...a) => logs.push(a.join(" ")),
      fetchImpl: fetchImpl || (async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; }),
    },
  );
  return { notifier, calls, logs };
}

function postedKinds(calls) {
  return calls.map((c) => JSON.parse(c.init.body).kind);
}

function settledTurn(notifier, room, stopReason, errorMessage) {
  notifier.observe(room, { type: "agent_start" });
  notifier.observe(room, { type: "message_end", message: { role: "assistant", stopReason, errorMessage } });
  notifier.observe(room, { type: "agent_settled" });
}

/* ---------------- Preference matrix sanitization ---------------- */

test("sanitizeNotifyEvents: defaults all off, accepts only strict boolean true for the 3 known keys", () => {
  assert.deepEqual(sanitizeNotifyEvents(undefined), { turn_done: false, turn_error: false, dialog_waiting: false });
  assert.deepEqual(sanitizeNotifyEvents(null), { turn_done: false, turn_error: false, dialog_waiting: false });
  assert.deepEqual(sanitizeNotifyEvents("turn_done"), { turn_done: false, turn_error: false, dialog_waiting: false });
  assert.deepEqual(
    sanitizeNotifyEvents({ turn_done: true, turn_error: "yes", dialog_waiting: 1, other: true }),
    { turn_done: true, turn_error: false, dialog_waiting: false },
  );
  assert.deepEqual(EVENT_KINDS, ["turn_done", "turn_error", "dialog_waiting"]);
});

/* ---------------- Event normalization ---------------- */

test("normalization: normal assistant stop + agent_settled -> turn_done (priority 3)", () => {
  const { notifier, calls } = makeNotifier();
  settledTurn(notifier, ROOM, "stop");
  assert.equal(calls.length, 1);
  // C-1 wire shape: POST to site root with topic inside JSON body (ntfy JSON publish semantics)
  assert.equal(calls[0].url, "http://127.0.0.1:9/");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.topic, "placeholder-topic");
  assert.equal(body.kind, "turn_done");
  assert.equal(body.priority, 3);
  assert.equal(body.room, "room-1");
  assert.match(body.message, /Test Session/);
  assert.ok(Array.isArray(body.tags) && body.tags.length > 0);
});

test("normalization: stopReason=error or errorMessage -> turn_error (priority 4)", () => {
  const a = makeNotifier();
  settledTurn(a.notifier, ROOM, "error");
  assert.deepEqual(postedKinds(a.calls), ["turn_error"]);
  assert.equal(JSON.parse(a.calls[0].init.body).priority, 4);

  const b = makeNotifier();
  settledTurn(b.notifier, ROOM, "stop", "Model failed");
  assert.deepEqual(postedKinds(b.calls), ["turn_error"]);
});

test("normalization: intermediate toolUse is not terminal; settles as turn_done without terminal error", () => {
  const { notifier, calls } = makeNotifier();
  notifier.observe(ROOM, { type: "agent_start" });
  notifier.observe(ROOM, { type: "message_end", message: { role: "assistant", stopReason: "toolUse" } });
  notifier.observe(ROOM, { type: "message_end", message: { role: "toolResult", stopReason: "error" } });
  notifier.observe(ROOM, { type: "agent_settled" });
  assert.deepEqual(postedKinds(calls), ["turn_done"]);
});

test("normalization: aborted stays silent (neither done nor error) (C-2)", () => {
  const { notifier, calls } = makeNotifier();
  settledTurn(notifier, ROOM, "aborted");
  assert.equal(calls.length, 0, "aborted turn sends nothing");
  // Silence applies only to the aborted turn; subsequent turns still notify
  settledTurn(notifier, ROOM, "stop");
  assert.deepEqual(postedKinds(calls), ["turn_done"]);
});

test("observe never throws: getter errors on event objects are swallowed (C-4)", () => {
  const { notifier, calls } = makeNotifier();
  const evil = {};
  Object.defineProperty(evil, "type", { get() { throw new Error("boom"); } });
  assert.doesNotThrow(() => notifier.observe(ROOM, evil));
  assert.equal(calls.length, 0);
});

/* ---------------- Deduplication ---------------- */

test("dedupe: same settled turn notifies once; new agent_start re-arms", () => {
  const { notifier, calls } = makeNotifier();
  settledTurn(notifier, ROOM, "stop");
  notifier.observe(ROOM, { type: "agent_settled" }); // duplicate settled with no new activity
  assert.equal(calls.length, 1);
  settledTurn(notifier, ROOM, "stop"); // new turn re-armed by agent_start
  assert.equal(calls.length, 2);
});

test("dedupe: same dialogId notifies once; dialog_close releases it", () => {
  const { notifier, calls } = makeNotifier();
  const open = { type: "dialog_open", dialogId: "d1", kind: "confirm" };
  notifier.observe(ROOM, open);
  notifier.observe(ROOM, open); // reconnect / replay duplicate
  assert.equal(calls.length, 1);
  notifier.observe(ROOM, { type: "dialog_close", dialogId: "d1" });
  notifier.observe(ROOM, open);
  assert.equal(calls.length, 2);
  assert.deepEqual(postedKinds(calls), ["dialog_waiting", "dialog_waiting"]);
  assert.equal(JSON.parse(calls[0].init.body).priority, 5);
});

test("dialog_waiting copy: observe-only vs answerable (R2-1)", () => {
  const a = makeNotifier();
  a.notifier.observe(ROOM, { type: "dialog_open", dialogId: "d1", kind: "select" });
  assert.match(JSON.parse(a.calls[0].init.body).message, /waiting for your attention/);

  const b = makeNotifier();
  b.notifier.observe(ROOM, { type: "dialog_open", dialogId: "d2", kind: "select", answerable: true });
  assert.match(JSON.parse(b.calls[0].init.body).message, /Open Pi-Remote to respond/);
});

/* ---------------- Preference matrix ---------------- */

test("preference matrix: disabling one event suppresses only that kind", () => {
  for (const off of EVENT_KINDS) {
    const events = { ...ALL_ON, [off]: false };
    const { notifier, calls } = makeNotifier({ cfg: { notifyEvents: events } });
    settledTurn(notifier, ROOM, "stop");   // -> turn_done
    settledTurn(notifier, ROOM, "error");  // -> turn_error
    notifier.observe(ROOM, { type: "dialog_open", dialogId: "dx", kind: "input" }); // -> dialog_waiting
    const kinds = postedKinds(calls);
    assert.ok(!kinds.includes(off), `${off} should be suppressed when disabled, got ${kinds}`);
    assert.equal(kinds.length, 2, `other two kinds should still send when ${off} is disabled, got ${kinds}`);
  }
});

/* ---------------- Disabled channel and failure isolation ---------------- */

test("missing webhook URL: notifier disabled, zero sends, zero error logs", () => {
  let fetchCalls = 0;
  const { notifier, logs } = makeNotifier({
    cfg: { notifyWebhookUrl: "" },
    fetchImpl: async () => { fetchCalls += 1; return { ok: true, status: 200 }; },
  });
  assert.equal(notifier.enabled, false);
  settledTurn(notifier, ROOM, "error");
  notifier.observe(ROOM, { type: "dialog_open", dialogId: "d1", kind: "confirm" });
  assert.equal(fetchCalls, 0);
  assert.equal(logs.length, 0);
});

test("unreachable webhook target: returns false, logs once without leaking URL, never throws", async () => {
  // Bind and immediately close a port to get a reliably unreachable endpoint
  const srv = http.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  const secretUrl = `http://127.0.0.1:${port}/very-secret-topic`;
  const logs = [];
  const channel = createWebhookChannel({ url: secretUrl, log: (...a) => logs.push(a.join(" ")) });
  assert.equal(channel.configured, true);
  const ok = await channel.send(buildEvent("turn_done", ROOM));
  assert.equal(ok, false);
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes("very-secret-topic"), "log must never leak webhook URL credentials");
});

test("webhook HTTP 500: returns false and logs once", async () => {
  const logs = [];
  const channel = createWebhookChannel({
    url: "http://127.0.0.1:9/placeholder-topic",
    fetchImpl: async () => ({ ok: false, status: 500 }),
    log: (...a) => logs.push(a.join(" ")),
  });
  assert.equal(await channel.send(buildEvent("turn_error", ROOM)), false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /HTTP 500/);
});

test("webhook URL missing topic segment: treated as unconfigured, logs once without URL, zero sends", async () => {
  const logs = [];
  let fetchCalls = 0;
  const channel = createWebhookChannel({
    url: "http://127.0.0.1:9/", // site root only, no topic path
    fetchImpl: async () => { fetchCalls += 1; return { ok: true, status: 200 }; },
    log: (...a) => logs.push(a.join(" ")),
  });
  assert.equal(channel.configured, false);
  assert.equal(await channel.send(buildEvent("turn_done", ROOM)), false);
  assert.equal(fetchCalls, 0);
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes("127.0.0.1"), "warning log must not include URL");
});

/* ---------------- Webhook delivery (ntfy-semantics mock server) ----------------
 * Parses requests using official ntfy publish semantics:
 *  - POST / with JSON body: topic / title / message / priority / tags read from JSON; missing topic -> rejected.
 *  - POST /<topic>: plain-text publish where body is the message and title/priority come only from headers. */
function ntfyLikeServer(received) {
  return http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const pathTopic = (req.url || "").split("/").filter(Boolean)[0] || "";
      let delivered = null;
      if (!pathTopic && (req.headers["content-type"] || "").includes("application/json")) {
        let body = null;
        try { body = JSON.parse(raw); } catch {}
        if (body && typeof body.topic === "string" && body.topic) {
          delivered = { topic: body.topic, title: body.title ?? null, message: body.message ?? null, priority: body.priority ?? null, tags: body.tags ?? null, kind: body.kind ?? null };
        }
      } else if (pathTopic) {
        delivered = {
          topic: decodeURIComponent(pathTopic),
          title: req.headers.title ?? null,
          message: raw,
          priority: req.headers.priority != null ? Number(req.headers.priority) : null,
          tags: req.headers.tags ? req.headers.tags.split(",") : null,
          kind: null,
        };
      }
      received.push({ method: req.method, url: req.url, delivered });
      res.writeHead(200).end("ok");
    });
  });
}

test("webhook delivery: fake ntfy server receives title/priority/topic using official semantics (C-1)", async () => {
  const received = [];
  const srv = ntfyLikeServer(received);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}/some-topic`;
    // Uses real fetch (no fetchImpl override)
    const real = createNotifier(
      { notifyWebhookUrl: url, notifyEvents: { ...ALL_ON } },
      { log: () => {} },
    );
    real.observe(ROOM, { type: "dialog_open", dialogId: "d9", kind: "editor" });
    settledTurn(real, ROOM, "stop");
    // fire-and-forget: wait for both deliveries
    for (let i = 0; i < 50 && received.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(received.length, 2);
    for (const r of received) {
      assert.equal(r.method, "POST");
      assert.ok(r.delivered, "fake ntfy must parse the JSON publish payload cleanly");
      assert.equal(r.delivered.topic, "some-topic");
      assert.equal(typeof r.delivered.title, "string");
      assert.match(r.delivered.title, /Pi-Remote/);
      assert.equal(typeof r.delivered.message, "string");
      assert.ok(Array.isArray(r.delivered.tags));
    }
    const byKind = Object.fromEntries(received.map((r) => [r.delivered.kind, r.delivered]));
    assert.equal(byKind.dialog_waiting.priority, 5);
    assert.equal(byKind.turn_done.priority, 3);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

/* ---------------- Config loading ---------------- */

test("loadConfig: notify fields support file values, env override (including empty), sanitization, default off", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-notify-cfg-"));
  const cfgPath = path.join(dir, "config.json");
  const savedEnv = process.env.PI_REMOTE_NOTIFY_WEBHOOK_URL;
  const savedErr = console.error;
  console.error = () => {}; // silence unrelated token warnings
  try {
    delete process.env.PI_REMOTE_NOTIFY_WEBHOOK_URL;
    // Defaults: empty URL + all off
    fs.writeFileSync(cfgPath, JSON.stringify({}));
    let cfg = loadConfig(cfgPath);
    assert.equal(cfg.notifyWebhookUrl, "");
    assert.deepEqual(cfg.notifyEvents, { turn_done: false, turn_error: false, dialog_waiting: false });
    // File values + partial flags
    fs.writeFileSync(cfgPath, JSON.stringify({
      notifyWebhookUrl: "  http://127.0.0.1:9/from-file  ",
      notifyEvents: { turn_done: true, bogus_kind: true },
    }));
    cfg = loadConfig(cfgPath);
    assert.equal(cfg.notifyWebhookUrl, "http://127.0.0.1:9/from-file");
    assert.deepEqual(cfg.notifyEvents, { turn_done: true, turn_error: false, dialog_waiting: false });
    // Env overrides file
    process.env.PI_REMOTE_NOTIFY_WEBHOOK_URL = "http://127.0.0.1:9/from-env";
    cfg = loadConfig(cfgPath);
    assert.equal(cfg.notifyWebhookUrl, "http://127.0.0.1:9/from-env");
    // Explicit empty env disables notifications instead of falling back to file value (C-5)
    process.env.PI_REMOTE_NOTIFY_WEBHOOK_URL = "";
    cfg = loadConfig(cfgPath);
    assert.equal(cfg.notifyWebhookUrl, "");
    // Garbage values sanitized safely
    delete process.env.PI_REMOTE_NOTIFY_WEBHOOK_URL;
    fs.writeFileSync(cfgPath, JSON.stringify({ notifyWebhookUrl: 42, notifyEvents: { turn_done: "true" } }));
    cfg = loadConfig(cfgPath);
    assert.equal(cfg.notifyWebhookUrl, "");
    assert.deepEqual(cfg.notifyEvents, { turn_done: false, turn_error: false, dialog_waiting: false });
  } finally {
    console.error = savedErr;
    if (savedEnv === undefined) delete process.env.PI_REMOTE_NOTIFY_WEBHOOK_URL;
    else process.env.PI_REMOTE_NOTIFY_WEBHOOK_URL = savedEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- Parity with rooms turn-summary replica (review round 3 A-3) ---------------- */

test("parity (A-3): notify normalization and rooms summary replica agree on every sequence", () => {
  const start = { type: "agent_start" };
  const end = (stopReason, extra = {}) => ({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "x" }], timestamp: 1, stopReason, ...extra },
  });
  const settled = { type: "agent_settled" };
  const sequences = [
    ["normal terminal -> done", [start, end("stop"), settled], ["turn_done"]],
    ["stopReason=error -> error", [start, end("error"), settled], ["turn_error"]],
    ["stop with errorMessage -> error", [start, end("stop", { errorMessage: "model call failed" }), settled], ["turn_error"]],
    ["aborted -> neither records", [start, end("aborted"), settled], ["none"]],
    ["intermediate toolUse only -> done", [start, end("toolUse"), settled], ["turn_done"]],
    ["empty stopReason -> done", [start, end(""), settled], ["turn_done"]],
    ["user message is not assistant terminal", [start, { type: "message_end", message: { role: "user", stopReason: "error" } }, settled], ["none"]],
    ["empty run", [start, settled], ["none"]],
    ["aborted settlement", [start, end("stop"), { ...settled, aborted: true }], ["none"]],
    ["duplicate settled records once", [start, end("stop"), settled, end("error"), settled], ["turn_done", "none"]],
    ["new activity re-arms next turn", [start, end("error"), settled, start, end("stop"), settled], ["turn_error", "turn_done"]],
    ["new activity after abort records normally", [start, end("aborted"), settled, start, end("stop"), settled], ["none", "turn_done"]],
    // Stop signals (R2-1): trailing turn/error after turn_stopped, stopped:true, or aborted does not flip outcome
    ["trailing error turn after turn_stopped -> none", [start, { type: "turn_stopped" }, { type: "turn_start" }, end("error"), settled], ["none"]],
    ["stopped:true on terminal events -> none", [start, end("toolUse"), { ...end("error"), stopped: true }, { ...settled, stopped: true }], ["none"]],
    ["legacy extension: trailing error after aborted -> none", [start, end("aborted"), { type: "turn_start" }, end("error"), settled], ["none"]],
    ["new turn after stop records normally", [start, { type: "turn_stopped" }, settled, start, end("stop"), settled], ["none", "turn_done"]],
    ["before_agent_start also starts a new turn", [start, { type: "turn_stopped" }, settled, { type: "before_agent_start" }, start, end("error"), settled], ["none", "turn_error"]],
  ];
  for (const [name, events, expected] of sequences) {
    const { notifier, calls } = makeNotifier();
    const room = { lastTurnEnd: null, turnOutcome: null, turnSettled: false };
    const conclusions = [];
    let seen = 0;
    for (const ev of events) {
      notifier.observe(ROOM, ev);
      const changed = observeRoomTurnEvent(room, ev, 4242);
      if (ev.type !== "agent_settled") continue;
      // notify conclusion: newly emitted turn_done/turn_error (or none)
      const posted = postedKinds(calls).slice(seen).filter((k) => k === "turn_done" || k === "turn_error");
      seen = calls.length;
      const notifyConclusion = posted.length ? posted[0] : "none";
      // rooms conclusion: newly recorded lastTurnEnd kind (or none)
      const roomsConclusion = changed && room.lastTurnEnd
        ? (room.lastTurnEnd.kind === "error" ? "turn_error" : "turn_done")
        : "none";
      assert.equal(roomsConclusion, notifyConclusion, `${name}: settle #${conclusions.length + 1} disagreed`);
      conclusions.push(notifyConclusion);
    }
    assert.deepEqual(conclusions, expected, name);
  }
});
