"use strict";

// Offline session operations select a confirmed identity and a specific
// revision. The owner of the open room handles live title edits instead.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { acquireProcessLock } = require("../../relay/dirLock");
const { isSessionFileFrame, isSessionFileData, requestId } = require("./contract.generated.mjs");
const { samePinnedDir } = require("./attach-env.cjs");
const { deleteLikePi, hasTrashCommand, sealAckText } = require("./attach-launch.cjs");
const { stamp } = require("./attach-rows.cjs");
const history = require("./session-folders.cjs");
const library = require("./attach-library.cjs");
const { renameSessionFileAsync, exportSessionFileAsync, forkSessionFileAsync } = require("../session-library.cjs");

const MAX_OPEN = 8;
const EXPORT = "sessions.export";
const DELETE = "sessions.delete";
const RENAME = "sessions.rename";

function failure(code) {
  // Preserve typed errors through the local Pi file parser. None of its
  // exception text, paths or command output goes into a remote response.
  return Object.assign(new Error(code), { code, _structured: true });
}

function current(ctl, op) {
  return ctl.authed && !ctl.closing && ctl.ws === op.socket && ctl.manifestBatch === op.connection &&
    ctl.sessionFiles.get(op.frame.requestId) === op;
}

function running(ctl, id) {
  if (ctl.startingSessionId === id || ctl.onlineRooms.some(room => room.id === id)) return true;
  const active = ctl.spawnedBySession.get(id);
  if (active && ctl.claimAlive(active)) return true;
  for (const claim of ctl.spawnedByCwd.values()) {
    if ((claim.roomId === id || claim.sessionId === id) && ctl.claimAlive(claim)) return true;
  }
  return false;
}

function verify(ctl, op) {
  if (!current(ctl, op)) throw failure("device_offline");
  const { frame } = op;
  const scope = history.folders(ctl);
  const mode = library.contentMode(ctl);
  if (frame.op === EXPORT) {
    if (mode.tag === "locked" || !!mode.key !== !!frame.binding) throw failure("crypto_required");
    if (op.mode && op.mode.tag !== mode.tag) throw failure("key_mismatch");
  }
  const { record, code } = library.authorized(ctl, scope, frame.sessionId, frame.fileRevision, mode);
  if (code) throw failure(code);
  // An external copy may have appeared after the last acknowledged scan.
  // A file hint or a path supplied by the caller never selects the target.
  if (scope.incomplete) throw failure("busy");
  const found = history.locate(scope, frame.sessionId, null);
  if (!found.ok || !found.file || !samePinnedDir(record.file, found.file, ctl.platform)) {
    throw failure("revision_conflict");
  }
  if ((frame.op === RENAME || frame.op === DELETE) && running(ctl, frame.sessionId)) {
    throw failure("session_running");
  }
  if (op.record && op.record.file !== record.file) throw failure("revision_conflict");
  return { record, mode };
}

function lockFile(ctl, record) {
  const dir = path.join(ctl.configAgentDir(), "session-edits");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw failure("session_outside_root");
  const name = createHash("sha256").update(record.file).digest("hex") + ".lock";
  try { return acquireProcessLock(path.join(dir, name)); }
  catch (error) {
    if (error.code === "LOCK_BUSY" || error.code === "EEXIST") throw failure("busy");
    throw error;
  }
}

// Track a receipt for this exact write. A stale scan, a title change to
// a different file, or merely leaving the configured directories is not a
// successful commit. Losing a receipt never causes a second disk operation.
function watchCommit(ctl, op, id, file) {
  op.written = true;
  const wanted = file ? stamp(file) : null;
  if ((file && !wanted) || ctl.sessionCommits.has(id)) throw failure("result_unknown");
  op.commit = { id, file, wanted, record: undefined };
  ctl.sessionCommits.set(id, op.commit);
}

async function confirm(ctl, op) {
  const { commit } = op;
  // A periodic reconciliation may already have observed some or all of
  // the change. Wait for its baseline before starting another scan.
  while (ctl.libraryScan && current(ctl, op) && commit.record === undefined) {
    await ctl.libraryScan.promise;
  }
  if (current(ctl, op) && commit.record === undefined && !ctl.libraryRetryDelay) {
    await library.runScan(ctl, false, null, commit);
  }
  if (!current(ctl, op) || commit.record === undefined) throw failure("result_unknown");
  if (commit.record === null) {
    if (ctl.publishedSessions.has(commit.id)) throw failure("result_unknown");
    return null;
  }
  const item = ctl.publishedSessions.get(commit.id);
  if (!item || item.stamp !== commit.wanted || stamp(item.file) !== commit.wanted ||
      ctl.uncertainSessions.has(commit.id)) throw failure("result_unknown");
  return item.row;
}

async function execute(ctl, op) {
  const { frame } = op;
  const { deviceId, sessionId, fileRevision } = frame;
  const target = { deviceId, sessionId, fileRevision };
  if (ctl.libraryScan) await ctl.libraryScan.promise;
  if (!current(ctl, op)) throw failure("device_offline");
  if (ctl.librarySequence === 1) await library.runScan(ctl, true);
  const { record, mode } = verify(ctl, op);
  op.record = record;
  op.mode = mode;
  const file = record.file;
  if (frame.op !== EXPORT) op.lock = lockFile(ctl, record);
  const options = {
    sessionId, current: () => current(ctl, op), ensureCurrent: () => verify(ctl, op),
    committed: (id, saved) => watchCommit(ctl, op, id, saved),
  };
  switch (frame.op) {
    case EXPORT: {
      const { format, bytes, chars, text } = await exportSessionFileAsync(file, frame.format, options);
      const reply = { ...target, format, bytes, chars };
      if (!mode.key) return { ...reply, text };
      const body = { type: "session.export", ...target, format, binding: frame.binding, text };
      return { ...reply, text: { enc: 1, ct: sealAckText(mode.key, JSON.stringify(body)) } };
    }
    case RENAME: {
      await renameSessionFileAsync(file, frame.name, options);
      const row = await confirm(ctl, op);
      if (!row || row.name !== frame.name) throw failure("result_unknown");
      return { ...target, fileRevision: row.fileRevision, name: row.name };
    }
    case DELETE: {
      const trash = ctl.advertisedTrash || frame.requireTrash || hasTrashCommand(ctl.platform, ctl.env);
      if (trash && !hasTrashCommand(ctl.platform, ctl.env)) throw failure("trash_unavailable");
      verify(ctl, op);
      const result = deleteLikePi(file, ctl.platform, ctl.env, trash);
      if (!result.ok) {
        if (stamp(file) !== record.stamp) throw failure("result_unknown");
        throw failure(trash ? "trash_unavailable" : "internal");
      }
      watchCommit(ctl, op, sessionId, null);
      await confirm(ctl, op);
      return { ...target, method: result.method };
    }
    case "sessions.fork": {
      await forkSessionFileAsync(file, { ...options, entryId: frame.entryId, position: frame.position });
      const row = await confirm(ctl, op);
      if (!row || row.id === sessionId) throw failure("result_unknown");
      const { id, path, cwd, name, updatedAt, messageCount, sizeBytes, parentSession } = row;
      return {
        ...target,
        session: { id, fileRevision: row.fileRevision, clearedAt: 0, path, cwd, name, updatedAt, messageCount, sizeBytes, parentSession },
      };
    }
    default:
      throw failure("bad_args");
  }
}

function release(ctl, op) {
  const { requestId: id, sessionId } = op.frame;
  if (ctl.sessionFiles.get(id) === op) ctl.sessionFiles.delete(id);
  if (ctl.sessionWrites.get(sessionId) === op) ctl.sessionWrites.delete(sessionId);
  if (op.commit && ctl.sessionCommits.get(op.commit.id) === op.commit) ctl.sessionCommits.delete(op.commit.id);
  op.lock?.release();
}

function cancel(ctl, frame) {
  if (frame && frame.deviceId !== ctl.deviceId) return;
  for (const [id, op] of ctl.sessionFiles) {
    if (frame && (frame.requestId !== id || op.frame.op !== EXPORT || ctl.ws !== op.socket)) continue;
    // Keep a disk lock until the operation has reached its finally block.
    // current() prevents any further commit or output on this connection.
    ctl.sessionFiles.delete(id);
  }
}

async function handle(ctl, frame) {
  const { deviceId } = ctl;
  const id = frame.requestId;
  if (!ctl.authed || deviceId !== frame.deviceId || !requestId.is(id) || ctl.sessionFiles.has(id)) return;
  const reply = result => ctl.send({ type: "session_file_result", requestId: id, deviceId, ...result });
  if (!isSessionFileFrame(frame)) { reply({ ok: false, code: "bad_args" }); return; }
  if (ctl.sessionFiles.size >= MAX_OPEN || ctl.sessionWrites.has(frame.sessionId)) {
    reply({ ok: false, code: "busy" });
    return;
  }
  const op = { frame, socket: ctl.ws, connection: ctl.manifestBatch };
  ctl.sessionFiles.set(id, op);
  if (frame.op !== EXPORT) ctl.sessionWrites.set(frame.sessionId, op);
  try {
    await yieldTurn();
    if (!current(ctl, op)) return;
    const data = await execute(ctl, op);
    if (!isSessionFileData(frame.op, data)) throw failure(frame.op === EXPORT ? "payload_too_large" : "result_unknown");
    if (current(ctl, op)) reply({ ok: true, data });
  } catch (err) {
    if (!current(ctl, op)) return;
    const code = op.written ? "result_unknown" : err.code === "session_switched" ? "revision_conflict"
      : err._structured ? err.code : "internal";
    if (code === "revision_conflict" || code === "not_found" || code === "result_unknown") library.schedule(ctl);
    reply({ ok: false, code });
  } finally { release(ctl, op); }
}

module.exports = { handle, cancel };
