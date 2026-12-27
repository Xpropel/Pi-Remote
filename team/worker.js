"use strict";

const { WebSocket } = require("ws");
const { check, opaqueId } = require("./access");
const { limits, reply, workerUsage } = require("./protocol/models.mjs");
const { sockets, workerHello, workerAuth, workerReady, workerEvent, workerProgress, claim, result } = require("./protocol/events.mjs");

/**
 * @typedef {import("./pi-turn").Execute} Execute
 * @typedef {import("./pi-turn").Run} Run
 * @typedef {import("./pi-turn").TurnResult} TurnResult
 * @typedef {import("./protocol/events.mjs").WorkerResult} Result
 * @typedef {import("./protocol/schema.mjs").Infer<typeof workerProgress>} Progress
 * @typedef {(line: string) => void} Log
 * @typedef {{log?: Log, onStop?: (reason: "host_in_use" | "host_rejected") => void}} Hooks
 * @typedef {{team: string, project: string, key: string}} Identity
 * @typedef {"hello" | "auth" | "idle" | "claim" | "running" | "settling"} Phase
 */

/**
 * Deliver the first fragment immediately, then batch by time and UTF-8 bytes.
 * A cancellation must win over any reply returned after the signal.
 * @param {Execute} run
 * @param {Run} job
 * @param {(frame: Progress) => void} deliver
 * @param {(frame: Result) => void} settle
 * @param {Log} log
 */
function runTurn(run, job, deliver, settle, log) {
  const controller = new AbortController();
  const { signal } = controller;
  const { taskId } = job;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {"response_too_large" | "bad_message" | undefined} */
  let failed;
  let finished = false, pending = "", bytes = 0, sent = 0;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!pending || signal.aborted) return;
    deliver({ type: "progress", taskId, offset: sent, text: pending });
    sent = bytes;
    pending = "";
  }
  signal.addEventListener("abort", () => {
    clearTimeout(timer);
    pending = "";
  }, { once: true });

  /** @param {string} text */
  function progress(text) {
    if (finished || signal.aborted || typeof text !== "string" || !text) return;
    bytes += Buffer.byteLength(text);
    if (bytes > limits.responseBytes || !reply.is(text)) {
      failed = bytes > limits.responseBytes ? "response_too_large" : "bad_message";
      controller.abort();
      return;
    }
    pending += text;
    if (!sent || bytes - sent >= 8192) flush();
    else timer ??= setTimeout(flush, 20);
  }

  /** @param {TurnResult | undefined} output @returns {Result} */
  function outcome(output) {
    if (!failed && (signal.aborted || output?.state === "interrupted")) {
      return { type: "result", taskId, state: "interrupted" };
    }
    if (!failed && output?.state === "done") {
      if (reply.is(output.text) && output.text.trim()) {
        flush();
        return {
          type: "result", taskId, state: "done", text: output.text,
          ...(output.stopReason === "length" && { stopReason: output.stopReason }),
          ...(workerUsage.is(output.usage) && { usage: output.usage }),
        };
      }
      failed = "bad_message";
    }
    const reason = failed || (output?.state === "failed" && output.issue);
    const issue = reason === "response_too_large" ? reason :
      reason === "bad_message" || reason === "invalid_result" ? "invalid_result" : "worker_failed";
    log(failed ? "turn_failed: " + failed : "turn_failed");
    return { type: "result", taskId, state: "failed", issue };
  }

  // Publish the cancellation handle even if an injected executor completes
  // synchronously or throws before returning its first promise.
  const work = Promise.resolve().then(async () => {
    let output;
    try { if (!signal.aborted) output = await run(job, progress, signal); }
    catch { /* resolve this turn as a failure without stopping the worker */ }
    finished = true;
    clearTimeout(timer);
    const frame = outcome(output);
    pending = "";
    settle(frame);
  });
  return { controller, work };
}

/**
 * One socket owns its heartbeat, handshake and current turn. A replacement
 * cannot start until both the old transport and executor have finished.
 * @param {string} url
 * @param {Identity} config
 * @param {string} instanceId
 * @param {Execute} run
 * @param {Log} log
 * @param {() => void} online
 */
function connect(url, config, instanceId, run, log, online) {
  const socket = new WebSocket(url, {
    handshakeTimeout: 10_000, perMessageDeflate: false, maxPayload: 1024 * 1024, followRedirects: false,
  });
  /** @type {Phase} */
  let phase = "hello";
  /** @type {ReturnType<typeof runTurn> | undefined} */
  let turn;
  /** @type {NodeJS.Timeout | undefined} */
  let handshake;
  let revision = 0, offered = "", lastPing = performance.now();

  /** @param {Phase} next */
  function transition(next) {
    phase = next;
    clearTimeout(handshake);
    if (next !== "idle" && next !== "running") handshake = setTimeout(() => socket.terminate(), 15_000);
  }

  transition("hello");
  const heartbeat = setInterval(() => {
    if (performance.now() - lastPing > 70_000) socket.terminate();
  }, 20_000);
  socket.on("ping", () => { lastPing = performance.now(); });
  socket.on("error", () => socket.terminate());

  /**
   * @template T
   * @param {import("./protocol/schema.mjs").Schema<T>} schema
   * @param {T} frame
   */
  function send(schema, frame) {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (!schema.is(frame)) return socket.close(4002);
    const json = JSON.stringify(frame);
    if (socket.bufferedAmount + Buffer.byteLength(json) > 3 * 1024 * 1024) return socket.terminate();
    socket.send(json);
  }

  socket.on("message", (raw, binary) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      check(!binary);
      /** @type {unknown} */
      const frame = JSON.parse(raw.toString());
      if (phase === "hello") {
        if (!workerHello.is(frame) || frame.teamId !== config.team) return socket.close(4001);
        transition("auth");
        return send(workerAuth, { type: "authenticate", token: config.key, instanceId });
      }
      if (phase === "auth") {
        check(workerReady.is(frame) && frame.projectId === config.project);
        revision = frame.projectRevision;
        transition("idle");
        online();
        return;
      }
      check(workerEvent.is(frame));
      if (phase === "idle") {
        check(frame.type === "offer" && frame.projectRevision === revision);
        offered = frame.taskId;
        transition("claim");
        return send(claim, { type: "claim", taskId: offered });
      }
      check(frame.taskId === offered);
      if (phase === "claim") {
        if (frame.type === "skip") return transition("idle");
        check(frame.type === "run" && frame.projectRevision === revision);
        transition("running");
        turn = runTurn(run, frame, update => send(workerProgress, update), terminal => {
          if (socket.readyState !== WebSocket.OPEN) return;
          transition("settling");
          send(result, terminal);
        }, log);
      } else if (frame.type === "abort") {
        check(turn);
        if (frame.reason !== "stopped") log("turn_failed: " + frame.reason);
        turn.controller.abort();
      } else {
        // Only a post-transaction receipt releases the worker for new work.
        check(phase === "settling" && frame.type === "settled");
        if (frame.error) log("turn_failed: " + frame.error);
        turn = undefined;
        transition("idle");
      }
    } catch { socket.close(4002); }
  });

  /** @type {Promise<number>} */
  const disconnected = new Promise(resolve => socket.once("close", code => {
    clearInterval(heartbeat);
    clearTimeout(handshake);
    turn?.controller.abort();
    resolve(code);
  }));
  return {
    terminate() {
      turn?.controller.abort();
      if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    },
    drained: disconnected.then(async code => {
      await turn?.work;
      return code;
    }),
  };
}

/**
 * @param {string} base
 * @param {Identity} config
 * @param {Execute} run
 * @param {Hooks} hooks
 */
function startWorker(base, config, run, { log = () => {}, onStop = () => {} }) {
  const url = base.replace(/^http/, "ws") + sockets.worker;
  // A second worker process must never displace an existing claimant.
  const instanceId = opaqueId();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  let closed = false, backoff = 500;

  function dial() {
    const session = connect(url, config, instanceId, run, log, () => {
      backoff = 500;
      log("online");
    });
    const ended = session.drained.then(code => {
      if (closed) return;
      if ([4001, 4002, 4009].includes(code)) {
        closed = true;
        onStop(code === 4009 ? "host_in_use" : "host_rejected");
        return;
      }
      log("reconnecting");
      if (closed) return;
      timer = setTimeout(() => {
        if (!closed) current = dial();
      }, backoff + Math.floor(Math.random() * 250));
      backoff = Math.min(backoff * 2, 20_000);
    });
    return { terminate: session.terminate, ended };
  }
  let current = dial();
  return {
    close() {
      if (!closed) {
        closed = true;
        clearTimeout(timer);
        current.terminate();
      }
      return current.ended;
    },
  };
}

module.exports = { startWorker };
