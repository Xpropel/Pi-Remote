"use strict";
/**
 * relay/conn.js keepalive: ping dispatch, pong updates, consecutive-miss termination, half-open cleanup.
 * The timer is fixed at 30s: tests intercept keepalive's interval callback and tick it manually
 * without real waiting or altering the module under test.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { attachCommon, keepalive } = require("../relay/conn.js");

const CFG = { rateBurst: 60, ratePerSec: 20, maxPayloadBytes: 256 * 1024 };

class FakeWS extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.pings = 0;
    this.terminated = 0;
    this.sent = [];
    this.closed = [];
  }
  ping() {
    this.pings++;
    return true;
  }
  terminate() {
    this.terminated++;
    this.readyState = 3;
  }
  send(data) {
    this.sent.push(typeof data === "string" ? data : String(data));
  }
  close(code, reason) {
    this.closed.push({ code, reason });
    this.readyState = 3;
  }
}

function makeAttached() {
  const ws = new FakeWS();
  attachCommon(ws, CFG, { onMessage() {} });
  return ws;
}

function clearAuthTimer(ws) {
  try {
    clearTimeout(ws._state.authTimer);
  } catch {}
}

/**
 * Intercept the interval registered by keepalive:
 * returns tick() to fire a round manually and lets tests assert unref(). Restores global setInterval before returning.
 */
function captureKeepalive(clients) {
  const original = global.setInterval;
  const handle = {
    unrefCalled: false,
    unref() {
      this.unrefCalled = true;
    },
  };
  let callback = null;
  let delay = 0;
  let timer = null;
  global.setInterval = (fn, ms) => {
    callback = fn;
    delay = ms;
    return handle;
  };
  try {
    timer = keepalive({ clients });
  } finally {
    global.setInterval = original;
  }
  assert.equal(typeof callback, "function", "keepalive must register an interval");
  assert.equal(timer, handle);
  return { tick: () => callback(), delay, handle, timer };
}

test("attachCommon: pong resets alive to true with no frame side effects", () => {
  const ws = makeAttached();
  try {
    assert.equal(ws._state.alive, true);
    ws._state.alive = false;
    ws.emit("pong");
    assert.equal(ws._state.alive, true, "pong proves liveness");
    assert.deepEqual(ws.sent, []);
    assert.deepEqual(ws.closed, []);
    assert.equal(ws.terminated, 0);
  } finally {
    clearAuthTimer(ws);
  }
});

test("keepalive: runs every 30s and calls unref so it does not keep the process alive", () => {
  const ws = makeAttached();
  try {
    const k = captureKeepalive([ws]);
    assert.equal(k.delay, 30000);
    assert.equal(k.handle.unrefCalled, true);
    assert.equal(ws.pings, 0, "registering interval must not ping immediately");
  } finally {
    clearAuthTimer(ws);
  }
});

test("keepalive: pings every round; single missed pong records miss, two consecutive misses terminate", () => {
  const ws = makeAttached();
  try {
    const k = captureKeepalive([ws]);

    k.tick();
    assert.equal(ws.pings, 1, "must ping every round");
    assert.equal(ws._state.alive, false, "marks unacknowledged after ping");
    assert.equal(ws._state.misses, 0);

    ws.emit("pong");
    assert.equal(ws._state.alive, true);

    k.tick();
    assert.equal(ws.pings, 2);
    assert.equal(ws._state.alive, false);

    // First missed pong: increment miss count to tolerate transient VPS jitter
    k.tick();
    assert.equal(ws.pings, 3);
    assert.equal(ws._state.misses, 1);
    assert.equal(ws.terminated, 0, "single miss must not terminate");

    ws.emit("pong");
    assert.equal(ws._state.alive, true);
    k.tick();
    assert.equal(ws._state.misses, 0, "miss count resets after pong resumes");
    assert.equal(ws.pings, 4);

    // Second consecutive missed pong: terminate
    k.tick();
    assert.equal(ws._state.misses, 1);
    assert.equal(ws.pings, 5);
    k.tick();
    assert.equal(ws._state.misses, 2);
    assert.equal(ws.terminated, 1, "two consecutive misses must terminate");
    assert.equal(ws.pings, 5, "terminated connection is no longer pinged");
    assert.equal(ws._state.alive, false);
  } finally {
    clearAuthTimer(ws);
  }
});

test("keepalive: healthy client stays alive while half-open client terminates after two misses", () => {
  const healthy = makeAttached();
  const half = makeAttached();
  try {
    const k = captureKeepalive([healthy, half]);

    k.tick();
    assert.equal(healthy.pings, 1);
    assert.equal(half.pings, 1);

    healthy.emit("pong"); // half-open client never replies with pong
    k.tick();
    assert.equal(healthy.pings, 2);
    assert.equal(half.pings, 2);
    assert.equal(half._state.misses, 1);

    healthy.emit("pong");
    k.tick();
    assert.equal(healthy.pings, 3, "healthy connection continues receiving pings");
    assert.equal(healthy.terminated, 0);
    assert.equal(half.pings, 2, "terminated connection is no longer pinged");
    assert.equal(half.terminated, 1, "half-open connection is terminated");
    assert.equal(half._state.misses, 2);
    assert.equal(healthy._state.misses, 0);
  } finally {
    clearAuthTimer(healthy);
    clearAuthTimer(half);
  }
});

/* ---------------- device <-> relay latency (ping/pong RTT + EMA) ---------------- */

/** Advanceable fake clock for millisecond-exact RTT assertions without real waits.
 *  node:test runs tests in a file sequentially; call restore() at the end. */
function fakeClock(start = 1_000_000) {
  const original = Date.now;
  let now = start;
  Date.now = () => now;
  return {
    now: () => now,
    advance(ms) {
      now += ms;
    },
    restore() {
      Date.now = original;
    },
  };
}

test("keepalive: records send timestamp on ping and updates latencyMs / _lastPongAt on pong", () => {
  const clock = fakeClock();
  const ws = makeAttached();
  try {
    const k = captureKeepalive([ws]);
    assert.equal(ws._state.latencyMs, null, "no sample before first pong");
    assert.equal(ws._state._lastPongAt, 0);

    k.tick();
    assert.equal(ws._state._pingSentAt, clock.now(), "records timestamp when ping is sent");

    clock.advance(40);
    ws.emit("pong");
    assert.equal(ws._state.latencyMs, 40, "first sample uses raw RTT");
    assert.equal(ws._state._lastPongAt, clock.now(), "records pong timestamp");
    assert.equal(ws._state._pingSentAt, 0, "clears timestamp after sampling to prevent double counting");

    // EMA weight 0.3 -> 40 + 0.3 * (20 - 40) = 34
    k.tick();
    assert.equal(ws._state._pingSentAt, clock.now(), "refreshes timestamp on every ping");
    clock.advance(20);
    ws.emit("pong");
    assert.equal(ws._state.latencyMs, 34);

    // Next sample: 34 + 0.3 * (100 - 34) = 53.8
    k.tick();
    clock.advance(100);
    ws.emit("pong");
    assert.equal(ws._state.latencyMs, 53.8);
  } finally {
    clock.restore();
    clearAuthTimer(ws);
  }
});

test("keepalive: unsolicited pong records timestamp without creating a fake 0ms sample", () => {
  const clock = fakeClock();
  const ws = makeAttached();
  try {
    // Unsolicited/late pong: connection is alive, but no in-flight ping means no RTT
    clock.advance(500);
    ws.emit("pong");
    assert.equal(ws._state.alive, true);
    assert.equal(ws._state.latencyMs, null, "no sample without a ping");
    assert.equal(ws._state._lastPongAt, clock.now());

    // One ping produces at most one sample: duplicate pong does not shift EMA
    const k = captureKeepalive([ws]);
    k.tick();
    clock.advance(30);
    ws.emit("pong");
    assert.equal(ws._state.latencyMs, 30);
    clock.advance(30);
    ws.emit("pong");
    assert.equal(ws._state.latencyMs, 30, "extra pong does not double count");

    // Negative RTT (clock moved backward): drop sample and keep prior value
    k.tick();
    clock.advance(-500);
    ws.emit("pong");
    assert.equal(ws._state.latencyMs, 30, "backward clock never records negative latency");
  } finally {
    clock.restore();
    clearAuthTimer(ws);
  }
});

test("keepalive: throwing ping leaves no dangling timestamp so later pong does not skew latency", () => {
  const clock = fakeClock();
  const ws = makeAttached();
  const k = captureKeepalive([ws]);
  const realPing = ws.ping.bind(ws);
  try {
    ws.ping = () => {
      throw new Error("half-open connection");
    };
    k.tick();
    assert.equal(ws._state._pingSentAt, 0, "failed ping must not store timestamp");

    ws.ping = realPing;
    clock.advance(30_000); // assume a pong arrives 30s later
    ws.emit("pong");
    assert.equal(ws._state.latencyMs, null, "must not record bogus 30s latency without a sent ping");
    assert.equal(ws._state._lastPongAt, clock.now());

    // Recovery: next round measures normally
    k.tick();
    clock.advance(12);
    ws.emit("pong");
    assert.equal(ws._state.latencyMs, 12);
  } finally {
    clock.restore();
    clearAuthTimer(ws);
  }
});

test("keepalive: throwing ping on one client does not disrupt other clients or miss counting", () => {
  const bad = new FakeWS();
  bad._state = { alive: true, misses: 0 };
  bad.ping = () => {
    throw new Error("boom");
  };
  const good = new FakeWS();
  good._state = { alive: true, misses: 0 };

  const k = captureKeepalive([bad, good]);
  assert.doesNotThrow(() => k.tick());
  assert.equal(bad.terminated, 0);
  assert.equal(good.pings, 1, "failing client must not block subsequent clients");

  // Next round: bad reaches miss=1 while ping keeps throwing; good gets pinged again
  assert.doesNotThrow(() => k.tick());
  assert.equal(bad._state.misses, 1);
  assert.equal(good.pings, 2);

  // Third round: bad hits two consecutive misses -> terminate; good simulates pong and stays healthy
  good._state.alive = true;
  k.tick();
  assert.equal(bad.terminated, 1);
  assert.equal(good.pings, 3);
});

test("clock change: request tokens are elapsed-time based, including backward and forward wall jumps", async t => {
  const clock = fakeClock(1700000000000);
  const ws = new FakeWS();
  t.after(() => { clearAuthTimer(ws); clock.restore(); });
  const accepted = [];
  attachCommon(ws, { ...CFG, rateBurst: 2, ratePerSec: 10 }, { onMessage: f => accepted.push(f.id) });
  const request = id => ws.emit("message", Buffer.from(JSON.stringify({ type: "ping", id })), false);
  request("before");
  clock.advance(-3600000);
  request("after");
  clock.advance(7200000);
  request("tooSoon");
  assert.deepEqual(accepted, ["before", "after"]);
  assert.equal(ws.sent.map(JSON.parse).filter(f => f.code === "rate_limited").length, 1);
  await new Promise(resolve => setTimeout(resolve, 145));
  request("refilled");
  assert.deepEqual(accepted, ["before", "after", "refilled"]);
  assert.ok(ws._state.tokens >= 0 && ws._state.tokens <= 2);
});

test("clock change: a delayed sweep gives clients a new challenge but does not keep a silent peer forever", t => {
  const clock = fakeClock(1700000000000);
  const ws = makeAttached();
  t.after(() => { clearAuthTimer(ws); clock.restore(); });
  const tick = captureKeepalive([ws]).tick;
  tick();
  clock.advance(30000);
  tick();
  clock.advance(66000);
  tick();
  assert.equal(ws.terminated, 0);
  clock.advance(30000);
  tick();
  assert.equal(ws.terminated, 0);
  clock.advance(30000);
  tick();
  assert.equal(ws.terminated, 1);
});

test("clock change: late or older pong does not replace a more recent latency sample", t => {
  const clock = fakeClock(1700000000000);
  const ws = makeAttached();
  t.after(() => { clearAuthTimer(ws); clock.restore(); });
  const payloads = [];
  ws.ping = data => payloads.push(data);
  const tick = captureKeepalive([ws]).tick;
  tick();
  clock.advance(12);
  ws.emit("pong", payloads[0]);
  assert.equal(ws._state.latencyMs, 12);
  tick();
  clock.advance(7200000);
  ws.emit("pong", payloads[1]);
  assert.equal(ws._state.latencyMs, 12, "a clock jump is not link latency");
  tick();
  clock.advance(30000);
  tick();
  clock.advance(5);
  ws.emit("pong", payloads[2]);
  assert.equal(ws._state.latencyMs, 12);
  clock.advance(17);
  ws.emit("pong", payloads[3]);
  assert.equal(ws._state.latencyMs, 15);
});

test("transport diagnostics describe dropped traffic without client-supplied labels or private commands", t => {
  const logs = [];
  t.mock.method(console, "log", (...args) => logs.push(args.join(" ")));
  const ws = new FakeWS();
  t.after(() => clearAuthTimer(ws));
  attachCommon(ws, { ...CFG, rateBurst: 1, ratePerSec: 1 }, {
    onMessage() { throw new Error("internal fixture fault"); },
  });
  const send = frame => ws.emit("message", Buffer.from(JSON.stringify(frame)), false);
  send({ type: "private heading", id: "read" });
  send({ type: "private heading", command: "private request\nsecond line", id: "next" });
  assert.deepEqual(ws.sent.map(raw => JSON.parse(raw).code), ["server_error", "rate_limited"]);
  assert.equal(logs.length, 2);
  assert.ok(logs.every(line => line.includes("conn=" + ws._state.connId)));
  assert.ok(logs[0].includes("internal fixture fault"), "keep operator diagnostics");
  assert.match(logs[1], /rate limit dropped:.*cost=1.*len=\d+/);
  assert.doesNotMatch(logs.join("\n"), /private|second line/);
});

test("rate-limit telemetry tolerates malformed metadata and preserves the correlated error", t => {
  const ws = new FakeWS();
  const logs = [];
  t.mock.method(console, "log", (...args) => logs.push(args.join(" ")));
  t.after(() => clearAuthTimer(ws));
  attachCommon(ws, { ...CFG, rateBurst: 1 }, { onMessage() { assert.fail("over-budget frame was dispatched"); } });
  const data = Buffer.from(JSON.stringify({
    type: "command", command: { toString: null }, id: "limited", args: { message: "private".repeat(10000) },
  }));
  assert.doesNotThrow(() => ws.emit("message", data, false));
  const [failure] = ws.sent.map(JSON.parse);
  assert.equal(failure.id, "limited");
  assert.equal(failure.code, "rate_limited");
  assert.match(logs[0], /type=command/);
  assert.doesNotMatch(logs[0], /private/);
});
