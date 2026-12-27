"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { WebSocket } = require("ws");
const { check, TeamError, secretHash, opaqueId, issue, digest } = require("./access");
const { privateDir, syncFolder } = require("./database");
const { sharedFiles, snapshotName, snapshotInfo, snapshotChanges, FILE_LIMIT } = require("./projects");
const { serverOrigin } = require("./server");
const { preparePi } = require("./pi");
const { operations, routePath } = require("./protocol/contract.mjs");
const { readTeamJson } = require("./protocol/http.mjs");
const { failure, hasTeamCredential, id, limits, reply, workerUsage } = require("./protocol/models.mjs");
const { sockets, workerHello, workerAuth, workerReady, workerEvent, workerProgress, claim, result } = require("./protocol/events.mjs");

function samePath(a, b, platform = process.platform) {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// Open the selected regular file once. Refuse a changed path, growth after
// the size check or an edit during the read. Never stream an unbounded file.
function readSelected(file, limit, secret = false) {
  const options = { bigint: true };
  const stat = fs.lstatSync(file, options);
  check(stat.isFile() && stat.nlink === 1n && stat.size <= limit, secret ? "private_file_required" : "file_type");
  if (secret) check(process.platform === "win32" || (stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o077n)), "private_file_required");
  const same = next => next.isFile() && next.dev === stat.dev && next.ino === stat.ino && next.nlink === 1n &&
    next.size === stat.size && next.ctimeNs === stat.ctimeNs && next.mtimeNs === stat.mtimeNs;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    check(same(fs.fstatSync(fd, options)), "file_changed");
    const data = Buffer.allocUnsafe(Number(stat.size) + 1);
    let used = 0;
    while (used < data.length) {
      const read = fs.readSync(fd, data, used, data.length - used);
      if (!read) break;
      used += read;
    }
    check(used === Number(stat.size) && same(fs.fstatSync(fd, options)) && same(fs.lstatSync(file, options)), "file_changed");
    return data.subarray(0, used);
  } finally { fs.closeSync(fd); }
}

function readPrivate(file, limit = 8192) {
  return readSelected(file, limit, true).toString("utf8").trim();
}

function collect(root, selections, privateRoot) {
  check(fs.lstatSync(root).isDirectory(), "invalid_root");
  const folder = fs.realpathSync(root);
  check(selections.length <= limits.files, "file_limit");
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
    if (privateRoot) {
      const relative = path.relative(privateRoot, current);
      check(relative.startsWith(".." + path.sep) || path.isAbsolute(relative), "private_content");
    }
    check(samePath(fs.realpathSync(current), current), "file_type");
    const bytes = readSelected(current, FILE_LIMIT);
    check(samePath(fs.realpathSync(current), current), "file_changed");
    let content;
    try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new TeamError("file_type"); }
    return { name, content };
  }));
}

// The operator can edit or withdraw a file while reviewing its name.
// Check the full selection again before staging enrollment or publishing.
function verifySelection(files, read) {
  let current;
  try { current = read(); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new TeamError("file_changed");
    throw error;
  }
  check(!snapshotChanges(files, current, (a, b) => a.content === b.content).changed, "file_changed");
}

async function contact(base, operation, body, host) {
  const spec = operations[operation];
  check((spec.surface === "host") === !!host && spec.body.is(body ?? null), "invalid_host");
  const params = host ? { projectId: host.project } : {};
  const res = await fetch(base + routePath(operation, params), {
    method: spec.method, redirect: "error", signal: AbortSignal.timeout(15000),
    headers: {
      ...(host ? { Authorization: "Bearer " + host.key } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let response;
  try { response = await readTeamJson(res, operation); }
  catch { throw new TeamError(host ? "invalid_host" : "wrong_team"); }
  if (!res.ok && failure.is(response) && (host || ["bad_invite","slow_down","bad_key"].includes(response.error.code))) {
    throw new TeamError(response.error.code, res.status);
  }
  check(res.ok && spec.success.is(response), host ? "invalid_host" : "registration_failed");
  if (host) {
    const { project, files } = response.data;
    check(project.id === host.project && response.requestId === res.headers.get("x-request-id") &&
      new Set(files.map(file => file.name)).size === files.length &&
      new Set(files.map(file => file.id)).size === files.length &&
      files.reduce((sum, file) => sum + file.bytes, 0) <= limits.snapshotBytes, "invalid_host");
  }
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

// Only the private staging record can recover a committed key. Check both
// the directory and the credential file again after asynchronous calls.
// A receipt may arrive after the local operator moved or replaced a folder.
function enrollmentState(dir, base, allowActive = false) {
  const stat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const home = stat(dir);
  check(home?.isDirectory(), "unsafe_directory");
  const folder = privateDir(dir);
  const agent = path.join(folder, "pi");
  const profile = stat(agent);
  check(profile?.isDirectory() && samePath(privateDir(agent), agent), "unsafe_directory");
  const stage = path.join(folder, "host.pending.json");
  const config = path.join(folder, "host.json");
  const pending = stat(stage), active = stat(config);
  check(!active || (allowActive && !pending), "host_dir_in_use");
  const file = pending || active;
  check(file, "invalid_host");
  const content = readPrivate(pending ? stage : config);
  let record;
  try { record = JSON.parse(content); }
  catch { throw new TeamError("invalid_host"); }
  check(record && record.server === base, "host_dir_in_use");
  check(/^[a-f0-9]{32}$/.test(record.team) && /^[a-f0-9]{32}$/.test(record.project) &&
    /^[a-f0-9]{64}$/.test(record.ticket) && /^[a-f0-9]{64}$/.test(record.fingerprint) &&
    secretHash("host", record.team, record.key), "invalid_host");
  const identity = [home.dev, home.ino, profile.dev, profile.ino, file.dev, file.ino, digest(content)].join("/");
  return { dir, base, record, identity, folder, agent, stage, config, active: !!active };
}

function verifyEnrollment(saved) {
  const actual = enrollmentState(saved.dir, saved.base, saved.active);
  check(samePath(actual.folder, saved.folder) && actual.active === saved.active && actual.identity === saved.identity, "enrollment_changed");
}

function activateEnrollment(saved) {
  verifyEnrollment(saved);
  if (!saved.active) fs.renameSync(saved.stage, saved.config);
  syncFolder(saved.folder);
  return { agent: saved.agent, project: saved.record.project };
}

// No enrollment code, files, permissions or second registration are sent.
// A previously completed activation can be checked again after a lost exit.
async function resumeEnrollment({ server, dir }) {
  const base = serverOrigin(server);
  const saved = enrollmentState(dir, base, true);
  const { team } = await contact(base, "service");
  check(team.id === saved.record.team, "wrong_team");
  verifyEnrollment(saved);
  check(await confirmed(base, saved.record), "enrollment_not_accepted");
  return activateEnrollment(saved);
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
  check(!fs.lstatSync(config, { throwIfNoEntry: false }), "host_dir_in_use");
  let pending, saved;
  if (fs.lstatSync(stage, { throwIfNoEntry: false })) {
    saved = enrollmentState(dir, base);
    pending = saved.record;
    check(pending.team === info.id && pending.ticket === ticket, "host_dir_in_use");
    if (await confirmed(base, pending)) return activateEnrollment(saved);
  }
  const inspected = await contact(base, "inspectHost", { code });
  const project = { ...inspected.project, operator: inspected.operator };
  check(![info.name, project.name, project.device, project.operator].some(hasTeamCredential), "private_content");
  check(root || !share.length, "invalid_root");
  const read = () => root ? collect(root, share, folder) : [];
  const files = read();
  const grant = grantOwner ? { name: project.operator, bits: 127 } : undefined;
  // The private staging-file fingerprint stays stable across software upgrades.
  const fingerprint = digest(JSON.stringify({ project: project.id, code, approval, files, grant }));
  if (pending) check(pending.project === project.id && pending.fingerprint === fingerprint, "host_dir_in_use");
  check(await confirm({ team: info.name, server: base, project, files: files.map(f => f.name), approval, grantOwner }), "not_confirmed");
  if (files.length) verifySelection(files, read);
  privateDir(folder);
  if (saved) verifyEnrollment(saved);
  else {
    check(!fs.readdirSync(folder).length, "host_dir_in_use");
    privateDir(agent);
    writePrivate(settings, { cacheWarming: "off", retry: { enabled: false } });
    pending = { server: base, team: info.id, project: project.id, key: issue("host", info.id), ticket, fingerprint };
    writePrivate(stage, pending);
    saved = enrollmentState(dir, base);
    check(saved.record.key === pending.key && saved.record.fingerprint === fingerprint &&
      saved.record.team === info.id && saved.record.project === project.id && saved.record.ticket === ticket, "enrollment_changed");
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
  return activateEnrollment(saved);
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

function readHost(dir) {
  check(fs.existsSync(dir), "invalid_host");
  const folder = privateDir(dir);
  const content = readPrivate(path.join(folder, "host.json"));
  let config;
  try { config = JSON.parse(content); }
  catch { throw new TeamError("invalid_host"); }
  check(id.is(config?.team) && id.is(config.project) && secretHash("host", config.team, config.key), "invalid_host");
  const base = serverOrigin(config.server);
  return { folder, config, base };
}

// Validate the same private identity as startup. This check stays offline
// and does not claim that the server still accepts the local enrollment.
function checkHost({ dir, model }) {
  const { folder } = readHost(dir);
  preparePi(folder, model);
}

// The host chooses every path. No server field is ever used as a local
// filename. Previews and console output contain metadata only.
async function updateSnapshots({ dir, root, share = [], clear = false, checkOnly = false, confirm }) {
  check(dir && (clear ? !root && !share.length : !!root === !!share.length), "usage");
  const { folder, config, base } = readHost(dir);
  const { team } = await contact(base, "service");
  check(team.id === config.team, "wrong_team");
  const inspect = () => contact(base, "hostSnapshots", undefined, config);
  const current = await inspect();
  const { project, snapshotRevision } = current;
  const label = name => hasTeamCredential(name) ? "[redacted]" : name;
  const summary = (status, inventory) => ({
    status, server: base, team: label(team.name), project: label(project.name), device: label(project.device),
    id: project.id, projectRevision: project.revision, snapshotRevision: inventory.snapshotRevision,
    files: inventory.files.map(({ name, bytes }) => ({ name: label(name), bytes })),
  });
  if (!clear && !share.length) return summary("listed", current);
  const read = () => clear ? [] : collect(root, share, folder);
  const files = read();
  const desired = files.map(snapshotInfo);
  const changes = snapshotChanges(current.files, desired);
  if (!changes.changed) return summary("unchanged", current);

  // A non-interactive approval is tied to this exact before/after image.
  // A new file, content edit, different server or concurrent publisher
  // requires the operator to review the changes again.
  const fingerprints = desired.map(file => [file.name, file.sha256]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const plan = {
    ...summary("preview", { snapshotRevision, files: desired }),
    added: changes.added, updated: changes.updated, removed: changes.removed.map(label), kept: changes.kept,
    confirmation: digest(JSON.stringify([base, team.id, project.id, project.revision, snapshotRevision, fingerprints])),
  };
  if (checkOnly) return plan;
  check(typeof confirm === "function" && await confirm(plan), "not_confirmed");
  const latest = readHost(folder);
  check(latest.base === base && latest.config.key === config.key && latest.config.project === config.project, "invalid_host");
  verifySelection(files, read);
  const matches = result => result.project.revision === project.revision && !snapshotChanges(result.files, desired).changed;
  try {
    const result = await contact(base, "publishSnapshots", { projectRevision: project.revision, snapshotRevision, files }, config);
    check(matches(result) && result.snapshotRevision !== snapshotRevision, "invalid_host");
    return summary(result.changed ? "updated" : "unchanged", result);
  } catch (error) {
    if (error instanceof TeamError && ["bad_key", "conflict", "private_content", "slow_down", "forbidden"].includes(error.code)) throw error;
    // Verify the postcondition after a lost receipt. Never blind-write over
    // a newer selection, even if the first response was malformed.
    try {
      const saved = await inspect();
      if (saved.snapshotRevision !== snapshotRevision && matches(saved)) return summary("confirmed", saved);
    } catch { /* The operator must inspect again on a healthy connection. */ }
    throw new TeamError("snapshot_uncertain");
  }
}

function startHost({ dir, model, log = () => {}, execute, onStop = () => {} }) {
  const { folder, config, base } = readHost(dir);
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

module.exports = { startHost, checkHost, enrollHost, resumeEnrollment, updateSnapshots, readPrivate, collect, samePath };
