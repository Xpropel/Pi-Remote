"use strict";
const os = require("node:os");
const net = require("node:net");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

const ACCESS_FILE = Symbol("personalAccessFile");

function privateAddress(address) {
  return typeof address === "string" && net.isIPv4(address) &&
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address);
}

function privateInterfaces(getInterfaces = os.networkInterfaces) {
  const result = new Map();
  let interfaces;
  try { interfaces = getInterfaces(); } catch { return []; }
  for (const [name, records] of Object.entries(interfaces || {})) {
    const virtual = /^(?:lo\d*$|docker|br-|bridge|veth|virbr|vmnet|vbox|utun|tun|tap|wg|tailscale|wsl|vethernet|awdl|llw)|hyper-v|virtual|vpn/i.test(name);
    for (const record of records || []) {
      if (record?.internal || !privateAddress(record?.address) || ![4, "IPv4"].includes(record.family)) continue;
      const { address } = record;
      if (!result.has(address) || !virtual) result.set(address, { address, virtual });
    }
  }
  return [...result.values()];
}

function validateAccess(config) {
  if (!Object.hasOwn(config, "personalAccess")) return;
  if (config.localHost !== "127.0.0.1" || config.viewerHost !== "127.0.0.1") {
    throw new Error("Personal mode requires localHost and viewerHost to stay on 127.0.0.1. Check relay/config.json and host overrides.");
  }
  if (config.personalAccess !== "local" && !privateAddress(config.personalAccess)) {
    throw new Error("Invalid personalAccess. Run npm run personal -- --local-only or select a private LAN address.");
  }
}

// null means the legacy listener accepts connections on all IPv4 interfaces.
// An empty string means there is no eligible LAN address for a phone.
function viewerAddress(config, getInterfaces = os.networkInterfaces) {
  if (Object.hasOwn(config || {}, "personalAccess")) {
    const addr = config.personalAccess;
    if (!privateAddress(addr)) return "";
    return privateInterfaces(getInterfaces).some(item => item.address === addr) ? addr : "";
  }
  const host = String(config?.viewerHost || "0.0.0.0").trim();
  if (host === "0.0.0.0" || host === "::") return null;
  return privateAddress(host) && privateInterfaces(getInterfaces).some(item => item.address === host) ? host : "";
}

// The standalone QR helper and relay also ship without the attach launcher.
function keeperFile(env = process.env) {
  const file = String(env.PI_REMOTE_ATTACH_FILE || "").trim();
  const raw = String(env.PI_CODING_AGENT_DIR || "").trim();
  const home = os.homedir();
  const dir = file ? path.dirname(path.resolve(file)) : !raw ? path.join(home, ".pi", "agent") :
    raw === "~" ? home : /^~[\\/]/.test(raw) ? path.join(home, raw.slice(2)) :
      /^file:\/\//i.test(raw) ? fileURLToPath(raw) : path.resolve(raw);
  return path.join(dir, "pi-remote-local.json");
}

module.exports = { ACCESS_FILE, privateAddress, privateInterfaces, validateAccess, viewerAddress, keeperFile };
