"use strict";
// Ownership of Pi processes launched by this profile. There is no polling
// scan. Recovery runs on attach startup and when listing maintenance targets.
const { setImmediate: yieldToIO } = require("node:timers/promises");
const fs = require("node:fs");
const path = require("node:path");
const { readSessionHeader } = require("./attach-launch.cjs");
const history = require("./session-folders.cjs");
const { processActive, processIdentity } = require("../../relay/dirLock");
const { exitCodeDir, normalizeDir, pidFilePath, readPidFile, removeExitCode, removeQuiet, writeStopSignalFile } = require("./attach-env.cjs");

/** Distinguish the installed first-party extension from a custom entry
 * point. Check just the generated header after each upgrade or rollback. */
function isLegacyExtension(file) {
  let fd;
  try {
    if (!fs.statSync(file).isFile()) return false;
    fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(384);
    const header = buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
    return header.startsWith("// AUTO-GENERATED from extension/src/") &&
      !header.includes("// Pi-Remote supports session.launch");
  } catch { return false; }
  finally { if (fd != null) fs.closeSync(fd); }
}

function sameOwner(left, right) {
  return !!left && !!right && left.pid === right.pid && left.ppid === right.ppid &&
    left.startedAt === right.startedAt && left.instance === right.instance && left.birth === right.birth;
}

/** The launch ID identifies only the first room. After a session change,
 * follow the exact worker recorded at launch. Neither a sibling in the same
 * folder nor a room ID alone is sufficient to reassign a process. */
function matchManagedRooms(controller, online) {
  const byInstance = new Map();
  for (const room of online) {
    if (room.id && room.hostInstance) {
      byInstance.set(room.hostInstance, byInstance.has(room.hostInstance) ? null : room);
    }
  }
  const matches = new Map();
  if (!byInstance.size) return matches;
  const match = claim => {
    if (!claim?.pidFile) return null;
    let record = claim.process || readPidFile(claim.pidFile);
    if (!record?.instance) return null;
    const room = byInstance.get(record.instance);
    if (!room) return null;
    if (claim.process && claim.sessionId !== room.id) {
      record = readPidFile(claim.pidFile);
      if (!sameOwner(claim.process, record)) return null;
    }
    if ((record.managed && (record.deviceId !== controller.deviceId || record.sessionId !== room.id)) ||
        (claim.runnerPid && record.ppid !== claim.runnerPid) ||
        normalizeDir(room.cwd, controller.platform) !== normalizeDir(record.cwd, controller.platform) ||
        (claim.cwd && normalizeDir(room.cwd, controller.platform) !== normalizeDir(claim.cwd, controller.platform))) return null;
    return { record, room };
  };
  const bind = (claim, { record, room }) => {
    claim.process = record;
    claim.sessionId = claim.roomId = String(room.id);
    matches.set(claim, room);
  };
  const sessions = controller.spawnedBySession;
  for (const [oldId, claim] of [...sessions]) {
    const result = match(claim);
    if (!result) continue;
    const id = String(result.room.id);
    if (id !== oldId) {
      if (sessions.has(id)) continue;
      sessions.delete(oldId);
      sessions.set(id, claim);
    }
    bind(claim, result);
  }
  for (const claim of controller.spawnedByCwd.values()) {
    const result = match(claim);
    if (result) bind(claim, result);
  }
  return matches;
}

// A hard exit can leave a .pid behind. A detached wrapper can finish
// after its original attach parent and leave an exit code. Neither record
// is a timeout on a running Pi. Keep a day of recent local diagnostics.
const TRACE_AGE = 24 * 60 * 60 * 1000;
const TRACE_FILE = /^((?:hidden|term|win)-[0-9a-z]{8,12}-[a-f0-9]{6}|pi-[A-Za-z0-9_-]{1,32}-[0-9a-z]{8,12}[a-f0-9]{4})-[a-f0-9]{12}\.(pid|code)$/;
const stillSame = (a, b) => a?.isFile() && b?.isFile() && a.dev === b.dev && a.ino === b.ino &&
  a.size === b.size && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
const owned = info => info?.isFile() && info.nlink === 1 && (!process.getuid || info.uid === process.getuid());

function clearDeadLaunch(controller, file, cutoff) {
  const inspect = file => fs.lstatSync(file, { throwIfNoEntry: false });
  const codeFile = file.slice(0, -4) + ".code";
  const pidInfo = inspect(file);
  const codeInfo = inspect(codeFile);
  // Keep a group intact if another component is still working with it.
  if (inspect(file + ".stop")) return;
  if (pidInfo) {
    if (!owned(pidInfo) || pidInfo.mtimeMs > cutoff) return;
    const record = readPidFile(file);
    if (!record?.managed || !record.instance || !record.sessionId || record.deviceId !== controller.deviceId ||
        !record.startedAt || record.startedAt > cutoff || processActive(record.pid) ||
        (record.ppid && processActive(record.ppid))) return;
  }
  if (codeInfo) {
    if (!owned(codeInfo) || codeInfo.mtimeMs > cutoff || codeInfo.size > 12 ||
        !/^\d{1,3}\r?\n?$/.test(fs.readFileSync(codeFile, "utf8"))) return;
    if (!stillSame(codeInfo, inspect(codeFile))) return;
  }
  if (pidInfo ? !stillSame(pidInfo, inspect(file)) : inspect(file)) return;
  if (codeInfo) fs.unlinkSync(codeFile);
  if (pidInfo) fs.unlinkSync(file);
}

async function cleanWorkerFiles(controller, dir, files, parent) {
  const cutoff = Date.now() - TRACE_AGE;
  const seen = new Set();
  let until = 0;
  for (let i = 0; i < files.length; i++) {
    if (i % 24 === 0 || performance.now() >= until) {
      await yieldToIO();
      if (controller.closing) return;
      const current = fs.lstatSync(dir);
      if (!current.isDirectory() || current.dev !== parent.dev || current.ino !== parent.ino) return;
      until = performance.now() + 4;
    }
    const name = files[i];
    const match = TRACE_FILE.exec(name);
    if (!match || seen.has(match[1])) continue;
    const file = pidFilePath(match[1], controller.exitHome, controller.childEnv);
    if (path.basename(file) !== name.replace(/\.code$/, ".pid")) continue;
    seen.add(match[1]);
    try { clearDeadLaunch(controller, file, cutoff); } catch { /* Changed or inaccessible. */ }
  }
}

function workerFiles(controller, dir, beforeLaunch) {
  const parent = fs.lstatSync(dir);
  if (!parent.isDirectory()) return [];
  const now = performance.now();
  const previous = controller.workerScan;
  // Both the diagnostics and the operations panel request a count when
  // opened. An atomic marker replacement changes the directory timestamp.
  if (!beforeLaunch && previous && now - previous.at < 1000 && previous.ino === parent.ino &&
      previous.changed === parent.ctimeMs && previous.rooms.deref() === controller.onlineRooms) return [];
  const files = fs.readdirSync(dir);
  controller.workerScan = { at: now, ino: parent.ino, changed: parent.ctimeMs, rooms: new WeakRef(controller.onlineRooms) };
  if (files.length && !controller.workerCleanup && (controller.lastWorkerCleanup == null || now - controller.lastWorkerCleanup >= 3600000)) {
    controller.lastWorkerCleanup = now;
    controller.workerCleanup = cleanWorkerFiles(controller, dir, files, parent)
      .catch(() => {}).finally(() => { controller.workerCleanup = null; });
  }
  return files;
}

/** Never promote an ordinary terminal or a different device's worker to
 * a restart target. Joining a relay alone is not proof of local ownership. */
function recoverHiddenProcesses(controller, beforeLaunch) {
  if (!controller.deviceId) return [];
  const dir = exitCodeDir(controller.exitHome, controller.childEnv);
  let files;
  try { files = workerFiles(controller, dir, beforeLaunch); }
  catch (error) { return beforeLaunch && error.code !== "ENOENT" ? null : []; }
  const live = new Map(controller.onlineRooms.filter(r => r.hostInstance).map(r => [r.hostInstance, r]));
  const found = [];
  for (const name of files) {
    if (!/^hidden-[0-9a-z]+-[a-f0-9]{6}-[a-f0-9]{12}\.pid$/.test(name)) continue;
    const file = path.join(dir, name);
    let unavailable = false;
    const record = readPidFile(file, () => { unavailable = true; });
    if (unavailable) {
      controller.workerScan = null;
      if (beforeLaunch) return null;
    }
    if (!record?.managed || !record.instance || !record.sessionId || !record.ppid ||
        record.deviceId !== controller.deviceId || !record.cwd) continue;
    const room = live.get(record.instance);
    if (room && (record.sessionId !== room.id ||
        normalizeDir(room.cwd, controller.platform) !== normalizeDir(record.cwd, controller.platform))) continue;
    // On Linux the OS start ticks also work when reattaching before the
    // room. On other platforms wait for this exact extension to reconnect.
    if ((!record.birth && !room) || !processActive(record.pid, record.birth)) continue;
    if (record.birth && processIdentity(record.pid)?.birth !== record.birth) continue;
    if (!controller.launchAllowed(record.cwd)) continue;
    found.push({ file, record, room });
  }
  return found;
}

// A session can move while the relay is offline. Only a verified local
// launch can move an existing claim. Never displace another live worker.
function recoverManagedPi(controller, { beforeLaunch = false } = {}) {
  const found = recoverHiddenProcesses(controller, beforeLaunch);
  if (!found) return false;
  if (!found.length) return true;
  const sessions = controller.spawnedBySession;
  const existing = new Map();
  for (const claim of controller.spawnedByCwd.values()) {
    if (claim?.pidFile) existing.set(claim.pidFile, { claim });
  }
  for (const [key, claim] of sessions) {
    if (claim?.pidFile) existing.set(claim.pidFile, { claim, key });
  }
  for (const { file, record, room } of found) {
    const key = normalizeDir(record.cwd, controller.platform);
    if (!key) continue;
    const prior = existing.get(file);
    const claim = prior?.claim;
    if (claim && (!claim.hidden || claim.runnerPid !== record.ppid ||
        normalizeDir(claim.cwd, controller.platform) !== key ||
        (claim.process && !sameOwner(claim.process, record)))) continue;
    const other = sessions.get(record.sessionId);
    if (other && other !== claim) {
      if (!other.hidden || controller.claimAlive(other)) continue;
      sessions.delete(record.sessionId);
    }
    if (claim) {
      if (prior.key && prior.key !== record.sessionId) {
        sessions.delete(prior.key);
        sessions.set(record.sessionId, claim);
      }
      claim.process = record;
      claim.sessionId = record.sessionId;
      claim.roomId = room?.id || null;
      continue;
    }
    sessions.set(record.sessionId, {
      at: record.startedAt, hidden: true, adopted: true, source: "remote",
      cwd: record.cwd, pidFile: file, runnerPid: record.ppid, process: record,
      roomId: room?.id || null, sessionId: record.sessionId,
    });
  }
  return true;
}

const uncertain = () => ({
  ok: false,
  error: "The Pi process could not be verified. Check the session on the computer before restarting.",
});

function matchesTarget(controller, target, info) {
  return !!info && (!target.process || sameOwner(target.process, info)) &&
    (!info.deviceId || info.deviceId === controller.deviceId) &&
    (!info.managed || !!info.sessionId && info.sessionId === (target.sessionId || target.roomId)) &&
    (!target.hostInstance || info.instance === target.hostInstance);
}

// Reuse the complete directory scan used before a destructive change.
// Failure to read a saved session must not silently start a blank one.
function restartSession(controller, id, expected) {
  const failed = {
    ok: false, code: "session_switched",
    error: "Could not verify the session file. Check the Pi history folder on the computer before restarting.",
  };
  const key = normalizeDir(expected.cwd, controller.platform);
  if (!id || !key || (expected.source !== "cli" && !controller.launchAllowed(expected.cwd))) return failed;
  try {
    const openedFile = expected.sessionFile;
    const scope = history.folders(controller, expected.cwd, openedFile);
    const lookup = history.locate(scope, id, null, expected.emptySession);
    if (!lookup.ok || (expected.path && lookup.file !== expected.path)) return failed;
    if (openedFile) {
      // The same session ID can survive in a backup. Moving the original
      // must not redirect either side of restart to a different copy.
      const original = fs.lstatSync(openedFile, { throwIfNoEntry: false });
      if (original ? !original.isFile() || fs.realpathSync.native(openedFile) !== lookup.file : !!lookup.file) return failed;
    }
    const resume = { ok: true, cwd: expected.cwd, source: expected.source, ...(openedFile ? { sessionFile: openedFile } : {}) };
    if (!lookup.file) {
      if (!expected.emptySession || !/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,198}[A-Za-z0-9])?$/.test(id)) return failed;
      return { ...resume, emptySession: true };
    }
    const header = readSessionHeader(lookup.file);
    if (header?.type !== "session" || header.id !== id || !header.cwd ||
        key !== normalizeDir(header.cwd, controller.platform)) return failed;
    return { ...resume, path: lookup.file };
  } catch { return failed; }
}

function checkRestart(controller, target) {
  if (!target.process?.managed) return { ok: true };
  const info = readPidFile(target.pidFile);
  if (!matchesTarget(controller, target, info) || !info.managed ||
      normalizeDir(info.cwd, controller.platform) !== normalizeDir(target.cwd, controller.platform)) return uncertain();
  const resume = restartSession(controller, target.sessionId, {
    cwd: target.cwd, source: target.source, sessionFile: info.sessionFile, emptySession: info.emptySession,
  });
  return resume.ok ? { ok: true, resume } : resume;
}

/** A user can add a shell or another Pi after a tmux session starts.
 * Never signal that pane or tear down an entire shared session. */
async function stopTmuxProcess(controller, target) {
  const session = target.tmuxSession;
  const panes = controller.tmuxPanePids(session);
  const shared = () => ({ ok: false, error: "The tmux session has other panes. Restart Pi manually in its own pane." });
  if (panes.length !== 1) return panes.length ? shared() : uncertain();
  const leader = panes[0];
  const samePane = () => {
    const current = controller.tmuxPanePids(session);
    return current.length === 1 && current[0] === leader;
  };
  const verified = () => {
    if (!target.pidFile) return true; // Older tmux launchers only tracked the session.
    const info = readPidFile(target.pidFile);
    return matchesTarget(controller, target, info) && (info.ppid === leader || info.pid === leader) &&
      processActive(info.pid, info.birth);
  };
  const reap = () => {
    if (samePane()) controller.tmuxRun(["kill-session", "-t", "=" + session]);
    if (controller.exitHome) removeExitCode(session, controller.exitHome, controller.childEnv);
    if (target.pidFile && matchesTarget(controller, target, readPidFile(target.pidFile))) removeQuiet(target.pidFile);
    return { ok: true };
  };
  if (!verified()) return uncertain();
  controller.signalProcessTree(leader, "SIGTERM");
  const deadline = Date.now() + controller.opsStopGraceMs;
  while (Date.now() < deadline) {
    if (!controller.tmuxAlive(session)) return reap();
    await controller.opsDelayImpl(200);
  }
  if (!controller.tmuxAlive(session)) return reap();
  if (!samePane()) return shared();
  if (!verified()) return uncertain();
  controller.signalProcessTree(leader, "SIGKILL");
  await controller.opsDelayImpl(200);
  return controller.tmuxAlive(session) ? { ok: false, error: "pi did not exit after SIGKILL" } : reap();
}

/** The cooperative stop path works on all platforms. Only escalate when
 * the process still has the same marker and a matching OS start time or
 * active instance. A PID alone can refer to an entirely different program. */
async function stopWindowProcess(controller, target) {
  if (!target.pidFile) return { ok: false, error: "pi was launched in a separate window (Terminal/console) that attach cannot signal" };
  const file = target.pidFile;
  const info = readPidFile(file);
  if (!matchesTarget(controller, target, info)) return uncertain();
  const identity = controller.opsProcessIdentity || processIdentity;
  const signal = controller.opsKillProcess || process.kill;
  const live = () => {
    try { signal(info.pid, 0); }
    catch (e) { return e?.code !== "ESRCH"; }
    const current = identity(info.pid);
    return !current?.stopped && !(current?.birth && info.birth && current.birth !== info.birth);
  };
  const owns = () => {
    const current = readPidFile(file);
    return sameOwner(current, info) && current.sessionId === info.sessionId;
  };
  const authorized = () => {
    if (!owns()) return false;
    if (info.birth) return identity(info.pid)?.birth === info.birth;
    return !!info.instance && (controller.onlineRooms || []).some(room =>
      room.online && room.hostInstance === info.instance && (!target.roomId || room.id === target.roomId));
  };
  const clean = () => {
    if (owns()) removeQuiet(file);
    const stop = file + ".stop";
    const request = readPidFile(stop);
    if (request && request.pid === info.pid && request.instance === info.instance && request.birth === info.birth) removeQuiet(stop);
    return { ok: true };
  };
  if (!live()) return clean();
  if (!owns() || (info.birth && !authorized())) return uncertain();
  if (!writeStopSignalFile(file, info.pid, info)) return uncertain();
  if (controller.platform !== "win32" && authorized()) {
    try { signal(info.pid, "SIGTERM"); } catch {}
  }
  const deadline = Date.now() + controller.opsStopGraceMs;
  while (Date.now() < deadline) {
    if (!live()) return clean();
    await controller.opsDelayImpl(200);
  }
  if (!live()) return clean();
  if (!authorized()) return uncertain();
  if (controller.platform === "win32" && !controller.opsKillProcess) {
    try {
      controller.spawnSyncImpl("taskkill", ["/PID", String(info.pid), "/T", "/F"], {
        encoding: "utf8", windowsHide: true, timeout: 5000,
      });
    } catch {}
  }
  if (live()) {
    if (!authorized()) return uncertain();
    try { signal(info.pid, "SIGKILL"); } catch {}
    await controller.opsDelayImpl(250);
  }
  return live() ? { ok: false, error: "pi did not exit after SIGKILL" } : clean();
}

module.exports = { isLegacyExtension, recoverManagedPi, checkRestart, restartSession, matchManagedRooms, stopTmuxProcess, stopWindowProcess };
