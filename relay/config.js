"use strict";
/** Relay config: defaults, config.json, and environment variables */
const fs = require("node:fs");
const path = require("node:path");
const { validateAccess, ACCESS_FILE } = require("./access");
const { pickTailscaleIp } = require("./tailscale");
const { DEFAULT_ACCOUNT } = require("./index");
const PROTOCOL = require("./protocol.json");
const { sanitizeNotifyEvents } = require("./notify");

const ROOT = path.resolve(__dirname, "..");

/** P11 identity row: operator-supplied relay display name (no user identity); empty falls back to hostname on the client. */
function cleanServerName(rawValue) {
  if (typeof rawValue !== "string") return "";
  const value = rawValue.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return value.slice(0, 64);
}
const LOG_DIR = path.join(ROOT, "logs");

// token is also a shared secret visible in the viewer page: short tokens can be brute-forced online (port 7002 has no TLS, relying on length and rate limits).
const MIN_TOKEN_LENGTH = 16;

const DEFAULT_CONFIG = {
  // Server-only deployment mode: "direct" (default, backward-compatible LAN/cloud access) or "tailscale"
  // (private Tailscale Serve preset: defaults localHost/viewerHost to 127.0.0.1 and allowLegacyLocal to false
  // unless explicitly overridden in config.json or environment variables).
  deploymentMode: "direct",
  localPort: 7001,
  viewerPort: 7002,
  // Listen addresses: local defaults to loopback (extension/attach connect locally or via tunnel);
  // set PI_REMOTE_LOCAL_HOST=0.0.0.0 explicitly to expose publicly. Viewer defaults to all interfaces
  // for mobile access and can be narrowed via PI_REMOTE_VIEWER_HOST.
  localHost: "127.0.0.1",
  viewerHost: "0.0.0.0",
  // Default tokens are empty placeholders and must be configured explicitly via
  // PI_REMOTE_LOCAL_TOKEN / PI_REMOTE_VIEWER_TOKEN (> relay/config.json > default; config.json is gitignored).
  localToken: "",
  viewerToken: "",
  // Admin token: optional for daily personal use; required for creating pairing codes, revoking devices,
  // and managing viewer identity keys. Distinct from viewerToken. When unset (or shorter than MIN_TOKEN_LENGTH),
  // those identity-management actions stay disabled while normal viewing/messaging works.
  adminToken: "",
  // Optional server-only privilege separation (default false in personal mode for convenience).
  // Set true to require adminToken / adminSig for host-mutating commands (settings_set, model/MCP writes,
  // tool selection, approval policy and gate, set_prevent_sleep, harness_restart, update_pi, restart_host, update_components) or STT config/test writes.
  requireAdminForCommands: false,
  requireAdminForStt: false,
  // Optional server-only remote execution switches (default true in personal mode for convenience).
  // Set false (or PI_REMOTE_ALLOW_BASH=0 / PI_REMOTE_ALLOW_SHELL=0 / PI_REMOTE_DISABLE_SHELL=1) to block centrally at the relay.
  allowRemoteBash: true,
  allowRemoteShell: true,
  // Optional LAN & IPv6 policy (server-only; frontends cannot override):
  //   lanPolicy: "" (legacy: honor personalAccess if present, else viewerHost), "off" (loopback only),
  //              "pinned" (single IPv4 via personalAccess), or "private-subnet" (survives DHCP/Wi-Fi changes
  //              by filtering accepted sockets to loopback, RFC1918, Tailscale, and optional same-/64 IPv6).
  //   allowLanLocal: false (default). Set true to permit private-subnet hosts to reach device port 7001.
  //   allowIpv6Lan: false (default). Set true to opt into same-/64 IPv6 LAN candidates & source filtering.
  lanPolicy: "",
  allowLanLocal: false,
  allowIpv6Lan: false,
  // HTTP response security headers (X-Content-Type-Options, X-Frame-Options, Referrer-Policy, CSP).
  // cspConnectSrc (optional) replaces the default connect-src allowlist to strictly restrict outbound origins;
  // cspExtraConnectSrc appends extra connect-src entries (e.g. a custom proxy or private domain).
  securityHeaders: true,
  cspConnectSrc: null,
  cspExtraConnectSrc: [],
  maxPayloadBytes: 256 * 1024,
  localMaxPayloadBytes: 16 * 1024 * 1024, // Higher limit on local: full snapshots / large command_result frames can reach several MB; drops trigger reconnect storms
  ratePerSec: 20,
  rateBurst: 60,
  maxViewersPerRoom: 20,
  // -- viewer auth protection (port 7002 is public and the token is visible in the page) --
  // Temporarily lock a source after hitting the failure cap inside the window; success clears the counter.
  viewerAuthFailMax: 10,
  viewerAuthFailWindowMs: 60 * 1000,
  viewerAuthLockMs: 30 * 1000,
  // Cap concurrent connected-but-unauthenticated viewers to prevent half-open sockets from exhausting memory/fds.
  maxUnauthenticatedViewers: 100,
  // -- session storage (data interface: full mirror snapshots + persistence) --
  dataDir: path.join(ROOT, "data", "rooms"),
  cacheSize: 500,        // Per-room hot cache entry cap (excess resides on disk and loads on demand for snapshots)
  cacheMaxBytes: 16 * 1024 * 1024, // Per-room hot cache byte cap (large tool outputs must not exhaust memory)
  cacheTotalMaxBytes: 96 * 1024 * 1024, // Soft aggregate target. Never discard the only copy to satisfy this.
  snapshotCacheMaxBytes: 32 * 1024 * 1024, // Aggregate limit for disposable serialized responses
  maxSnapshotRecords: 10000, // Snapshot safety valve: max records delivered per room
  maxSnapshotBytes: 24 * 1024 * 1024, // Snapshot safety valve: max bytes delivered per room (must remain digestible on mobile)
  flushIntervalMs: 200,  // Batch flush interval
  retentionDays: 30,     // Room file retention in days (expired files are pruned)
  // Per-room transcript file hard cap in bytes (all segments summed). Only
  // applies when persistTranscripts is on; 0 disables the cap. At the cap the
  // store stops persisting new records for that room (nothing is deleted, the
  // live stream keeps flowing); at 80% it warns once per room.
  persistMaxRoomBytes: 256 * 1024 * 1024,
  // -- transport --
  perMessageDeflate: true,             // Viewer compression (>= 1KB frames; JSON snapshots usually shrink below 1/5)
  viewerLagBytes: 1024 * 1024,         // Skip droppable streaming deltas once viewer bufferedAmount exceeds this
  viewerMaxBufferBytes: 64 * 1024 * 1024, // Beyond this, treat the consumer as stalled and disconnect
  // -- memory eviction --
  roomIdleEvictMs: 6 * 3600 * 1000,    // Retention for offline, unwatched room metadata
  storeIdleEvictMs: 30 * 60 * 1000,    // Idle eviction for hot store caches (files stay on disk)
  snapshotCacheTtlMs: 1500,
  dedupeTtlMs: 10 * 60 * 1000,         // Command dedupe table retention (same dedupeKey returns first result)
  fileCacheTtlMs: 5 * 60 * 1000,       // Ephemeral in-memory file cache TTL (default 5 min, never persisted)
  fileCacheMaxBytes: 32 * 1024 * 1024, // Total byte cap for ephemeral file cache
  fileCacheMaxItems: 128,              // Max entries for ephemeral file cache
  quiet: false,
  // -- device windows / session manifest (transcripts are not persisted by default) --
  persistTranscripts: false,
  accountsDir: path.join(ROOT, "data", "accounts"),
  maxSessionsListed: 200,
  harnessStartTimeoutMs: 10000,
  resendSnapshotWaitMs: 3000,
  // Static web root (defaults to repo web/). Deployments/tests may override.
  webRoot: path.join(ROOT, "web"),
  // Whether to exit(1) on listen failure. Defaults to true; tests/embedders set false so startRelay rejects instead.
  exitOnListenError: true,
  // Account bound to localToken: new devices/rooms always register here, ignoring extension/window-reported accountId.
  // Single-user deployments keep default admin; previously registered devices keep their indexed account.
  // Override via config.json accountId or PI_REMOTE_RELAY_ACCOUNT.
  accountId: "admin",
  // P11: optional relay server display name in the sidebar footer (empty falls back to window.location.hostname)
  serverName: "",
  // v2.2.2: optional public access origin (custom domain or ngrok / cpolar / Cloudflare tunnel URL; overridable via PI_REMOTE_PUBLIC_URL),
  // used under Devices > Add controller to generate a QR code for mobile onboarding
  publicUrl: "",
  // -- device tokens (device.token) --
  // During the compatibility period, shared localToken is still accepted (tagged legacy); PI_REMOTE_ALLOW_LEGACY_LOCAL=0 allows paired device tokens only
  allowLegacyLocal: true,
  pairCodeTtlMs: PROTOCOL.limits.pairCodeTtlMs,
  // -- out-of-page notifications (R2-2 / P2-4b, orchestrator in relay/notify.js) --
  // Fixed fields (P4-1 preferences UI must bind to these exact fields):
  //   notifyWebhookUrl  webhook target URL; empty disables the channel with zero behavior change.
  //                     config.json notifyWebhookUrl < env PI_REMOTE_NOTIFY_WEBHOOK_URL.
  //                     The URL itself is a credential (contains the ntfy topic): store only in server config/env, never in the repo.
  //   notifyEvents      channel x event preference matrix (webhook only in phase 1):
  //                     { turn_done, turn_error, dialog_waiting }, all false by default; must be explicitly true to send.
  notifyWebhookUrl: "",
  notifyEvents: { turn_done: false, turn_error: false, dialog_waiting: false },
  // Plaintext-room policy while body encryption rolls out (design section 5):
  // "allow" (default) = plaintext rooms behave exactly as before;
  // "readonly" = plaintext rooms reject NEW writes but stay readable;
  // "deny" = plaintext rooms reject reads and writes. Enc rooms are unaffected.
  cryptoPlaintextRooms: "allow",
  // Phase 4 slice T-1 (honest plaintext labels): a plaintext room whose host
  // device has not attached for longer than this many days is presented as an
  // orphan room ("device offline"), whatever its original plaintext class.
  // Presentation only -- no room data or policy behavior depends on it.
  cryptoOrphanDays: 30,
};

/**
 * Numeric fields allowed in config.json and their valid ranges. Strings, NaN, floats, negatives,
 * and out-of-range values fall back to defaults with a warning, since they drive rate limiting,
 * backpressure, and cleanup logic where NaN would silently disable limits or eviction.
 */
// Node maps oversized timer delays to one millisecond. Leave room for
// the pair-expiry grace and the second command reconciliation window.
const MAX_TIMER_MS = 0x7fffffff;
const NUMERIC_CONFIG_FIELDS = {
  localPort: { min: 1, max: 65535 },
  viewerPort: { min: 1, max: 65535 },
  maxPayloadBytes: { min: 1 },
  localMaxPayloadBytes: { min: 1 },
  ratePerSec: { min: 1 },
  rateBurst: { min: 1 },
  maxViewersPerRoom: { min: 1 },
  viewerAuthFailMax: { min: 1 },
  viewerAuthFailWindowMs: { min: 1 },
  viewerAuthLockMs: { min: 1 },
  maxUnauthenticatedViewers: { min: 1 },
  cacheSize: { min: 1 },
  cacheTotalMaxBytes: { min: 0 },
  snapshotCacheMaxBytes: { min: 0 },
  cacheMaxBytes: { min: 1 },
  maxSnapshotRecords: { min: 1 },
  maxSnapshotBytes: { min: 1 },
  flushIntervalMs: { min: 1, max: MAX_TIMER_MS },
  retentionDays: { min: 1 },
  persistMaxRoomBytes: { min: 0 },
  viewerLagBytes: { min: 1 },
  viewerMaxBufferBytes: { min: 1 },
  roomIdleEvictMs: { min: 1 },
  storeIdleEvictMs: { min: 1 },
  snapshotCacheTtlMs: { min: 1, max: MAX_TIMER_MS },
  dedupeTtlMs: { min: 1 },
  maxSessionsListed: { min: 1 },
  harnessStartTimeoutMs: { min: 1, max: Math.floor(MAX_TIMER_MS / 2) },
  resendSnapshotWaitMs: { min: 1, max: MAX_TIMER_MS },
  pairCodeTtlMs: { min: 1, max: MAX_TIMER_MS - 30000 },
  cryptoOrphanDays: { min: 1 },
};

/** Accept only JSON integers in config.json: strings, objects, NaN, floats, negatives, and out-of-range values are rejected to avoid implicit coercion. */
function validConfigInt(value, { min, max }) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && (max == null || value <= max);
}

/**
 * String-only fields in config.json. Non-strings would break callers (e.g. `localHost: 5` throws on listen,
 * numeric tokens silently look unset, object paths crash startup).
 */
const STRING_CONFIG_FIELDS = [
  "deploymentMode", "lanPolicy", "localHost", "viewerHost", "dataDir", "accountsDir", "accountId", "serverName", "publicUrl",
  "localToken", "viewerToken", "adminToken", "notifyWebhookUrl", "webRoot",
];
/**
 * Boolean-only fields in config.json. Notably, the string `"false"` is truthy and would silently enable
 * quiet mode or transcript persistence (audit relay mid-12).
 */
const BOOLEAN_CONFIG_FIELDS = [
  "quiet", "persistTranscripts", "allowLegacyLocal", "perMessageDeflate", "exitOnListenError",
  "requireAdminForCommands", "requireAdminForStt", "allowRemoteBash", "allowRemoteShell",
  "allowLanLocal", "allowIpv6Lan", "securityHeaders",
];

function describeValue(value) {
  if (typeof value === "number") return "number";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value === "string" ? "string" : typeof value;
}

/** Validate/sanitize typed config.json fields (mutates and returns fileConfig). Touches only keys present in the file. */
function sanitizeTypedConfig(fileConfig, defaults = DEFAULT_CONFIG, warn = console.error) {
  if (!fileConfig || typeof fileConfig !== "object" || Array.isArray(fileConfig)) return fileConfig;
  for (const key of STRING_CONFIG_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(fileConfig, key)) continue;
    if (typeof fileConfig[key] === "string") continue;
    warn(`[relay] invalid config.json field ${key} (expected string, got ${describeValue(fileConfig[key])}); reverted to default.`);
    fileConfig[key] = defaults[key];
  }
  for (const key of BOOLEAN_CONFIG_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(fileConfig, key)) continue;
    if (typeof fileConfig[key] === "boolean") continue;
    warn(`[relay] invalid config.json field ${key} (expected boolean true/false, got ${describeValue(fileConfig[key])}); reverted to default ${defaults[key]}.`);
    fileConfig[key] = defaults[key];
  }
  if (Object.prototype.hasOwnProperty.call(fileConfig, "cspConnectSrc")) {
    const raw = fileConfig.cspConnectSrc;
    if (raw === null) {
      fileConfig.cspConnectSrc = null;
    } else if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
      warn(`[relay] invalid config.json field cspConnectSrc (expected string array or null, got ${describeValue(raw)}); reverted to null.`);
      fileConfig.cspConnectSrc = null;
    } else {
      fileConfig.cspConnectSrc = raw.map((item) => item.trim()).filter(Boolean);
    }
  }
  if (Object.prototype.hasOwnProperty.call(fileConfig, "cspExtraConnectSrc")) {
    const raw = fileConfig.cspExtraConnectSrc;
    if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
      warn(`[relay] invalid config.json field cspExtraConnectSrc (expected string array, got ${describeValue(raw)}); reverted to [].`);
      fileConfig.cspExtraConnectSrc = [...defaults.cspExtraConnectSrc];
    } else {
      fileConfig.cspExtraConnectSrc = raw.map((item) => item.trim()).filter(Boolean);
    }
  }
  if (Object.prototype.hasOwnProperty.call(fileConfig, "notifyEvents")) {
    const raw = fileConfig.notifyEvents;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      warn(`[relay] invalid config.json field notifyEvents (expected object, got ${describeValue(raw)}); reverted to defaults (all false).`);
      fileConfig.notifyEvents = { ...defaults.notifyEvents };
    } else {
      for (const kind of Object.keys(defaults.notifyEvents)) {
        if (!Object.prototype.hasOwnProperty.call(raw, kind)) continue;
        if (typeof raw[kind] === "boolean") continue;
        warn(`[relay] invalid config.json field notifyEvents.${kind} (expected boolean true/false, got ${describeValue(raw[kind])}); reverted to default false.`);
        raw[kind] = defaults.notifyEvents[kind];
      }
    }
  }
  return fileConfig;
}

/** Validate/sanitize numeric config.json fields (mutates and returns fileConfig). Touches only keys present in the file. */
function sanitizeNumericConfig(fileConfig, defaults = DEFAULT_CONFIG, warn = console.error) {
  if (!fileConfig || typeof fileConfig !== "object" || Array.isArray(fileConfig)) return fileConfig;
  for (const [key, rule] of Object.entries(NUMERIC_CONFIG_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(fileConfig, key)) continue;
    const value = fileConfig[key];
    if (validConfigInt(value, rule)) continue;
    const fallback = defaults[key];
    fileConfig[key] = fallback;
    const range = rule.max == null ? `integer >= ${rule.min}` : `integer in ${rule.min}..${rule.max}`;
    warn(`[relay] invalid config.json field ${key} (expected ${range}, got ${describeValue(value)}); reverted to default ${fallback}.`);
  }
  return fileConfig;
}

/**
 * Admin separation warning: if adminToken matches localToken or viewerToken, anyone holding the
 * viewer page token can perform admin actions. Warns without changing behavior or logging token values.
 * Guarded by a Symbol so main() -> loadConfig and startRelay -> startViewerServer don't double-log
 * on the same config object, while direct callers still see the warning.
 */
const TOKEN_SEPARATION_CHECKED = Symbol("adminTokenSeparationChecked");
function warnAdminTokenSeparation(config) {
  if (!config || !config.adminToken || config[TOKEN_SEPARATION_CHECKED]) return false;
  const sameAs = [];
  if (config.adminToken === config.localToken) sameAs.push("localToken");
  if (config.adminToken === config.viewerToken) sameAs.push("viewerToken");
  if (!sameAs.length) return false;
  config[TOKEN_SEPARATION_CHECKED] = true;
  console.error(`[relay] warning: adminToken matches ${sameAs.join(" / ")}; privilege separation is bypassed. Set a distinct random token for admin operations (token values are never logged).`);
  return true;
}

function parseBoolEnv(raw, fallback) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const text = String(raw).trim();
  if (/^(1|true|on|yes)$/i.test(text)) return true;
  if (/^(0|false|off|no)$/i.test(text)) return false;
  return fallback;
}

// Use exactly the same precedence for listeners, QR output, and installation
// checks. Never copy unrelated environment variables or credentials to callers.
function resolveNetworkConfig(source, env = process.env, { getInterfaces, warn = console.warn } = {}) {
  const config = {};
  const fileKeys = new Set();
  for (const key of ["deploymentMode", "lanPolicy", "allowLanLocal", "allowIpv6Lan", "localHost", "viewerHost",
    "publicUrl", "allowLegacyLocal", "allowRemoteBash", "allowRemoteShell"]) {
    if (Object.hasOwn(source, key) && typeof source[key] === typeof DEFAULT_CONFIG[key]) fileKeys.add(key);
    config[key] = fileKeys.has(key) ? source[key] : DEFAULT_CONFIG[key];
  }
  const modeEnv = env.PI_REMOTE_MODE;
  if (modeEnv != null && String(modeEnv).trim() !== "") config.deploymentMode = String(modeEnv).trim().toLowerCase();
  else config.deploymentMode = typeof config.deploymentMode === "string" ? config.deploymentMode.trim().toLowerCase() : "direct";
  if (config.deploymentMode !== "direct" && config.deploymentMode !== "tailscale") {
    warn(`[config] invalid deploymentMode value (expected "direct" or "tailscale"): falling back to "direct"`);
    config.deploymentMode = "direct";
  }
  // Tailscale preset: default listeners to loopback and require paired device tokens/keys unless explicitly overridden.
  // Empty strings in config.json are treated as unset so tailscale mode never accidentally binds all interfaces.
  if (config.deploymentMode === "tailscale") {
    const hasExplicitLocal = fileKeys.has("localHost") && typeof config.localHost === "string" && config.localHost.trim() !== "";
    const hasExplicitViewer = fileKeys.has("viewerHost") && typeof config.viewerHost === "string" && config.viewerHost.trim() !== "";
    if (!hasExplicitLocal && !env.PI_REMOTE_LOCAL_HOST?.trim()) config.localHost = "127.0.0.1";
    if (!hasExplicitViewer && !env.PI_REMOTE_VIEWER_HOST?.trim()) config.viewerHost = "127.0.0.1";
    if (!fileKeys.has("allowLegacyLocal")) {
      config.allowLegacyLocal = false;
    }
  }
  if (env.PI_REMOTE_LOCAL_HOST?.trim()) config.localHost = env.PI_REMOTE_LOCAL_HOST.trim();
  if (env.PI_REMOTE_VIEWER_HOST?.trim()) config.viewerHost = env.PI_REMOTE_VIEWER_HOST.trim();
  for (const [hostKey, envName] of [["localHost", "PI_REMOTE_LOCAL_HOST"], ["viewerHost", "PI_REMOTE_VIEWER_HOST"]]) {
    if (String(config[hostKey] || "").trim().toLowerCase() === "tailscale") {
      const tsIp = pickTailscaleIp(getInterfaces);
      if (!tsIp) {
        throw new Error(`${hostKey} is set to "tailscale", but no Tailscale IPv4 address (100.64.0.0/10) was detected on this machine. Start Tailscale or set ${envName} explicitly.`);
      }
      config[hostKey] = tsIp;
    }
  }
  if (env.PI_REMOTE_PUBLIC_URL != null) config.publicUrl = String(env.PI_REMOTE_PUBLIC_URL).trim();
  else config.publicUrl = typeof config.publicUrl === "string" ? config.publicUrl.trim() : "";
  const legacyEnv = env.PI_REMOTE_ALLOW_LEGACY_LOCAL;
  if (legacyEnv != null && legacyEnv !== "") config.allowLegacyLocal = parseBoolEnv(legacyEnv, config.allowLegacyLocal);
  else config.allowLegacyLocal = config.allowLegacyLocal !== false;
  const disableShell = parseBoolEnv(env.PI_REMOTE_DISABLE_SHELL, false);
  config.allowRemoteBash = disableShell ? false : parseBoolEnv(env.PI_REMOTE_ALLOW_BASH, config.allowRemoteBash !== false);
  config.allowRemoteShell = disableShell ? false : parseBoolEnv(env.PI_REMOTE_ALLOW_SHELL, config.allowRemoteShell !== false);
  const lanPolicyEnv = env.PI_REMOTE_LAN_POLICY;
  if (lanPolicyEnv != null && String(lanPolicyEnv).trim() !== "") config.lanPolicy = String(lanPolicyEnv).trim().toLowerCase();
  else config.lanPolicy = typeof config.lanPolicy === "string" ? config.lanPolicy.trim().toLowerCase() : "";
  if (config.lanPolicy && !["off", "pinned", "private-subnet"].includes(config.lanPolicy)) {
    warn(`[config] invalid lanPolicy value (expected "", "off", "pinned", or "private-subnet"): falling back to ""`);
    config.lanPolicy = "";
  }
  config.allowLanLocal = parseBoolEnv(env.PI_REMOTE_ALLOW_LAN_LOCAL, config.allowLanLocal === true);
  config.allowIpv6Lan = parseBoolEnv(env.PI_REMOTE_ALLOW_IPV6_LAN, config.allowIpv6Lan === true);
  if (config.lanPolicy === "off") {
    if (!env.PI_REMOTE_LOCAL_HOST?.trim()) config.localHost = "127.0.0.1";
    if (!env.PI_REMOTE_VIEWER_HOST?.trim()) config.viewerHost = "127.0.0.1";
  } else if (config.lanPolicy === "private-subnet") {
    const hasExplicitViewer = fileKeys.has("viewerHost") && typeof config.viewerHost === "string" && config.viewerHost.trim() !== "";
    if (!hasExplicitViewer && !env.PI_REMOTE_VIEWER_HOST?.trim()) {
      if (config.deploymentMode === "tailscale") {
        warn(`[config] lanPolicy="private-subnet" overrides deploymentMode="tailscale" loopback viewerHost default (binding all interfaces with private-subnet source filtering). Set viewerHost explicitly if you want loopback-only.`);
      }
      config.viewerHost = config.allowIpv6Lan ? "::" : "0.0.0.0";
    }
    if (config.allowLanLocal) {
      const hasExplicitLocal = fileKeys.has("localHost") && typeof config.localHost === "string" && config.localHost.trim() !== "";
      if (!hasExplicitLocal && !env.PI_REMOTE_LOCAL_HOST?.trim()) {
        config.localHost = config.allowIpv6Lan ? "::" : "0.0.0.0";
      }
    }
  }
  return config;
}

function loadConfig(configPath = path.join(__dirname, "config.json")) {
  const config = { ...DEFAULT_CONFIG, cspExtraConnectSrc: [...DEFAULT_CONFIG.cspExtraConnectSrc], notifyEvents: { ...DEFAULT_CONFIG.notifyEvents } };
  let source = {};
  if (fs.existsSync(configPath)) {
    let text;
    try {
      text = fs.readFileSync(configPath, "utf8");
    } catch (readError) {
      throw new Error(`failed to read config.json (${configPath}): ${readError.message}`);
    }
    let fileConfig;
    try {
      fileConfig = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
      // Never start silently on defaults when config.json is corrupted (looks like lost data/settings
      // and keeps writing to the default dataDir; audit relay mid-13). Throw so main logs and exits.
      throw new Error(`failed to parse config.json (${configPath}): invalid JSON. Check syntax and restore a known-good copy if needed.`);
    }
    if (!fileConfig || typeof fileConfig !== "object" || Array.isArray(fileConfig)) {
      throw new Error(`config.json must be a JSON object (${configPath})`);
    }
    sanitizeNumericConfig(fileConfig);
    sanitizeTypedConfig(fileConfig);
    source = fileConfig;
    Object.assign(config, fileConfig);
  }
  Object.assign(config, resolveNetworkConfig(source));
  config.localPort = clampPort(process.env.PI_REMOTE_LOCAL_PORT, config.localPort);
  config.viewerPort = clampPort(process.env.PI_REMOTE_VIEWER_PORT, config.viewerPort);
  const rawLocalToken = process.env.PI_REMOTE_LOCAL_TOKEN || config.localToken;
  const rawViewerToken = process.env.PI_REMOTE_VIEWER_TOKEN || config.viewerToken;
  const rawAdminToken = process.env.PI_REMOTE_ADMIN_TOKEN || config.adminToken;
  config.localToken = usableToken(rawLocalToken);
  config.viewerToken = usableToken(rawViewerToken);
  config.adminToken = usableToken(rawAdminToken);
  // Reject weak tokens explicitly at startup instead of waiting for online brute-force. Logs never include token contents.
  if (rawLocalToken && !config.localToken) warnRejectedToken("localToken", rawLocalToken);
  if (rawViewerToken && !config.viewerToken) warnRejectedToken("viewerToken", rawViewerToken);
  if (rawAdminToken && !config.adminToken) warnRejectedToken("adminToken", rawAdminToken);
  // Token reuse only warns (single-user deployments may reuse tokens intentionally).
  warnAdminTokenSeparation(config);
  // Admin features are optional: log that they're disabled, but still start the relay (viewing/messaging doesn't require adminToken).
  if (!config.adminToken) {
    console.error(`[relay] adminToken is not configured (PI_REMOTE_ADMIN_TOKEN or config.json adminToken); admin features are disabled (creating pairing codes and revoking devices unavailable).`);
  }
  if (process.env.PI_REMOTE_DATA_DIR) config.dataDir = process.env.PI_REMOTE_DATA_DIR;
  config.dataDir = path.isAbsolute(config.dataDir || "") ? config.dataDir : path.join(ROOT, config.dataDir || "data/rooms");
  if (process.env.PI_REMOTE_ACCOUNTS_DIR) config.accountsDir = process.env.PI_REMOTE_ACCOUNTS_DIR;
  config.accountsDir = path.isAbsolute(config.accountsDir || "") ? config.accountsDir : path.join(ROOT, config.accountsDir || "data/accounts");
  if (process.env.PI_REMOTE_SERVER_NAME != null) config.serverName = process.env.PI_REMOTE_SERVER_NAME;
  config.serverName = cleanServerName(config.serverName);
  if (process.env.PI_REMOTE_RELAY_ACCOUNT) config.accountId = process.env.PI_REMOTE_RELAY_ACCOUNT;
  config.accountId = normalizeAccount(config.accountId);
  const persistEnv = process.env.PI_REMOTE_PERSIST_TRANSCRIPTS;
  if (persistEnv != null && persistEnv !== "") config.persistTranscripts = persistEnv === "1" || /^true$/i.test(persistEnv);
  else config.persistTranscripts = !!config.persistTranscripts;
  config.requireAdminForCommands = parseBoolEnv(process.env.PI_REMOTE_REQUIRE_ADMIN_FOR_COMMANDS, config.requireAdminForCommands === true);
  config.requireAdminForStt = parseBoolEnv(process.env.PI_REMOTE_REQUIRE_ADMIN_FOR_STT, config.requireAdminForStt === true);
  config.securityHeaders = parseBoolEnv(process.env.PI_REMOTE_SECURITY_HEADERS, config.securityHeaders !== false);
  if (!Array.isArray(config.cspConnectSrc)) config.cspConnectSrc = null;
  if (!Array.isArray(config.cspExtraConnectSrc)) config.cspExtraConnectSrc = [];
  // Out-of-page notifications: env overrides URL; event matrix accepts only boolean true for the three keys.
  // Any defined env var wins (C-5), including empty string to temporarily pause delivery without editing config.json.
  if (process.env.PI_REMOTE_NOTIFY_WEBHOOK_URL != null) config.notifyWebhookUrl = String(process.env.PI_REMOTE_NOTIFY_WEBHOOK_URL).trim();
  else config.notifyWebhookUrl = typeof config.notifyWebhookUrl === "string" ? config.notifyWebhookUrl.trim() : "";
  config.notifyEvents = sanitizeNotifyEvents(config.notifyEvents);
  // Only the three documented values survive; anything else warns and falls
  // back to "allow" (same sanitize pattern as the rest of this loader).
  if (config.cryptoPlaintextRooms !== "allow" && config.cryptoPlaintextRooms !== "readonly" && config.cryptoPlaintextRooms !== "deny") {
    console.warn(`[config] invalid cryptoPlaintextRooms value (expected allow, readonly or deny): falling back to "allow"`);
    config.cryptoPlaintextRooms = "allow";
  }
  validateAccess(config);
  if (Object.hasOwn(config, "personalAccess")) config[ACCESS_FILE] = path.resolve(configPath);
  return config;
}

/** Treat the change-me placeholder and tokens shorter than MIN_TOKEN_LENGTH as unset to block public constants and weak brute-forceable secrets. */
function usableToken(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text === "change-me") return "";
  if (text.length < MIN_TOKEN_LENGTH) return "";
  return text;
}

/** Startup warning: explain which token was rejected and why without printing any part of its value. */
function warnRejectedToken(fieldName, rawValue) {
  const text = typeof rawValue === "string" ? rawValue.trim() : "";
  if (!text) return;
  const env = {
    localToken: "PI_REMOTE_LOCAL_TOKEN",
    viewerToken: "PI_REMOTE_VIEWER_TOKEN",
    adminToken: "PI_REMOTE_ADMIN_TOKEN",
  }[fieldName] || "PI_REMOTE_ADMIN_TOKEN";
  if (text === "change-me") {
    console.error(`[relay] ${fieldName} is still the example placeholder change-me and was rejected. Set a random token of at least ${MIN_TOKEN_LENGTH} chars via ${env} or config.json (token values are never logged).`);
    return;
  }
  console.error(`[relay] ${fieldName} is shorter than ${MIN_TOKEN_LENGTH} chars and was rejected. Set a longer random token via ${env} or config.json (token values are never logged).`);
}

/** Positive integer from runtime config (number or digit string); invalid/non-positive/float falls back to default (reused by viewer auth protection). */
function positiveInt(value, fallback) {
  let parsed;
  if (typeof value === "number") parsed = value;
  else if (typeof value === "string" && /^\s*\d+\s*$/.test(value)) parsed = Number(value);
  else return fallback;
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

function clampPort(value, fallback) {
  let port = NaN;
  if (typeof value === "number") port = value;
  else if (typeof value === "string" && /^\d+$/.test(value.trim())) port = Number(value.trim());
  return Number.isSafeInteger(port) && port > 0 && port < 65536 ? port : fallback;
}

/** Server account name: empty/non-string falls back to admin */
function normalizeAccount(value) {
  return typeof value === "string" && value.trim() ? value.trim() : DEFAULT_ACCOUNT;
}

module.exports = {
  ROOT,
  LOG_DIR,
  MIN_TOKEN_LENGTH,
  DEFAULT_CONFIG,
  NUMERIC_CONFIG_FIELDS,
  STRING_CONFIG_FIELDS,
  BOOLEAN_CONFIG_FIELDS,
  loadConfig,
  resolveNetworkConfig,
  parseBoolEnv,
  usableToken,
  positiveInt,
  sanitizeNumericConfig,
  sanitizeTypedConfig,
  warnAdminTokenSeparation,
  normalizeAccount,
};
