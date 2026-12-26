"use strict";

/** A bounded queue for short bursts on a viewer socket. The socket's
 * own high water mark stays hard. A second, much smaller shared budget
 * holds serialized critical frames while the kernel catches up. */
const { performance } = require("node:perf_hooks");
const { log } = require("./util");

const PER_VIEWER = 4 * 1024 * 1024;
const PER_RELAY = 32 * 1024 * 1024;
const WIRE_BYTES = 128 * 1024 * 1024;
const RESERVED = 24 * 1024 * 1024 + 64 * 1024;
const FRAME_LIMIT = 96;
const STALL_MS = 3500;
const POLL_MS = 40;
const SESSION_FRAMES = new Set(["subscribed", "snapshot", "room_event", "room_state", "room_offline",
  "usage_state", "queue_state", "delivery_receipts"]);

function createViewerBudget() {
  return { inFlight: 0, peakInFlight: 0, bytes: 0, waiting: 0, skipped: 0, limited: 0, stalled: 0, highWater: 0 };
}

function installViewerFlow(socket, config, budget, replay) {
  const limit = config.viewerMaxBufferBytes;
  // Honor unusually large explicit socket limits while bounding normal
  // deployments even when many independent TCP readers stop at once.
  const wireLimit = Math.max(WIRE_BYTES, limit + RESERVED);
  const lag = Math.min(config.viewerLagBytes, limit);
  const capacity = Math.min(limit, PER_VIEWER);
  const queue = [];
  let held = 0;
  let writing = 0;
  let lastBuffered = 0;
  let progressedAt = 0;
  let timer = null;
  let stopped = false;
  const gaps = new Set();
  let reported = -Infinity;

  function forget(item) {
    held -= item.bytes;
    budget.bytes -= item.bytes;
    budget.waiting--;
  }

  function stop() {
    if (stopped) return;
    budget.inFlight -= writing;
    writing = 0;
    stopped = true;
    clearTimeout(timer);
    timer = null;
    for (const item of queue) forget(item);
    queue.length = 0;
    gaps.clear();
  }

  function abort(reason) {
    if (stopped) return false;
    budget.stalled++;
    if (reason !== "send failed") budget.lastStall = performance.now();
    log("Viewer connection reset for catch-up:", reason, "waiting=" + held);
    stop();
    try { socket.terminate(); } catch {}
    return false;
  }

  function writable(buffered, bytes) {
    // Reserve enough for a normal new subscription while stalled sockets
    // consume the rest. Always enforce the global wire budget so sockets
    // with zero kernel backlog cannot bypass WIRE_BYTES via uncompleted sends.
    const available = wireLimit - (buffered > lag ? RESERVED : 0);
    return buffered + bytes <= limit && budget.inFlight + bytes <= available;
  }

  function write(data, bytes) {
    writing += bytes;
    budget.inFlight += bytes;
    budget.peakInFlight = Math.max(budget.peakInFlight, budget.inFlight);
    try {
      socket.send(data, (error) => {
        if (stopped) return;
        writing -= bytes;
        budget.inFlight -= bytes;
        if (error) abort("send failed");
      });
      return true;
    } catch { return abort("send failed"); }
  }

  function schedule(delay = POLL_MS) {
    if (stopped || timer) return;
    timer = setTimeout(drain, delay);
    timer.unref();
  }

  function drain() {
    timer = null;
    if (stopped || socket.readyState !== 1) return stop();
    const now = performance.now();
    let buffered = socket.bufferedAmount;
    if (buffered < lastBuffered) progressedAt = now;
    // FIFO includes acks and final state. Never let a later status
    // pass a queued message_end or snapshot.
    while (queue.length && writable(buffered, queue[0].bytes)) {
      const item = queue.shift();
      forget(item);
      if (!write(item.data, item.bytes)) return;
      progressedAt = now;
      buffered = socket.bufferedAmount;
    }
    lastBuffered = buffered;
    if (queue.length && now - progressedAt >= STALL_MS) return abort("no drain progress");
    if (gaps.size && !queue.length) {
      const room = socket._room;
      if (!room?.online || (!room.busy && !room.assistantDraft && !room.runningTools?.length)) {
        gaps.clear();
      } else if (buffered <= lag / 2 && now - reported >= 2000) {
        const streams = new Set(gaps);
        gaps.clear();
        reported = now;
        try { replay(room, streams); } catch { return abort("preview replay failed"); }
      }
    }
    if (queue.length) schedule();
    else if (gaps.size) schedule(200);
  }

  function leave() {
    // Replies with an operation id survive navigation. Do not replay
    // the previous subscription's cached body into a newer selection.
    for (let i = queue.length - 1; i >= 0; i--) {
      if (!queue[i].session) continue;
      forget(queue[i]);
      queue.splice(i, 1);
    }
    gaps.clear();
    reported = -Infinity;
    if (!queue.length) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function deliver(data, bytes, droppable, stream) {
    if (stopped || socket.readyState !== 1) return false;
    const buffered = socket.bufferedAmount;
    if (buffered > limit) return abort("socket over limit");
    if (droppable && (queue.length || buffered > lag || !writable(buffered, bytes))) {
      socket._dropped = (socket._dropped || 0) + 1;
      budget.skipped++;
      if (replay && socket._room && (stream === "message_update" || stream === "tool_execution_update")) {
        gaps.add(stream);
        schedule();
      }
      return false;
    }
    if (bytes > limit) {
      budget.limited++;
      budget.lastLimit = performance.now();
      const reduced = fitResponse(data, limit);
      if (!reduced) return abort("minimum response too large");
      data = reduced;
      bytes = Buffer.byteLength(data);
    }
    if (!queue.length && writable(buffered, bytes)) return write(data, bytes);
    const oversize = queue.find(item => item.bytes > capacity);
    const incomingOversize = bytes > capacity && bytes <= limit;
    if (oversize && incomingOversize) return abort("deferred frame limit");
    const hasOversize = !!oversize || incomingOversize;
    const nonOversizeHeld = held - (oversize ? oversize.bytes : 0) + (incomingOversize ? 0 : bytes);
    const overHeld = hasOversize
      ? (held + bytes > limit || nonOversizeHeld > capacity)
      : (held + bytes > capacity);
    const relayCap = hasOversize ? Math.max(PER_RELAY, limit) : PER_RELAY;
    const overRelay = budget.bytes + bytes > relayCap;
    if (overHeld || queue.length >= FRAME_LIMIT || overRelay) {
      return abort("deferred frame limit");
    }
    if (!queue.length) {
      lastBuffered = buffered;
      progressedAt = performance.now();
    }
    // All relay-owned frames are generated with type first. The fallback
    // respects alternate object property order on an uncommon slow path.
    const type = /^\{"type":"([a-z_]+)"/.exec(data)?.[1];
    let session;
    try { session = SESSION_FRAMES.has(type || JSON.parse(data).type); }
    catch { return abort("invalid outgoing frame"); }
    queue.push({ data, bytes, session });
    held += bytes;
    budget.bytes += bytes;
    budget.waiting++;
    budget.highWater = Math.max(budget.highWater, budget.bytes);
    schedule();
    return true;
  }

  socket.once("close", stop);
  socket._viewerFlow = { deliver, leave, stop, get pendingBytes() { return held; } };
}

// A single large item cannot become deliverable by waiting. Preserve
// metadata and complete newest records. A partial suffix is never a
// valid delta for the client's existing cursor.
function fitSnapshot(frame, limit) {
  const items = frame.messages;
  if (!Array.isArray(items)) return null;
  frame.truncated = true;
  frame.transportLimited = true;
  delete frame.delta;
  delete frame.baseSeq;
  frame.messages = [];
  let size = Buffer.byteLength(JSON.stringify(frame));
  // Keep newest receipts first if even the header is too large.
  if (size > limit && Array.isArray(frame.finalFrames)) {
    const finals = frame.finalFrames;
    frame.finalFrames = [];
    size = Buffer.byteLength(JSON.stringify(frame));
    for (let i = finals.length - 1; i >= 0; i--) {
      const bytes = Buffer.byteLength(JSON.stringify(finals[i])) + (frame.finalFrames.length ? 1 : 0);
      if (size + bytes > limit) break;
      frame.finalFrames.push(finals[i]);
      size += bytes;
    }
    frame.finalFrames.reverse();
  }
  if (size > limit) return null;
  for (let i = items.length - 1; i >= 0; i--) {
    const bytes = Buffer.byteLength(JSON.stringify(items[i])) + (frame.messages.length ? 1 : 0);
    if (size + bytes > limit) break;
    frame.messages.push(items[i]);
    size += bytes;
  }
  frame.messages.reverse();
  return JSON.stringify(frame);
}

function fitResponse(data, limit) {
  let frame;
  try { frame = JSON.parse(data); } catch { return null; }
  if (frame?.type === "snapshot") return fitSnapshot(frame, limit);
  let small;
  if (frame?.type === "ack") {
    small = { type: "ack", ok: false, id: frame.id, room: frame.room, deviceId: frame.deviceId,
      code: frame.ok ? "result_unknown" : "payload_too_large",
      error: "The device response is too large. Check the result in Pi before retrying." };
  } else if (frame?.type === "auth_result" ||
             (frame?.type === "result" && frame.op === "roster.get") ||
             (frame?.type === "update" && frame.op === "roster" && frame.data?.kind === "snapshot")) {
    const projection = frame.type === "auth_result" ? frame : frame.data;
    // Avoid forwarding stale previews or dropping whole rooms. The
    // selection and identity of each item must survive a smaller roster.
    if (Array.isArray(projection?.rooms)) for (const room of projection.rooms) {
      if (!room || typeof room !== "object") continue;
      delete room.firstMessage;
      delete room.firstMessageEnc;
      delete room.recentEvent;
    }
    if (!projection) return null;
    projection.transportLimited = true;
    const minimal = JSON.stringify(frame);
    if (Buffer.byteLength(minimal) <= limit) return minimal;
    if (frame.type === "auth_result") {
      small = { type: "auth_result", ok: false, code: "payload_too_large",
        error: "The session list exceeds the relay limit. Increase viewerMaxBufferBytes and reconnect." };
    }
  }
  if (!small && frame?.type === "result") {
    small = { type: "result", id: frame.id, op: frame.op, ok: false,
      error: { code: "payload_too_large", message: "The result exceeds the connection limit.", retryable: false } };
  }
  small ??= { type: "error", code: "payload_too_large", id: frame?.id, room: frame?.room,
    message: "This update is too large for the connection. Open the session in Pi.",
    ...(frame?.type === "room_event" && frame.seq ? { refresh: true } : {}) };
  const text = JSON.stringify(small);
  return Buffer.byteLength(text) <= limit ? text : null;
}

/** Recent pressure only. No peer, session, payload or timestamps leave the relay. */
function recentViewerPressure(budget, now = performance.now()) {
  const recent = at => Number.isFinite(at) && at <= now && now - at < 5 * 60 * 1000;
  return { stalled: recent(budget?.lastStall), limited: recent(budget?.lastLimit) };
}

module.exports = { createViewerBudget, recentViewerPressure, installViewerFlow, fitResponse };
