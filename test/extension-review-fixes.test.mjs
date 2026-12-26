// P12 review extension fixes regression tests (extension/pi-remote-sync.ts):
//   M-1 canceling a pending message during interrupt wait must prevent later injection
//   M-2 follow_up delivery confirmation: do not time out while busy past 10m; fail only when idle and unconsumed
//   L-1 usage scan streams files line-by-line instead of calling readFileSync on whole .jsonl files
//   L-2 small session files (256KB-320KB) covered by head+tail reads must not be flagged truncated
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";
import usage from "../deploy/lib/attach-usage.cjs";

process.env.PI_REMOTE_LOG = path.join(os.tmpdir(), "pi-remote-extension-review-fixes-test.log");
process.env.PI_REMOTE_TOKEN = "";

const jiti = createJiti(import.meta.url, { interopDefault: false });
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname);

/** Minimal Bridge: connected to room r1, pi.sendUserMessage records calls without running a model. */
function makeBridge({ idle = false, abort } = {}) {
  const sent = [];
  const delivered = [];
  const bridge = new ext.Bridge();
  bridge.connected = true;
  bridge.authed = true; // business sends are gated on auth_result ok; simulate an authenticated connection
  bridge.roomId = "r1";
  bridge.ws = { bufferedAmount: 0, send: (s) => sent.push(JSON.parse(s)), close() {} };
  bridge.pi = {
    sendUserMessage: (content, opts) => {
      delivered.push({ content, opts });
      if (typeof content === "string") {
        bridge.noteQueuedInput({ type: "input", text: content, source: "extension" });
        bridge.trackDelivery({ type: "before_agent_start", prompt: content });
      }
      return Promise.resolve();
    },
  };
  let isIdle = idle;
  bridge.ctx = {
    isIdle: () => isIdle,
    model: { id: "m" },
    hasPendingMessages: () => false,
    abort: abort || (() => { isIdle = true; return Promise.resolve(); }),
  };
  return { bridge, sent, delivered, setIdle: (value) => { isIdle = value; } };
}

const events = (sent, type) => sent.filter((f) => f.type === "event" && f.event.type === type).map((f) => f.event);
const failed = (sent) => events(sent, "remote_message_failed");

/* ---------- M-1: cancel pending message while waiting for interrupt ---------- */

test("M-1: canceling during interrupt wait prevents injection even via stale reference", async () => {
  let releaseAbort;
  const { bridge, delivered, setIdle } = makeBridge({
    idle: false,
    abort: () => new Promise((resolve) => { releaseAbort = resolve; }),
  });
  try {
    const item = bridge.enqueueRemoteMessage("steer", "cancel me", [], "c-cancel");
    const sending = bridge.cmdQueueSend({ id: item.id });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bridge.remoteQueueInterrupting, true, "entered interrupt wait window");
    assert.equal(bridge.remoteQueue.length, 1);

    const cancelled = bridge.cmdQueueCancel({ id: item.id });
    assert.equal(cancelled.ok, true);
    assert.equal(bridge.remoteQueue.length, 0, "removed from queue on cancel");
    assert.equal(item.canceled, true, "terminal flag lets waiter detect cancellation");

    // Simulate interrupt completion: pi is idle; old code would still inject the canceled message
    setIdle(true);
    releaseAbort();
    const result = await sending;
    assert.equal(delivered.length, 0, "canceled message must not be delivered");
    assert.equal(result.ok, true);
    assert.equal(result.canceled, true, "resolves as canceled rather than misleading send failure");
    assert.equal(bridge.remoteQueueInterrupting, false, "interrupt flag reset");

    // Defense in depth: even calling inject with a stale reference must be blocked
    bridge.injectRemoteQueueItem(item, true);
    assert.equal(delivered.length, 0);
  } finally {
    if (releaseAbort) releaseAbort();
    bridge.clearTimers();
  }
});

test("M-1: without cancellation, interrupt wait still injects normally", async () => {
  const { bridge, delivered } = makeBridge({ idle: false });
  try {
    const item = bridge.enqueueRemoteMessage("steer", "send now", [], "c-ok");
    const result = await bridge.cmdQueueSend({ id: item.id });
    assert.equal(result.ok, true);
    assert.equal(result.item.status, "injected");
    assert.deepEqual(delivered.map((d) => d.opts), [{ deliverAs: "steer" }]);
  } finally {
    bridge.clearTimers();
  }
});

/* ---------- M-2: follow_up delivery confirmation no longer times out during long busy turns ---------- */

test("M-2: keeps waiting past 10m while pi is busy and confirms delivery once consumed", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { bridge, sent } = makeBridge({ idle: false });
  try {
    bridge.deliverText("message in long turn", "followUp", [], "c-long");
    // 10m + 15s: old code timed out at 10m even while still busy
    t.mock.timers.tick(10 * 60 * 1000 + 15000);
    assert.equal(bridge.pendingDeliveries.length, 1, "still busy: must keep waiting");
    assert.equal(failed(sent).length, 0, "must not report delivery failure while busy");

    // Long turn finishes and pi consumes the message: mark delivered
    bridge.trackDelivery({ type: "message_start", message: { role: "user", content: "message in long turn" } });
    assert.equal(bridge.pendingDeliveries.length, 0);
    assert.deepEqual(events(sent, "remote_message_delivered").map((e) => e.cid), ["c-long"]);
    assert.equal(failed(sent).length, 0);
  } finally {
    for (const p of bridge.pendingDeliveries.splice(0)) clearTimeout(p.timer);
  }
});

test("M-2: times out only when pi is idle and total wait exceeded without consumption", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { bridge, sent, setIdle } = makeBridge({ idle: false });
  try {
    bridge.watchDelivery("waited long unconsumed", "c-idle");
    t.mock.timers.tick(10 * 60 * 1000);
    assert.equal(bridge.pendingDeliveries.length, 1, "do not fail past 10m while busy");

    setIdle(true);
    t.mock.timers.tick(15000);
    assert.equal(bridge.pendingDeliveries.length, 0, "the idle confirmation window has ended");
    const unknown = events(sent, "remote_message_unknown").filter(e => e.cid === "c-idle");
    assert.equal(unknown.length, 1);
    assert.deepEqual(Object.keys(unknown[0]).sort(), ["at", "cid", "type"]);
    assert.equal(failed(sent).length, 0, "no confirmation is not a request rejection");
  } finally {
    for (const p of bridge.pendingDeliveries.splice(0)) clearTimeout(p.timer);
  }
});

/* ---------- L-1: usage scan streams files ---------- */

const SESSION_DAY = Date.UTC(2026, 9, 20, 12, 0, 0);
const msg = (role, ts, opts = {}) => ({
  type: "message",
  id: opts.id ?? `m-${Math.random().toString(36).slice(2)}`,
  timestamp: new Date(ts).toISOString(),
  message: {
    role,
    timestamp: ts,
    ...(role === "assistant" ? { provider: opts.provider ?? "stepfun", model: opts.model ?? "step-5-preview" } : null),
    ...(opts.usage ? { usage: opts.usage } : null),
  },
});
const usageOf = (totalTokens) => ({ input: totalTokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens });
const sessionRow = () => ({ type: "session", version: 3, id: "s-test", timestamp: new Date(SESSION_DAY).toISOString(), cwd: "/tmp/project" });

test("L-1: usage scan streams .jsonl files instead of calling readFileSync on the whole file", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-stream-"));
  const write = (name, rows, trailingNewline = true) => {
    const dir = path.join(root, "--proj--");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.jsonl`), rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + (trailingNewline ? "\n" : ""), "utf8");
  };
  try {
    write("a", [sessionRow(), msg("user", SESSION_DAY), msg("assistant", SESSION_DAY + 1000, { usage: usageOf(100) })]);
    // No trailing newline: streaming parser must still consume the last line
    write("b", [sessionRow(), msg("assistant", SESSION_DAY + 2000, { usage: usageOf(50) })], false);
    write("c", [sessionRow(), "{not json", msg("user", SESSION_DAY + 3000)]);

    const original = fs.readFileSync;
    let jsonlReads = 0;
    fs.readFileSync = function (file, ...args) {
      if (typeof file === "string" && file.endsWith(".jsonl")) {
        jsonlReads += 1;
        throw new Error("usage scan must not readFileSync whole file: " + file);
      }
      return original.call(fs, file, ...args);
    };
    try {
      const { snapshot, diagnostics } = await usage.usageScanSnapshot({ deviceId: "logs",
        sessionRoot: root,
        cachePath: path.join(root, "cache.json"),
        useCache: false,
        now: SESSION_DAY + 3 * 86_400_000,
      });
      assert.equal(jsonlReads, 0, "session files must be streamed only");
      assert.equal(diagnostics.parsedFiles, 3);
      assert.equal(diagnostics.errors, 1, "bad line still increments errors");
      assert.equal(snapshot.summary.totals.tokens, 150);
      assert.equal(snapshot.summary.totals.messagesUser, 2);
      assert.equal(snapshot.summary.totals.messagesAssistant, 2);
      assert.equal(snapshot.summary.totals.sessions, 3);
    } finally {
      fs.readFileSync = original;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("L-1 addendum: skipping a file over maxFileBytes sets coverage.truncated=true", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-oversize-"));
  const dir = path.join(root, "--proj--");
  fs.mkdirSync(dir, { recursive: true });
  const lines = (name, rows) => fs.writeFileSync(
    path.join(dir, `${name}.jsonl`),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    "utf8",
  );
  try {
    lines("small", [sessionRow(), msg("user", SESSION_DAY), msg("assistant", SESSION_DAY + 1000, { usage: usageOf(100) })]);
    // Exceeds maxFileBytes (4096B): valid JSONL, scanner should skip and mark truncated
    lines("big", [sessionRow(), msg("assistant", SESSION_DAY + 2000, { usage: usageOf(999) })]);
    fs.appendFileSync(path.join(dir, "big.jsonl"), "x".repeat(4096));

    const { snapshot, diagnostics } = await usage.usageScanSnapshot({ deviceId: "logs",
      sessionRoot: root,
      cachePath: path.join(root, "cache.json"),
      useCache: false,
      maxFileBytes: 4096,
      now: SESSION_DAY + 86_400_000,
    });
    assert.equal(diagnostics.files, 2);
    assert.equal(diagnostics.parsedFiles, 1, "parses only the file within limit");
    assert.equal(diagnostics.skippedFiles, 1, "oversized session file is skipped");
    assert.equal(diagnostics.truncated, true);
    assert.equal(snapshot.coverage.files, 2);
    assert.equal(snapshot.coverage.skippedFiles, 1);
    assert.equal(snapshot.coverage.truncated, true, "skipped session must set truncated=true");
    assert.equal(snapshot.summary.totals.tokens, 100, "skipped file does not contribute totals");
    assert.equal(snapshot.summary.totals.sessions, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("usage walk cap sets truncated only when extra .jsonl files exist, ignoring sibling logs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-walk-"));
  const dir = path.join(root, "--proj--");
  fs.mkdirSync(dir, { recursive: true });
  const writeSession = (name) => fs.writeFileSync(
    path.join(dir, `${name}.jsonl`),
    JSON.stringify({ type: "session", id: name, timestamp: new Date(SESSION_DAY).toISOString() }) + "\n" + JSON.stringify(msg("user", SESSION_DAY)) + "\n",
    "utf8",
  );
  try {
    writeSession("a");
    writeSession("b");
    fs.writeFileSync(path.join(dir, "zzz.log"), "not a session\n", "utf8");

    // Stabilize readdir order to a,b,zzz.log so the old implementation would falsely mark truncated on zzz.log
    const original = fs.readdirSync;
    fs.readdirSync = function (target, options) {
      const out = original.call(fs, target, options);
      if (Array.isArray(out) && out.every((e) => e && typeof e.name === "string")) {
        return out.slice().sort((x, y) => x.name.localeCompare(y.name));
      }
      return out;
    };
    try {
      const first = await usage.usageScanSnapshot({ deviceId: "logs", sessionRoot: root, cachePath: path.join(root, "c.json"), useCache: false, now: SESSION_DAY + 86_400_000, maxFiles: 2 });
      assert.equal(first.snapshot.coverage.files, 2);
      assert.equal(first.snapshot.coverage.truncated, false, "2 sessions + 1 log file: nothing dropped, do not truncate");

      writeSession("c");
      const second = await usage.usageScanSnapshot({ deviceId: "logs", sessionRoot: root, cachePath: path.join(root, "c.json"), useCache: false, now: SESSION_DAY + 86_400_000, maxFiles: 2 });
      assert.equal(second.snapshot.coverage.files, 3);
      assert.equal(second.snapshot.coverage.skippedFiles, 1);
      assert.equal(second.snapshot.coverage.truncated, true, "3rd session does not fit: must set truncated");
    } finally {
      fs.readdirSync = original;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ---------- L-2: false truncated flag on small session files ---------- */

function sessionFile(dir, name, targetBytes, nameLine) {
  const lines = [JSON.stringify({ type: "session", id: "small-1", timestamp: new Date(SESSION_DAY).toISOString(), cwd: "/w" })];
  let size = Buffer.byteLength(lines[0], "utf8") + 1;
  let messageCount = 0;
  while (size < targetBytes - (nameLine ? 4096 : 0)) {
    const line = JSON.stringify({ type: "message", id: `m${++messageCount}`, timestamp: new Date(SESSION_DAY + messageCount).toISOString(), message: { role: "user", content: "x".repeat(1000) } });
    lines.push(line);
    size += Buffer.byteLength(line, "utf8") + 1;
  }
  if (nameLine) lines.push(JSON.stringify({ type: "session_info", name: nameLine }));
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
  return { file, messageCount };
}

test("L-2: 256KB-320KB session fully covered by head+tail is not marked truncated; larger files are", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-truncated-"));
  const bridge = new ext.Bridge();
  try {
    // Head 256KB + tail 64KB covers entire file: no middle gap skipped -> truncated=false, tail name read
    const small = sessionFile(dir, "small.jsonl", 300 * 1024, "Small session name");
    const smallStat = fs.statSync(small.file);
    assert.ok(smallStat.size > 256 * 1024 && smallStat.size <= 256 * 1024 + 64 * 1024, "fixture falls inside head+tail coverage window");
    const row = bridge.parseSessionFile(small.file, null);
    assert.equal(row.truncated, false, "entire file was read, must not mark truncated");
    assert.equal(row.name, "Small session name", "trailing session_info still read");
    assert.equal(row.messageCount, small.messageCount, "line crossing 256KB boundary must not be lost");

    // Larger than head+tail (320KB) skips middle -> truncated: true
    const big = sessionFile(dir, "big.jsonl", 400 * 1024, null);
    assert.ok(fs.statSync(big.file).size > 256 * 1024 + 64 * 1024);
    assert.equal(bridge.parseSessionFile(big.file, null).truncated, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
