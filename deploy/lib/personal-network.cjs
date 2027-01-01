"use strict";
const path = require("node:path");
const { privateInterfaces, privateAddress, validateAccess, viewerAddress, usesPinnedViewer } = require("../../relay/access");
const { withStoppedRelay, changeJson } = require("./personal-move.cjs");
const { saveChanges } = require("./local-config.cjs");
const { readPair, readPairSnapshot, validateEnvironment, effectiveNetwork, pairingIssue } = require("./personal-config.cjs");
const { parseEnv } = require("./attach-env.cjs");

/** @import {Document, LocalOptions, RelayConfig, Variables} from "./personal-config.cjs" */
/**
 * @typedef {typeof import("node:os").networkInterfaces} Interfaces
 * @typedef {{access: "local"} | {access: "lan", address: string} | {localPort: number, viewerPort: number}} NetworkOption
 */

/** @param {LocalOptions & {profile: Document | null}} options */
async function showStatus({ root, profileFile, env, write, profile }) {
  const { inspectAttachWindow, resolveAttachFile } = require("./attach-env.cjs");
  const { autoAttachEnabled } = require("./personal-config.cjs");
  const { inspectRelay, conflictMessage } = require("../../relay/readiness");
  const pair = readPair(root, { requireIdentity: true });
  if (!pair) throw new Error("No installation found. Run npm run personal first.");
  validateEnvironment(root, profileFile, env, pair);
  const { vars } = pair;
  const config = effectiveNetwork(pair.config, env);
  validateAccess(config);
  const issue = pairingIssue(root, config, vars, env);
  const { pauseHint, liveOwner } = require("./window-control.cjs");
  const stateFile = resolveAttachFile(path.join(root, ".env"), env);
  const owner = liveOwner(stateFile);
  const hint = pauseHint(stateFile, vars.PI_REMOTE_DEVICE_ID);
  const window = inspectAttachWindow(stateFile);
  if (window.running && (window.state.deviceId !== vars.PI_REMOTE_DEVICE_ID || window.state.relay !== vars.PI_REMOTE_RELAY)) {
    throw new Error("Another device or server is using this Pi profile. Verify PI_CODING_AGENT_DIR before starting Pi.");
  }
  const result = await inspectRelay(config, { root });
  if (result.state === "conflict") throw new Error(conflictMessage(config, result));
  const next = hint || (autoAttachEnabled(profile, vars, env) ? "Run pi in your project." :
    "Start node deploy/attach.cjs before starting Pi.");
  if (result.state === "offline") {
    if (window.running || owner) throw new Error("The attach window is starting or restarting. Check again shortly.");
    if (issue) throw new Error("Stopped. Both ports are idle. " + issue);
    write("Stopped. Both ports are idle. " + next);
    return result;
  }
  write("Verified the same relay on device port " + config.localPort + " and viewer port " + config.viewerPort + ".");
  if (issue) throw new Error(issue);
  write(window.running ? "The attach window is open." : "The attach window is closed. " + next);
  if (!result.webReady) throw new Error("The relay is running but the web app is incomplete. Run npm run personal to repair it.");
  write("Web app available at http://127.0.0.1:" + config.viewerPort + "/");
  if (usesPinnedViewer(config) && privateAddress(config.personalAccess) && !result.lanReady) {
    throw new Error("LAN listener unavailable. Stop the relay, check the selected address and port, then run npm run personal -- --lan.");
  }
  reportNetwork(config, write);
  return result;
}

/** @param {string} [arg] @returns {NetworkOption | null} */
function networkOption(arg) {
  if (!arg) return null;
  if (arg === "--local-only") return { access: "local" };
  if (arg === "--lan" || arg.startsWith("--lan=")) {
    const address = arg.slice("--lan=".length);
    if (arg !== "--lan" && !privateAddress(address)) throw new Error("Use --lan or --lan=<private IPv4 address>.");
    return { access: "lan", address };
  }
  if (!arg.startsWith("--ports=")) return null;
  const ports = /^--ports=([1-9]\d{0,4}),([1-9]\d{0,4})$/.exec(arg);
  if (!ports || ports[1] === ports[2] || Math.max(+ports[1], +ports[2]) > 65535) {
    throw new Error("Use --ports=<device>,<viewer> with two different ports between 1 and 65535.");
  }
  return { localPort: +ports[1], viewerPort: +ports[2] };
}

/** @param {string} address @param {Interfaces} [getInterfaces] */
function chooseLan(address, getInterfaces) {
  const candidates = privateInterfaces(getInterfaces);
  if (address && candidates.some(item => item.address === address)) return address;
  const automatic = candidates.filter(item => !item.virtual);
  if (!address && automatic.length === 1) return automatic[0].address;
  if (!candidates.length) throw new Error("No private IPv4 address found. Connect to trusted Wi-Fi or Ethernet and try again.");
  throw new Error("Choose your trusted network with --lan=<address>. Available private addresses include " +
    candidates.map(item => item.address).join(", ") + ".");
}

/** @param {RelayConfig} config @param {LocalOptions["write"]} write @param {Interfaces} [getInterfaces] */
function reportNetwork(config, write, getInterfaces) {
  if (config.localHost !== "127.0.0.1" || config.viewerHost !== "127.0.0.1") {
    write("Existing network settings may allow other computers. To limit access, stop the relay and run npm run personal -- --local-only.");
  } else if (config.lanPolicy === "private-subnet") {
    write("This computer only. The explicit loopback listener takes precedence over private-subnet. Use --lan for one trusted LAN address.");
  } else if (usesPinnedViewer(config) && privateAddress(config.personalAccess)) {
    if (!viewerAddress(config, getInterfaces)) {
      write("Selected LAN address is unavailable. Local use remains available. Stop the relay and rerun npm run personal -- --lan to choose a new address.");
    } else {
      write("Phone address when running on this trusted network is http://" + config.personalAccess + ":" + config.viewerPort + "/.");
      write("LAN uses plain HTTP. To close LAN access, run npm run personal -- --local-only.");
      if (config.allowRemoteBash !== false || config.allowRemoteShell !== false) {
        write("Anyone with viewerToken can run commands on this computer. To prevent this, set allowRemoteBash and allowRemoteShell to false in relay/config.json and restart the relay.");
      }
    }
  } else {
    write("This computer only. For a trusted private network, stop the relay and run npm run personal -- --lan.");
  }
  if (config.publicUrl) write("A separate public URL is configured. Stop any tunnels or proxies separately.");
}

// The server ports and the device target must change together. Existing
// quoting, comments, keys and line endings belong to the user.
/** @param {string} text @param {RelayConfig} config */
function portText(text, config) {
  /** @type {Variables} */
  const next = {
    PI_REMOTE_RELAY: "ws://127.0.0.1:" + config.localPort,
    PI_REMOTE_LOCAL_PORT: String(config.localPort),
    PI_REMOTE_VIEWER_PORT: String(config.viewerPort),
  };
  return text.replace(/^([\uFEFF \t]*(PI_REMOTE_(?:RELAY|LOCAL_PORT|VIEWER_PORT))[ \t]*=[ \t]*)([^\r\n]*)/gm,
    (line, start, key, previous) => {
      const value = previous.trimEnd();
      if (!value) return line;
      const q = /^(['"]).*\1$/.test(value) ? value[0] : "";
      return start + q + next[key] + q + previous.slice(value.length);
    });
}

/** @param {LocalOptions & {network: NetworkOption, getInterfaces?: Interfaces}} options */
function setNetwork({ root, profileFile, env, write, network, getInterfaces }) {
  const snapshot = readPairSnapshot(root, { requireIdentity: true });
  if (!snapshot) throw new Error("Run npm run personal before changing network access.");
  const { files, prior, pair: { config } } = snapshot;
  const oldAddress = config.personalAccess;
  const originalLocal = config.localHost === "127.0.0.1" && config.viewerHost === "127.0.0.1";
  const updates = "access" in network ? {
    localHost: "127.0.0.1", viewerHost: "127.0.0.1",
    personalAccess: network.access === "lan" ? chooseLan(network.address, getInterfaces) : "local",
    ...(config.lanPolicy ? { lanPolicy: network.access === "lan" ? "pinned" : "off" } : {}),
  } : network;
  const nextConfig = { ...config, ...updates };
  const text = prior[1].toString("utf8");
  const nextText = "localPort" in network ? portText(text, nextConfig) : text;
  const vars = parseEnv(nextText);
  if (vars.PI_REMOTE_RELAY !== "ws://127.0.0.1:" + nextConfig.localPort) throw new Error("Check PI_REMOTE_RELAY in .env before changing ports.");
  const effective = effectiveNetwork(nextConfig, env, getInterfaces);
  if ("access" in network && network.access === "lan" && !usesPinnedViewer(effective)) {
    throw new Error("PI_REMOTE_LAN_POLICY overrides the selected LAN address. Check that override before changing access.");
  }
  validateAccess(effective);
  validateEnvironment(root, profileFile, env, { config: nextConfig, vars });
  const next = [changeJson(prior[0], updates), nextText];
  if (!prior.every((file, i) => file.equals(Buffer.from(next[i])))) {
    const save = () => saveChanges(path.join(root, ".pi-remote-setup.pending"), files, prior, next);
    if ("access" in network && network.access === "local" && originalLocal && privateAddress(oldAddress)) {
      save();
      write("LAN access withdrawn. The running personal relay closes its LAN connections within a few seconds. Stop separate tunnels and proxies independently.");
    } else {
      withStoppedRelay(root, env, config, save);
      write("Saved. Restart Pi or start the relay again to use the updated settings.");
    }
  } else write("Network settings are unchanged.");
  write("Local viewer address is http://127.0.0.1:" + nextConfig.viewerPort + "/.");
  reportNetwork(effective, write, getInterfaces);
}

module.exports = { networkOption, reportNetwork, setNetwork, showStatus };
