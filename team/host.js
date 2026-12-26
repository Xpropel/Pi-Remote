"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { WebSocket } = require("ws");
const { check, TeamError, secretHash, opaqueId, issue, digest } = require("./access");
const { privateDir, syncFolder } = require("./database");
const { sharedFiles, snapshotName, FILE_LIMIT } = require("./projects");
const { serverOrigin } = require("./server");
const { preparePi } = require("./pi");
const { operations, routePath } = require("./protocol/contract.mjs");
const { failure, limits, reply, workerUsage } = require("./protocol/models.mjs");
const { sockets, workerHello, workerAuth, workerReady, workerEvent, workerProgress, claim, result } = require("./protocol/events.mjs");

function samePath(a, b, platform = process.platform) {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function readPrivate(file, limit = 8192) {
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size <= limit && (process.platform === "win32" ||
    (stat.uid === process.getuid() && !(stat.mode & 0o077))), "private_file_required");
  return fs.readFileSync(file, "utf8").trim();
}

function collect(root, selections) {
  check(fs.lstatSync(root).isDirectory(), "invalid_root");
  const folder = fs.realpathSync(root);
  check(selections.length <= 16, "file_limit");
  return sharedFiles(selections.map(file => {
    check(!path.isAbsolute(file) && !file.includes(":"), "file_name");
    const parts = file.split(/[\\/]/);
    let current = folder;
    for (const part of parts) {
      check(part && !part.startsWith("."), "file_name");
      current = path.join(current, part);
      check(!fs.lstatSync(current).isSymbolicLink(), "file_name");
    }
    const name = snapshotName(parts.at(-1));
    const stat = fs.lstatSync(current);
    check(stat.isFile() && stat.nlink === 1 && stat.size <= FILE_LIMIT && samePath(fs.realpathSync(current), current), "file_type");
    const bytes = fs.readFileSync(current);
    let content;
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new TeamError("file_type"); }
    return { name, content };
  }));
}

async function contact(base, operation, body) {
  const spec = operations[operation];
  check(spec.body.is(body ?? null), "invalid_host");
  const res = await fetch(base + routePath(operation, {}), {
    method: spec.method, redirect: "error", signal: AbortSignal.timeout(15000),
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  check(/^application\/json(?:\s*;|$)/i.test(res.headers.get("content-type") || ""), "wrong_team");
  const response = await res.json();
  if (!res.ok && failure.is(response) && ["bad_invite","slow_down","bad_key"].includes(response.error.code)) {
    throw new TeamError(response.error.code);
  }
  check(res.ok && spec.success.is(response), "registration_failed");
  return response.data;
}

function writePrivate(file, value) {
  fs.writeFileSync(file, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600, flush: true });
  syncFolder(path.dirname(file));
}

async function confirmed(base, pending) {
  try {
    const result = await contact(base, "confirmHost", { projectId: pending.project, key: pending.key });
    return result.projectId === pending.project;
  } catch (error) {
    if (error.code === "bad_key") return false;
    throw new TeamError("enrollment_pending");
  }
}

async function enrollHost({ server, dir, code, root, share = [], approval = false, grantOwner = false, confirm }) {
  const base = serverOrigin(server);
  const { team: info } = await contact(base, "service");
  const ticket = secretHash("enrollment", info.id, code);
  check(ticket, "wrong_team");
  // Nothing is published until the operator confirms. Only the matching
  // private directory can resume an interrupted transaction.
  const folder = fs.existsSync(dir) ? privateDir(dir) : path.resolve(dir);
  const stage = path.join(folder, "host.pending.json");
  const config = path.join(folder, "host.json");
  const agent = path.join(folder, "pi");
  const settings = path.join(agent, "settings.json");
  const activate = id => {
    check(!fs.existsSync(config), "host_dir_in_use");
    fs.renameSync(stage, config);
    syncFolder(folder);
    return { agent, project: id };
  };
  let pending;
  if (fs.existsSync(stage)) {
    check(!fs.existsSync(config), "host_dir_in_use");
    pending = JSON.parse(readPrivate(stage));
    check(pending.server === base && pending.team === info.id && pending.ticket === ticket &&
      /^[a-f0-9]{32}$/.test(pending.project) && secretHash("host", info.id, pending.key), "host_dir_in_use");
    if (await confirmed(base, pending)) return activate(pending.project);
  }
  const inspected = await contact(base, "inspectHost", { code });
  const project = { ...inspected.project, operator: inspected.operator };
  const files = collect(root, share);
  const grant = grantOwner ? { name: project.operator, bits: 127 } : undefined;
  // The private staging-file fingerprint stays stable across software upgrades.
  const fingerprint = digest(JSON.stringify({ project: project.id, code, approval, files, grant }));
  if (pending) check(pending.project === project.id && pending.fingerprint === fingerprint, "host_dir_in_use");
  check(await confirm({ team: info.name, server: base, project, files: files.map(f => f.name), approval, grantOwner }), "not_confirmed");
  privateDir(folder);
  if (!pending) {
    check(!fs.readdirSync(folder).length, "host_dir_in_use");
    privateDir(agent);
    writePrivate(settings, { cacheWarming: "off", retry: { enabled: false } });
    pending = { server: base, team: info.id, project: project.id, key: issue("host", info.id), ticket, fingerprint };
    writePrivate(stage, pending);
  }
  try {
    const result = await contact(base, "enrollHost", { projectId: project.id, code, approval, files, grantOwner, hostKey: pending.key });
    check(result.project.id === pending.project, "wrong_team");
  } catch (error) {
    // A transport error can arrive after SQLite committed the enrollment.
    // Check ownership without consuming the invitation a second time.
    if (!await confirmed(base, pending)) {
      if (error instanceof TeamError) throw error;
      throw new TeamError("enrollment_pending");
    }
  }
  return activate(pending.project);
}

// Bound the number of transport frames even when a model emits one token
// per callback. Offsets count UTF-8 bytes, independent of string length.
function runTurn(run, job, send, settle, log) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer, finished = false, failed, pending = "", bytes = 0, sent = 0;
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!pending || signal.aborted) return;
    send(workerProgress, { type: "progress", taskId: job.taskId, offset: sent, text: pending });
    sent = bytes;
    pending = "";
  }
  function progress(text) {
    if (finished || signal.aborted || typeof text !== "string" || !text) return;
    bytes += Buffer.byteLength(text);
    if (bytes > limits.responseBytes || !reply.is(text)) {
      failed = bytes > limits.responseBytes ? "response_too_large" : "bad_message";
      controller.abort();
      return;
    }
    pending += text;
    // Deliver the first usable fragment promptly. Later callbacks share
    // the same 20 ms or 8 KiB batch even on a very fast model.
    if (!sent || bytes - sent >= 8192) flush();
    else timer ??= setTimeout(flush, 20);
  }
  const work = Promise.resolve().then(() => run(job, progress, signal)).catch(() => ({ state: "failed" })).then(output => {
    finished = true;
    clearTimeout(timer);
    const frame = { type: "result", taskId: job.taskId, state: "failed" };
    if (signal.aborted && !failed) frame.state = "interrupted";
    else if (!failed && output?.state === "done") {
      if (!reply.is(output.text) || !output.text.trim()) failed = "bad_message";
      else {
        flush();
        frame.state = "done";
        frame.text = output.text;
        if (output.stopReason === "length") frame.stopReason = "length";
        if (workerUsage.is(output.usage)) frame.usage = output.usage;
      }
    } else if (!failed && output?.state === "interrupted") frame.state = "interrupted";
    if (frame.state === "failed") {
      const reason = failed || output?.issue;
      frame.issue = reason === "response_too_large" ? reason :
        reason === "bad_message" || reason === "invalid_result" ? "invalid_result" : "worker_failed";
      log(failed ? "turn_failed: " + failed : "turn_failed");
    }
    pending = "";
    settle(frame);
  });
  return { controller, work };
}

function startHost({ dir, model, log = () => {}, execute, onStop = () => {} }) {
  const folder = privateDir(dir);
  const config = JSON.parse(readPrivate(path.join(folder, "host.json")));
  const base = serverOrigin(config.server);
  check(/^[a-f0-9]{32}$/.test(config.team) && /^[a-f0-9]{32}$/.test(config.project) &&
    secretHash("host", config.team, config.key), "invalid_host");
  const run = execute || preparePi(folder, model);
  // A second worker process must never displace an existing claimant.
  const instanceId = opaqueId();
  let closed = false, timer, connection, turn, backoff = 500;
  function connect() {
    const socket = connection = new WebSocket(base.replace(/^http/, "ws") + sockets.worker, {
      handshakeTimeout: 10_000, perMessageDeflate: false, maxPayload: 1024 * 1024, followRedirects: false,
    });
    let phase, revision, offered, handshake, lastPing = Date.now();
    const transition = next => {
      phase = next;
      clearTimeout(handshake);
      if (next !== "idle" && next !== "running") handshake = setTimeout(() => socket.terminate(), 15_000);
    };
    transition("hello");
    const heartbeat = setInterval(() => {
      if (Date.now() - lastPing > 70_000) socket.terminate();
    }, 20_000);
    socket.on("ping", () => { lastPing = Date.now(); });
    socket.on("error", () => socket.terminate());
    const send = (schema, frame) => {
      if (socket.readyState !== WebSocket.OPEN || closed) return;
      if (!schema.is(frame)) return socket.close(4002);
      const json = JSON.stringify(frame);
      if (socket.bufferedAmount + Buffer.byteLength(json) > 3 * 1024 * 1024) return socket.terminate();
      socket.send(json);
    };
    socket.on("message", (raw, binary) => {
      if (closed || socket.readyState !== WebSocket.OPEN) return;
      try {
        check(!binary);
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
          backoff = 500;
          log("online");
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
          turn = runTurn(run, frame, send, terminal => {
            if (closed || socket.readyState !== WebSocket.OPEN) return;
            transition("settling");
            send(result, terminal);
          }, log);
        } else if (frame.type === "abort") {
          if (frame.reason !== "stopped") log("turn_failed: " + frame.reason);
          turn.controller.abort();
        } else {
          // Only a post-transaction receipt releases the worker for new work.
          check(phase === "settling" && frame.type === "settled");
          if (frame.error) log("turn_failed: " + frame.error);
          turn = null;
          transition("idle");
        }
      } catch { socket.close(4002); }
    });
    socket.on("close", async code => {
      clearInterval(heartbeat);
      clearTimeout(handshake);
      turn?.controller.abort();
      await turn?.work;
      turn = null;
      if (closed) return;
      if ([4001,4002,4009].includes(code)) {
        closed = true;
        return onStop(code === 4009 ? "host_in_use" : "host_rejected");
      }
      log("reconnecting");
      timer = setTimeout(connect, backoff + Math.floor(Math.random() * 250));
      backoff = Math.min(backoff * 2, 20_000);
    });
  }
  connect();
  return {
    async close() {
      closed = true;
      clearTimeout(timer);
      turn?.controller.abort();
      connection.terminate();
      await turn?.work;
    },
  };
}

module.exports = { startHost, enrollHost, readPrivate, collect, samePath };
