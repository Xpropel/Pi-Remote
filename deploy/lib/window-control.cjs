"use strict";
// A short-lived autostart lock prevents bursts of spawns. The owner lock
// covers the entire attach lifetime, including startup and relay shutdown.
// A separate control record preserves deliberate offline and expiry choices.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { acquireProcessLock, processActive } = require("../../relay/dirLock");
const { loadConfig, resolveAttachFile, inspectAttachWindow, writeJsonAtomic, removeQuiet } = require("./attach-env.cjs");

const controlPath = file => file + ".control.json";
const ownerPath = file => file + ".owner";
const read = file => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("Unreadable attach control file. Check the Pi profile and file permissions.");
  }
};

function control(file, deviceId) {
  const record = read(controlPath(file));
  if (!record) return null;
  if (record.v !== 1 || !["closed", "paused", "open"].includes(record.mode) || !Number.isSafeInteger(record.at)) {
    throw new Error("Unrecognized attach control setting. Check the Pi profile before resuming.");
  }
  if (record.deviceId && record.deviceId !== deviceId) return null;
  return record;
}

function change(file, deviceId, mode, extra = {}) {
  const value = { v: 1, id: randomUUID(), deviceId, at: Date.now(), mode, ...extra };
  writeJsonAtomic(controlPath(file), value);
  return value;
}

function blocked(record, startedAt) {
  return record && (record.mode === "paused" ||
    (record.mode === "closed" && record.at >= startedAt));
}

function liveOwner(file) {
  const value = read(ownerPath(file));
  return value && processActive(Number(value.pid), value.birth) ? value : null;
}

function releaseLaunchLock(file, env) {
  const id = env.PI_REMOTE_AUTOSTART_ID;
  if (!id) return;
  try {
    const launch = file + ".autostart.lock";
    if (read(launch)?.id === id) removeQuiet(launch);
  } catch {}
}

function claimWindow(file, config, args, env = process.env) {
  const { deviceId } = config;
  const prior = inspectAttachWindow(file);
  const startedAt = Math.round(Date.now() - process.uptime() * 1000);
  const fromPi = Number(env.PI_REMOTE_AUTOSTART_AT);
  const sourceTime = Number.isSafeInteger(fromPi) && fromPi > 0 ? Math.min(fromPi, startedAt) : startedAt;
  if (prior.running) {
    if (args.autoBackground && prior.state.deviceId === deviceId && prior.state.relay === config.relay) return null;
    throw new Error("An attach window is already open for this profile. Check --status or use a separate PI_CODING_AGENT_DIR.");
  }
  if (args.autoBackground && blocked(control(file, deviceId), sourceTime)) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let lock;
  try { lock = acquireProcessLock(ownerPath(file), { deviceId }); }
  catch (error) {
    if (error.code !== "LOCK_BUSY") throw error;
    if (args.autoBackground && liveOwner(file)?.deviceId === deviceId) return null;
    throw new Error("An attach window is already starting or stopping. Check --status before retrying.");
  }
  const release = () => {
    lock.release();
    process.off("exit", release);
  };
  process.once("exit", release);
  try {
    const record = control(file, deviceId);
    if (args.autoBackground && blocked(record, sourceTime)) { release(); return null; }
    if (record && record.mode !== "open") {
      if (record.at > lock.at) { release(); return null; }
      change(file, deviceId, "open");
    }
  } catch (error) { release(); throw error; }
  const stopped = () => {
    try {
      const record = control(file, deviceId);
      if (!record || record.mode === "open") return false;
      return true;
    } catch { return true; }
  };
  function watch(close) {
    let watcher;
    const check = () => { if (stopped()) close(); };
    const timer = setInterval(check, 1500);
    timer.unref();
    try {
      watcher = fs.watch(path.dirname(file), { persistent: false }, (_type, name) => {
        if (!name || String(name) === path.basename(controlPath(file))) check();
      });
      watcher.on("error", () => watcher.close());
    } catch {}
    return () => { clearInterval(timer); watcher?.close(); };
  }
  return { id: lock.id, at: lock.at, birth: lock.birth, release, stopped, watch,
    close() {
      if (!stopped()) change(file, deviceId, "closed");
    },
  };
}

function paused(file, deviceId) {
  return control(file, deviceId)?.mode === "paused";
}

function pauseHint(file, deviceId) {
  const setting = control(file, deviceId);
  if (setting?.mode === "paused") {
    return "Auto-attach paused. Use --resume or /pi-remote online to restore it.";
  }
  if (setting?.mode === "closed") return "Stopped for existing Pi processes. Start a new Pi or use --resume.";
  return "";
}

async function controlWindow(action, envPath, env = process.env, write = console.log) {
  const file = resolveAttachFile(envPath, env);
  const config = loadConfig(envPath, env);
  const info = inspectAttachWindow(file);
  const owner = liveOwner(file);
  const deviceId = config.deviceId;
  if (!deviceId) throw new Error("Check PI_REMOTE_DEVICE_ID and select the matching --env file.");
  if ((owner && owner.deviceId !== deviceId) || (info.running && (info.state.deviceId !== deviceId || info.state.relay !== config.relay))) {
    throw new Error("The active window belongs to another installation. Check --env and PI_CODING_AGENT_DIR.");
  }
  const record = control(file, deviceId);
  if (action === "resume") {
    if (owner || info.running) {
      if (record?.mode === "paused" || record?.mode === "closed") throw new Error("The previous window is still closing. Retry --resume in a moment.");
      write("The attach window is already active.");
      return 0;
    }
    change(file, deviceId, "open");
    write("Auto-attach may resume. Start Pi if it is closed. In manual mode start node deploy/attach.cjs.");
    return 0;
  }
  if (info.running && (!owner || owner.id !== info.state.windowId)) {
    throw new Error("Cannot verify the running window. Close the original attach terminal or stop the older service from its own launcher.");
  }
  const pause = action === "pause" || record?.mode === "paused";
  change(file, deviceId, pause ? "paused" : "closed");
  if (owner) {
    const deadline = Date.now() + 10000;
    while (liveOwner(file)?.id === owner.id) {
      if (Date.now() >= deadline) throw new Error("Stop requested. The window has not finished closing. Check --status.");
      await new Promise(resolve => setTimeout(resolve, 60));
    }
  }
  if (info.stale && !liveOwner(file) && inspectAttachWindow(file).stale) removeQuiet(file);
  write(pause ? "Auto-attach paused until --resume or /pi-remote online." :
    owner ? "Stopped. A new Pi launch or --resume can open another window." : "Pi-Remote attach is not running.");
  return 0;
}

module.exports = { claimWindow, releaseLaunchLock, controlWindow, pauseHint, paused, liveOwner };
