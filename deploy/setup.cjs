/**
 * Generate a local .env from .env.example (read by deploy/start-pi.cmd on Windows and deploy/start-pi.sh on macOS / Linux):
 * the relay URL comes from the command-line argument; the local token comes from PI_REMOTE_LOCAL_TOKEN or relay/config.json.
 * Optional PI_REMOTE_BROWSE_ROOTS (browse roots) and PI_REMOTE_LIBRARY_RESCAN_MS (rescan interval)
 * exist only as commented templates -- add a line manually in .env when needed (setup does not overwrite an existing .env).
 * (Empty default means it must be given explicitly; the repo embeds no credentials.) PI_REMOTE_PROJECTS defaults to this repo root if empty.
 * Usage: node deploy/setup.cjs [relay-url]
 *   Example: node deploy/setup.cjs ws://<your-relay-host>:7001
 * Note: the relay has no built-in default token (defaults to empty string and exits if missing); supply secrets via env vars or
 * /etc/pi-remote.env. No credentials are stored in this repository.
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const { recoverSetup, savePair } = require("./lib/local-config.cjs");
const ROOT = path.resolve(__dirname, "..");
const examplePath = path.join(ROOT, ".env.example");
const envPath = path.join(ROOT, ".env");

/* Legacy flow (generate .env from template) kept inside legacyMain so requiring this file has no side effects
 * (unit tests import the --local pure functions below; direct execution dispatches through main). Body kept unindented as before. */
function legacyMain() {
const relayCfgPath = path.join(ROOT, "relay", "config.json");
let localToken = process.env.PI_REMOTE_LOCAL_TOKEN || "";
if (fs.existsSync(relayCfgPath)) {
  // Existing config present: prefer it for upgrade compatibility.
  try {
    const relayCfg = JSON.parse(fs.readFileSync(relayCfgPath, "utf8"));
    if (relayCfg.localToken) localToken = relayCfg.localToken;
  } catch (configReadError) {
    console.error("Failed to parse relay/config.json (ignoring, using default token):", configReadError.message);
  }
}

const argv = process.argv.slice(2);
const force = argv.includes("--force");
const relayUrl = argv.find((arg) => !arg.startsWith("--")) || undefined;

// .env holds device ID, device token, project allowlist, and launcher settings; overwriting from the template would wipe them silently.
// Allow only when .env is absent or --force is passed; edit the single line directly to change the relay URL.
if (fs.existsSync(envPath) && !force) {
  console.error(envPath + " already exists; refusing to overwrite it from the template.");
  console.error("  To change only the relay URL: edit PI_REMOTE_RELAY=... in .env directly");
  console.error("  To rebuild from the template (loses device ID/token/allowlist): pass --force");
  process.exit(1);
}
let text = fs.readFileSync(examplePath, "utf8").replace(/^\uFEFF/, "");
const relayLine = `PI_REMOTE_RELAY=${relayUrl || extractUrl(text) || "ws://127.0.0.1:7001"}`;
// Functional replacement so sequences like $& or $1 in a token are not interpreted as replacement patterns.
text = text.replace(/^PI_REMOTE_RELAY=.*$/m, () => relayLine);
text = text.replace(/^PI_REMOTE_TOKEN=.*$/m, () => `PI_REMOTE_TOKEN=${localToken}`);
text = withDefaultProject(text, ROOT);

// .env holds the local/device token: create with owner-only read/write (0600). Existing files keep their content,
// but permissions must be tightened; warn explicitly if chmod fails instead of silently leaving tokens readable by others.
fs.writeFileSync(envPath, text, { encoding: "utf8", mode: 0o600 });
try {
  fs.chmodSync(envPath, 0o600);
} catch (chmodError) {
  console.error("Warning: failed to tighten permissions on " + envPath + " to 0600 (contains tokens): " + (chmodError && chmodError.message ? chmodError.message : chmodError));
  console.error("  Run manually: chmod 600 " + envPath);
}
console.log(".env created:");
console.log("  PI_REMOTE_RELAY =", (text.match(/^PI_REMOTE_RELAY=(.*)$/m) || [])[1]);
console.log("  PI_REMOTE_PROJECTS =", (text.match(/^PI_REMOTE_PROJECTS=(.*)$/m) || [])[1]);
console.log("  PI_REMOTE_BROWSE_ROOTS = unset (defaults to browsing home dir; set to off to disable or semicolon-separated dirs to allow)");
console.log("  PI_REMOTE_LIBRARY_RESCAN_MS = unset (default 30000ms, minimum 5000)");
// Never echo the token value: terminal output gets pasted into screenshots and issues. Report only whether it is set.
if (localToken) {
  console.log("  PI_REMOTE_TOKEN = set (" + localToken.length + " chars, value not printed)");
} else {
  console.log("  PI_REMOTE_TOKEN = empty. Run PI_REMOTE_LOCAL_TOKEN=xxx node deploy/setup.cjs <relay-url> or edit .env manually");
}
if (process.platform === "win32") {
  console.log("Next: node deploy\\attach.cjs --init to generate a device ID; start pi with deploy\\start-pi.cmd");
} else {
  console.log("Next: deploy/attach.sh --init to generate a device ID; start pi with deploy/start-pi.sh");
}

function extractUrl(text) {
  const match = text.match(/^PI_REMOTE_RELAY=(.*)$/m);
  return match ? match[1].trim() : "";
}
} /* end legacyMain */

/* ---------------- --local: one-shot serverless-mode init (design section 2.3) ----------------
 * Generates both files at once: relay/config.json (three tokens for the local relay) + device .env (pointing at ws://127.0.0.1:7001).
 * Refuses if either file already exists (never writes half); --force rebuilds and warns that all tokens rotate and devices must re-pair.
 * Tokens are only reported as generated and never printed in full (matching the legacy flow).
 */

/** Sanitize server display name (matches relay cleanServerName: strip control chars, cap at 64). */
function cleanLocalServerName(raw) {
  const value = String(raw == null ? "" : raw).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return value.slice(0, 64);
}

function randomToken(randomBytes = crypto.randomBytes) {
  return randomBytes(32).toString("base64url");
}

/**
 * Build local relay config.json contents.
 * Fresh configs listen on loopback. lan:true binds the viewer to all interfaces; a reachable viewer has
 * remote bash/shell off unless allowRemoteExec:true, because its token crosses plain HTTP.
 * Existing config.json files never pass through here, and relay/config.js runtime defaults are unchanged.
 * The three tokens are distinct; the tunnel field is reserved for named tunnels, only quick is written here.
 */
function buildLocalRelayConfig({ root = ROOT, hostname = os.hostname(), randomBytes = crypto.randomBytes, tailscale = false, lan = false, allowRemoteExec = false, publicUrl = "" } = {}) {
  const tokens = new Set();
  while (tokens.size < 3) tokens.add(randomToken(randomBytes));
  const [localToken, viewerToken, adminToken] = [...tokens];
  const exposed = lan && !tailscale;
  const remoteExec = !exposed || allowRemoteExec;
  const cfg = {
    deploymentMode: tailscale ? "tailscale" : "direct",
    localPort: 7001,
    viewerPort: 7002,
    localHost: "127.0.0.1",
    viewerHost: exposed ? "0.0.0.0" : "127.0.0.1",
    localToken,
    viewerToken,
    adminToken,
    requireAdminForCommands: false,
    requireAdminForStt: false,
    allowRemoteBash: remoteExec,
    allowRemoteShell: remoteExec,
    allowLegacyLocal: tailscale ? false : true,
    securityHeaders: true,
    cspExtraConnectSrc: [],
    serverName: cleanLocalServerName(hostname),
    ...(publicUrl ? { publicUrl: String(publicUrl).trim() } : {}),
    dataDir: path.join(root, "data", "rooms"),
    accountsDir: path.join(root, "data", "accounts"),
    // Reserved tunnel config: only mode:"quick" (account-free quick tunnel, ephemeral URL) is implemented here;
    // named tunnels (custom domain) will add mode:"named" with name/hostname later and are not read or implemented in this version.
    tunnel: { mode: "quick" },
  };
  return cfg;
}

function withDefaultProject(text, root) {
  return text.replace(/^PI_REMOTE_PROJECTS=[ \t]*$/m, () => {
    if (!require("./lib/attach-env.cjs").isWorkspacePath(root)) {
      throw new Error("Cannot use this installation directory as a single project. Choose a shorter path without semicolons, control characters or trailing spaces, or run npm run personal -- --workspace=<folder> with a different project.");
    }
    return `PI_REMOTE_PROJECTS=${root}`;
  });
}

// A preview must use the same initial project list and the same template
// checks as setup. Existing installations no longer need this file.
function localTemplate(root, folders) {
  const { decodeText } = require("./lib/personal-config.cjs");
  const { parseEnv, withEnvValues } = require("./lib/attach-env.cjs");
  let text = decodeText(fs.readFileSync(path.join(root, ".env.example")), ".env.example").replace(/^\uFEFF/, "");
  for (const name of ["PI_REMOTE_RELAY", "PI_REMOTE_TOKEN", "PI_REMOTE_PROJECTS"]) {
    const lines = text.split(/\r?\n/).filter(line => line.split("=", 1)[0].trim() === name);
    if (lines.length !== 1 || !lines[0].startsWith(name + "=")) {
      throw new Error("Invalid .env.example. Expected exactly one " + name + " entry.");
    }
  }
  if (folders) text = withEnvValues(text, folders);
  text = withDefaultProject(text, root);
  const vars = parseEnv(text);
  if (!vars.PI_REMOTE_PROJECTS || (folders && Object.keys(folders).some(key => vars[key] !== folders[key]))) {
    throw new Error("The .env.example template did not produce a usable project list.");
  }
  return { text, vars };
}

function setupLocal(options = {}) {
  const root = options.root || ROOT;
  const force = options.force === true;
  const out = options.writeOut || ((line) => console.log(line));
  const writeError = options.writeErr || ((line) => console.error(line));
  const configPath = path.join(root, "relay", "config.json");
  const localEnvPath = path.join(root, ".env");

  recoverSetup(root);
  const existing = [];
  if (fs.existsSync(configPath)) existing.push(configPath);
  if (fs.existsSync(localEnvPath)) existing.push(localEnvPath);
  if (existing.length && !force) {
    writeError("Serverless mode initialization refused; the following file(s) already exist and setup will not overwrite them:");
    for (const existingPath of existing) writeError("  " + existingPath);
    writeError("  To change a single setting: edit the file directly. To rebuild everything (rotates all tokens; paired devices must re-pair): pass --force");
    return { code: 1, configPath, envPath: localEnvPath };
  }
  if (existing.length && force) {
    writeError("Warning: --force rebuild rotates all three relay tokens. Existing pairing/login tokens become invalid immediately; devices must re-pair via attach --link.");
  }

  let { text } = localTemplate(root, options.folders);
  // Preparing dependencies can take time. Never save a different Pi
  // executable or workspace list from the one personal setup inspected.
  if (options.expectedTemplate !== undefined && text !== options.expectedTemplate) {
    throw new Error(".env.example changed during installation. Review the template and rerun npm run personal.");
  }
  const config = buildLocalRelayConfig({ root, hostname: options.hostname, randomBytes: options.randomBytes, tailscale: options.tailscale === true, lan: options.lan === true, allowRemoteExec: options.allowRemoteExec === true, publicUrl: options.publicUrl || "" });
  if (options.localOnly) {
    config.viewerHost = "127.0.0.1";
    config.personalAccess = "local";
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  // Device .env: generated from template with the same replacement rules as the legacy flow; relay is pinned to loopback and token is the new localToken.
  text = text.replace(/^PI_REMOTE_RELAY=.*$/m, () => "PI_REMOTE_RELAY=ws://127.0.0.1:7001");
  const localToken = config.localToken;
  text = text.replace(/^PI_REMOTE_TOKEN=.*$/m, () => "PI_REMOTE_TOKEN=" + localToken);
  const device = require("./lib/attach-env.cjs").parseEnv(text);
  if (device.PI_REMOTE_TOKEN !== config.localToken || device.PI_REMOTE_RELAY !== "ws://127.0.0.1:7001" ||
      !device.PI_REMOTE_PROJECTS) throw new Error("The device template did not produce a usable local configuration.");
  savePair(root, config, text, force);

  out("Serverless (local) mode initialized:");
  out("  relay config = " + configPath + " (mode 600; distinct random localToken / viewerToken / adminToken generated, not printed)");
  out("  device .env  = " + localEnvPath + " (PI_REMOTE_RELAY=ws://127.0.0.1:7001, PI_REMOTE_TOKEN filled with local token)");
  if (config.viewerHost === "0.0.0.0") {
    out("  Viewer port 7002 accepts other computers on your network over plain HTTP.");
    out(config.allowRemoteBash ? "  Remote bash and shell are ON: anyone holding viewerToken can run commands on this computer."
      : "  Remote bash and shell are off. To enable them set allowRemoteBash / allowRemoteShell in relay/config.json.");
  } else if (!options.tailscale) {
    out("  Viewer port 7002 accepts this computer only. To admit phones on trusted Wi-Fi: npm run personal -- --lan");
  }
  out("Next steps:");
  out("  1) deploy/attach.sh --link           Scan to exchange this device for a proper device token (same flow as server mode)");
  out("  2) deploy/attach.sh --qr             Open the attach window and show a one-scan mobile QR code (same Wi-Fi; needs LAN access)");
  out("  3) deploy/attach.sh --tunnel         Open the attach window with a temporary Cloudflare public domain and print its QR code");
  if (options.tailscale) {
    out("  Tailscale mode enabled: both relay channels bind 127.0.0.1 and allowLegacyLocal is false.");
    out("  Expose HTTPS over your tailnet with: tailscale serve --bg https / http://127.0.0.1:7002");
  }
  out("  Or run npm run qr / deploy/attach.sh --share anytime to view QR codes (supports browser and Android / iOS app one-tap join)");
  return { code: 0, configPath, envPath: localEnvPath, config };
}

function maybeWriteAutoProfile(rootDir, targetEnvPath) {
  try {
    const { writeAutoProfile } = require("./lib/attach-env.cjs");
    return writeAutoProfile({
      rootDir,
      envFile: targetEnvPath,
      attachScript: path.join(rootDir, "deploy", "attach.cjs"),
    });
  } catch {
    console.error("Pi profile was not updated. Check pi-remote.json and PI_CODING_AGENT_DIR before starting Pi.");
    return null;
  }
}

function main(argv) {
  const cliArgs = Array.isArray(argv) ? argv : [];
  if (cliArgs.includes("--local")) {
    let publicUrl = "";
    for (let i = 0; i < cliArgs.length; i++) {
      if (cliArgs[i] === "--public-url") {
        const next = cliArgs[i + 1];
        if (!next || next.startsWith("--")) {
          console.error("--public-url requires a URL value (e.g. --public-url https://node.tailnet.ts.net).");
          return 2;
        }
        publicUrl = String(next).trim();
        i++;
      } else if (cliArgs[i].startsWith("--public-url=")) {
        publicUrl = cliArgs[i].slice("--public-url=".length).trim();
        if (!publicUrl) {
          console.error("--public-url requires a non-empty URL value.");
          return 2;
        }
      }
    }
    const lan = cliArgs.includes("--lan");
    const allowRemoteExec = cliArgs.includes("--allow-remote-exec");
    if (lan && (cliArgs.includes("--local-only") || cliArgs.includes("--tailscale"))) {
      console.error("--lan cannot be combined with --local-only or --tailscale.");
      return 2;
    }
    if (allowRemoteExec && !lan) {
      console.error("--allow-remote-exec only applies together with --lan (remote bash and shell are already on for this-computer-only setups).");
      return 2;
    }
    const res = setupLocal({
      lan,
      allowRemoteExec,
      force: cliArgs.includes("--force"),
      tailscale: cliArgs.includes("--tailscale"),
      localOnly: cliArgs.includes("--local-only"),
      publicUrl,
    });
    if (res.code === 0) maybeWriteAutoProfile(ROOT, res.envPath);
    return res.code;
  }
  legacyMain();
  maybeWriteAutoProfile(ROOT, envPath);
  return 0;
}

module.exports = { main, legacyMain, setupLocal, localTemplate, buildLocalRelayConfig, cleanLocalServerName };

if (require.main === module) {
  const code = main(process.argv.slice(2));
  if (code) process.exit(code);
}
