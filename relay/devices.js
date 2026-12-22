"use strict";
/** Device roster: platform and path rules, allowlist cleaning, account binding, room_list device entries */
const { DEFAULT_ACCOUNT } = require("./index");
const { log, keyFingerprint } = require("./util");
const { normalizeAccount } = require("./config");

const UNREGISTERED_DEVICE = "Unregistered device";

/** Normalize device platform to windows / macos / linux: older extensions on macOS report Node's "darwin". Unknown values are lowercased and truncated. */
const PLATFORM_ALIASES = {
  windows: "windows", win32: "windows", win: "windows",
  macos: "macos", darwin: "macos", mac: "macos", osx: "macos",
  linux: "linux",
};
const POSIX_PLATFORMS = new Set(["macos", "linux", "freebsd", "openbsd", "netbsd", "sunos", "aix", "android"]);
const MAX_DEVICE_NAME = 64;
const MAX_DEVICE_PROJECTS = 64;
const MAX_PROJECT_PATH = 1024;

function normalizePlatform(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!raw) return "";
  return PLATFORM_ALIASES[raw] || raw.replace(/[^a-z0-9_-]/g, "").slice(0, 32);
}

/**
 * Compare paths using the device platform's rules (matching host attach): Windows uses backslash
 * separators and is case-insensitive; macOS (default APFS) is case-insensitive; Linux etc. are
 * case-sensitive. Unknown platforms (older devices) keep the most permissive legacy rules.
 */
function normPath(rawPath, platform = "") {
  const plat = normalizePlatform(platform);
  const posix = POSIX_PLATFORMS.has(plat);
  let normalized = String(rawPath || "");
  if (!normalized) return "";
  if (!posix) normalized = normalized.replace(/\\/g, "/");
  // Resolve . and .. segments to stop `cwd: "/allowed/../../etc"` from bypassing prefix checks (M-3),
  // while keeping Windows drive roots ("D:\" -> "d:"), UNC ("\\server\share\x\" -> "//server/share/x"),
  // and POSIX root ("/" -> "/") comparison keys identical.
  const resolveSegments = (parts, clampRoot) => {
    const stack = [];
    for (const part of parts) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (stack.length && stack[stack.length - 1] !== "..") stack.pop();
        else if (!clampRoot) stack.push("..");
      } else {
        stack.push(part);
      }
    }
    return stack;
  };
  let out;
  if (!posix && /^\/\/[^/]/.test(normalized)) {
    const parts = normalized.slice(2).split("/");
    const host = parts[0] || "";
    const share = parts.length > 1 && parts[1] ? parts[1] : "";
    if (share) {
      const rest = resolveSegments(parts.slice(2), true);
      out = "//" + host + "/" + share + (rest.length ? "/" + rest.join("/") : "");
    } else {
      out = "//" + host;
    }
  } else if (!posix && /^[A-Za-z]:(?:\/|$)/.test(normalized)) {
    const drive = normalized.slice(0, 2);
    const rest = resolveSegments(normalized.slice(2).split("/"), true);
    out = rest.length ? drive + "/" + rest.join("/") : drive;
  } else if (normalized.startsWith("/")) {
    const rest = resolveSegments(normalized.split("/"), true);
    out = "/" + rest.join("/");
  } else {
    const rest = resolveSegments(normalized.split("/"), false);
    out = rest.length ? rest.join("/") : ".";
  }
  return !posix || plat === "macos" ? out.toLowerCase() : out;
}

/**
 * Canonical display form for session cwd (used on room registration, manifest ingest, and session listing;
 * comparisons still go through normPath). Windows paths (drive letter or UNC prefix on non-POSIX platforms)
 * normalize slashes to backslashes, uppercase the drive letter, and strip trailing separators (keeping "D:\").
 * Others (macOS/Linux) only strip trailing "/" (keeping "/") and leave backslashes untouched. Non-strings pass through.
 */
function canonicalCwd(rawPath, platform = "") {
  if (typeof rawPath !== "string" || !rawPath) return rawPath;
  const posix = POSIX_PLATFORMS.has(normalizePlatform(platform));
  if (!posix && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(rawPath)) {
    const windows = rawPath.replace(/\//g, "\\").replace(/^[a-z]:/, (drive) => drive.toUpperCase()).replace(/\\+$/, "");
    return /^[A-Z]:$/.test(windows) ? windows + "\\" : windows;
  }
  return rawPath.replace(/\/+$/, "") || "/";
}

/** cwd must exactly match a project entry (ignoring trailing slashes, case per platform). Subdirectories do not match, keeping attach and UI rules aligned. */
function cwdAllowed(projects, cwd, platform = "") {
  const normalizedCwd = normPath(cwd, platform);
  if (!normalizedCwd) return false;
  return (Array.isArray(projects) ? projects : []).some((project) => normPath(project, platform) === normalizedCwd);
}

/** Browse root check (P9 C): same normPath basis as cwdAllowed; requires exact match or a separator boundary
 *  so `/Users/user2` does not match `/Users/user`, while `/Users/user/x` does. */
function underRoots(roots, cwd, platform = "") {
  const normalizedCwd = normPath(cwd, platform);
  if (!normalizedCwd || !Array.isArray(roots)) return false;
  for (const root of roots) {
    const normalizedRoot = normPath(root, platform);
    if (!normalizedRoot) continue;
    if (normalizedRoot === normalizedCwd) return true;
    const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : normalizedRoot + "/";
    if (normalizedCwd.startsWith(prefix)) return true;
  }
  return false;
}

/** Device-reported allowlist: keep non-empty strings, deduplicate, and cap both item length and count (persisted in roster). */
function cleanProjects(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const project of list) {
    if (typeof project !== "string") continue;
    const trimmed = project.trim();
    if (!trimmed || trimmed.length > MAX_PROJECT_PATH || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_DEVICE_PROJECTS) break;
  }
  return out;
}

function blankDevice(accountId, id) {
  return {
    accountId: accountId || DEFAULT_ACCOUNT,
    id,
    name: "",
    platform: "",
    projects: [],
    // Capabilities and host facts (P9 B/C): features is the subset of attach declarations relay cares about,
    // trash indicates whether the trash command is on PATH, and browseRoots holds allowed browse roots (set on device_register).
    features: [],
    trash: false,
    browseRoots: [],
    conn: null,
    online: false,
    windowExpiresAt: null,
    lastAttachAt: 0,
    activeRoomId: null,
    startInFlight: false,
  };
}

/** room_list scoped to a device window: contains only that device's entry and rooms */
function roomListForDevice(deviceId, devices, rooms) {
  const id = String(deviceId || "");
  return {
    type: "room_list",
    devices: (devices || []).filter((device) => device && String(device.id) === id),
    rooms: (rooms || []).filter((room) => room && String(room.deviceId) === id),
  };
}

/**
 * Device account ownership is decided server-side: registered devices (in memory or index) keep their
 * existing account; new devices bind to this relay's configured account. Client-reported accountId is
 * always ignored so holding localToken cannot write devices/sessions into another account.
 */
function boundAccount(index, devices, deviceId, configAccount) {
  const id = typeof deviceId === "string" ? deviceId.trim() : "";
  if (id) {
    const deviceRecord = devices.get(id);
    if (deviceRecord && deviceRecord.accountId) return deviceRecord.accountId;
    try {
      const known = index.findDevice(id);
      if (known && known.accountId) return known.accountId;
    } catch {}
  }
  return normalizeAccount(configAccount);
}

/**
 * First-seen timestamp: use persistent firstSeenAt on new index rows; fall back to pairedAt -> lastAttachAt
 * for legacy rows, or 0 (unknown) if none exist (never synthesize Date.now()). Same for in-memory records.
 */
function firstSeenOf(indexRow, memoryRecord) {
  const candidates = [
    indexRow && indexRow.firstSeenAt,
    indexRow && indexRow.pairedAt,
    indexRow && indexRow.lastAttachAt,
    memoryRecord && memoryRecord.firstSeenAt,
    memoryRecord && memoryRecord.lastAttachAt,
  ];
  for (const value of candidates) {
    const at = Number(value);
    if (Number.isFinite(at) && at > 0) return at;
  }
  return 0;
}

function buildDeviceList(index, devices, rooms, accountId = DEFAULT_ACCOUNT) {
  let rows = [];
  try {
    rows = index.listDevices(accountId);
  } catch (rosterError) {
    log("failed to read device roster:", rosterError.message);
  }
  const seen = new Set();
  const out = [];
  // device.token: auth = auth method of the live window connection (null when offline), paired = has an active device identity (key or token)
  const authOf = (deviceRecord) => (deviceRecord && deviceRecord.online && deviceRecord.conn && deviceRecord.conn._state ? deviceRecord.conn._state.auth || "legacy" : null);
  // Connection window expiry: trustworthy only while the window is online (never fabricate while offline)
  const windowOf = (deviceRecord) => (deviceRecord && deviceRecord.online && deviceRecord.windowExpiresAt != null && deviceRecord.windowExpiresAt !== "" && Number.isFinite(Number(deviceRecord.windowExpiresAt)) && Number(deviceRecord.windowExpiresAt) > 0 ? Number(deviceRecord.windowExpiresAt) : null);
  // P9 B/C: features/browseRoots are trusted only when online (empty offline); trash retains its last registered value
  const featuresOf = (deviceRecord) => (deviceRecord && deviceRecord.online && Array.isArray(deviceRecord.features) ? deviceRecord.features : []);
  const trashOf = (deviceRecord) => !!(deviceRecord && deviceRecord.trash);
  const browseRootsOf = (deviceRecord) => (deviceRecord && deviceRecord.online && Array.isArray(deviceRecord.browseRoots) ? deviceRecord.browseRoots : []);
  // Device<->relay latency (keepalive ping/pong RTT, EMA-smoothed): integer ms only while online with a sample.
  // Returns null when offline or before the first pong -- never extrapolate or reuse prior connections.
  const latencyOf = (deviceRecord) => {
    const raw = deviceRecord && deviceRecord.online && deviceRecord.conn && deviceRecord.conn._state ? deviceRecord.conn._state.latencyMs : null;
    // Check null before coercing: Number(null) === 0 would fake a 0ms measurement for "no sample"
    if (raw == null) return null;
    const ms = Number(raw);
    if (!Number.isFinite(ms) || ms < 0) return null;
    return Math.round(ms);
  };
  const pairedOf = (deviceId) => {
    try {
      return index.hasDeviceToken(accountId, deviceId);
    } catch {
      return false;
    }
  };
  // Bridge (extension) presence, per device: a room counts only while its
  // local end is a live, post-auth bridge socket (room.local is set solely by
  // the room_register handler after auth, and cleared on close). "online"
  // alone only proves the attach window is connected; a device whose pi
  // processes never brought a bridge up looks online yet cannot mirror or
  // deliver anything (defect A3-F1), so the roster exposes the distinction
  // and the UI renders it as a degraded state.
  const bridgeIds = new Set();
  if (rooms && rooms.map) {
    for (const room of rooms.map.values()) {
      if (room && room.deviceId && room.local) bridgeIds.add(String(room.deviceId));
    }
  }
  // Device identity key (encryption design section 3.5): fingerprint and addedAt come solely from the
  // index row (public key is public data) and are omitted for keyless devices. Delivery is gated by
  // crypto.auth on the sending side (rooms.devicesViewFor) so legacy clients stay byte-identical.
  const keyFpOf = (indexRow) => {
    const signPub = indexRow && indexRow.keys && indexRow.keys.sign && typeof indexRow.keys.sign.pub === "string" ? indexRow.keys.sign.pub : "";
    return signPub ? keyFingerprint(signPub) : null;
  };
  const keyAddedAtOf = (indexRow) => {
    const addedAt = indexRow && indexRow.keys && indexRow.keys.sign ? Number(indexRow.keys.sign.addedAt) : NaN;
    return Number.isFinite(addedAt) && addedAt > 0 ? addedAt : null;
  };
  for (const indexRow of rows) {
    seen.add(indexRow.id);
    const deviceRecord = devices.get(indexRow.id);
    const entry = {
      id: indexRow.id,
      accountId: (deviceRecord && deviceRecord.accountId) || accountId,
      name: (deviceRecord && deviceRecord.name) || indexRow.name || "",
      platform: normalizePlatform((deviceRecord && deviceRecord.platform) || indexRow.platform || ""),
      online: !!(deviceRecord && deviceRecord.online),
      projects: (deviceRecord && deviceRecord.projects) || indexRow.projects || [],
      lastAttachAt: (deviceRecord && deviceRecord.lastAttachAt) || indexRow.lastAttachAt || 0,
      firstSeenAt: firstSeenOf(indexRow, deviceRecord),
      windowExpiresAt: windowOf(deviceRecord),
      auth: authOf(deviceRecord),
      paired: pairedOf(indexRow.id),
      features: featuresOf(deviceRecord),
      trash: trashOf(deviceRecord),
      ...(deviceRecord?.libraryRev ? { libraryRev: deviceRecord.libraryRev } : {}),
      browseRoots: browseRootsOf(deviceRecord),
      latencyMs: latencyOf(deviceRecord),
      bridgeOnline: bridgeIds.has(String(indexRow.id)),
    };
    const keyFp = keyFpOf(indexRow);
    if (keyFp && !indexRow.keys.sign.revokedAt) {
      entry.paired = true;
      entry.keyFp = keyFp;
      entry.keyAddedAt = keyAddedAtOf(indexRow);
    }
    if (entry.paired && typeof indexRow.pairRef === "string" && indexRow.pairRef) entry.pairRef = indexRow.pairRef;
    out.push(entry);
  }
  for (const [deviceId, deviceRecord] of devices) {
    if (seen.has(deviceId)) continue;
    if ((deviceRecord.accountId || DEFAULT_ACCOUNT) !== accountId) continue;
    out.push({
      id: deviceId,
      accountId: deviceRecord.accountId || accountId,
      name: deviceRecord.name || "",
      platform: normalizePlatform(deviceRecord.platform || ""),
      online: !!deviceRecord.online,
      projects: deviceRecord.projects || [],
      lastAttachAt: deviceRecord.lastAttachAt || 0,
      firstSeenAt: firstSeenOf(null, deviceRecord),
      windowExpiresAt: windowOf(deviceRecord),
      auth: authOf(deviceRecord),
      paired: pairedOf(deviceId),
      features: featuresOf(deviceRecord),
      trash: trashOf(deviceRecord),
      ...(deviceRecord?.libraryRev ? { libraryRev: deviceRecord.libraryRev } : {}),
      browseRoots: browseRootsOf(deviceRecord),
      latencyMs: latencyOf(deviceRecord),
      bridgeOnline: bridgeIds.has(String(deviceId)),
    });
  }
  let unregisteredOnline = false;
  for (const room of rooms.map.values()) {
    if (room.online && !room.deviceId) unregisteredOnline = true;
  }
  // Contract section 4.2: the unregistered device entry is fixed as {id, online}. Display labels/projects
  // are supplied by the frontend. Online status follows its rooms so legacy/ALWAYS_ONLINE extensions that
  // omit deviceId remain usable (frontend composerGate checks device.online).
  if (unregisteredOnline) out.push({ id: UNREGISTERED_DEVICE, online: unregisteredOnline });
  return out;
}

module.exports = { UNREGISTERED_DEVICE, MAX_DEVICE_NAME, normalizePlatform, normPath, canonicalCwd, cwdAllowed, underRoots, cleanProjects, blankDevice, roomListForDevice, boundAccount, buildDeviceList };
