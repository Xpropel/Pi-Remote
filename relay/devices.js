"use strict";
/** Device roster: platform and path rules, allowlist cleaning, account binding, room_list device entries */
const { DEFAULT_ACCOUNT } = require("./index");
const { log, keyFingerprint } = require("./util");
const { projectFields } = require("./sessionAccess");
const { normalizeAccount } = require("./config");

const UNREGISTERED_DEVICE = "Unregistered device";

const { normalizePlatform, normPath, canonicalCwd, cwdAllowed, underRoots } = require("./devicePaths");
const MAX_DEVICE_NAME = 64;
const MAX_DEVICE_PROJECTS = 64;
const MAX_PROJECT_PATH = 1024;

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

/** Rooms are already pruned to this account and the capabilities of a
 * device window. Partition them once, preserving order and empty rosters. */
function roomListsByDevice(ids, devices, rooms) {
  const frames = new Map();
  for (const id of ids) frames.set(id, { type: "room_list", devices: [], rooms: [] });
  for (const device of devices) if (device) frames.get(String(device.id))?.devices.push(device);
  for (const room of rooms) if (room) frames.get(String(room.deviceId))?.rooms.push(room);
  return frames;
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

/**
 * Count the same registrations and in-memory additions as buildDeviceList.
 * A failed read still leaves the live devices available. Only the verified
 * local diagnostic should report the reduced view.
 * @param {Pick<import("./index").AccountIndex, "deviceMembership">} index
 * @param {ReadonlyMap<string, {online?: boolean, accountId?: string}>} devices
 * @param {string} accountId
 */
function deviceCounts(index, devices, accountId = DEFAULT_ACCOUNT) {
  let saved;
  try { saved = index.deviceMembership(accountId); }
  catch { saved = null; }
  let total = saved ? saved.size - Number(saved.has(UNREGISTERED_DEVICE)) : 0;
  let online = 0;
  for (const [id, device] of devices) {
    if (id === UNREGISTERED_DEVICE || (device.accountId || DEFAULT_ACCOUNT) !== accountId) continue;
    if (!saved?.has(id)) total++;
    if (device.online) online++;
  }
  return { online, total, unavailable: !saved };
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
  const authOf = (deviceRecord) => (deviceRecord && deviceRecord.online && deviceRecord.conn && deviceRecord.conn._state ? deviceRecord.conn._state.auth || null : null);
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
  // Take one consistent view for the whole roster. One metadata read
  // and one set lookup per device also bound the cost of an unavailable file.
  let paired;
  try { paired = index.pairedDevices?.(accountId); }
  catch { paired = new Set(); }
  const pairedOf = deviceId => paired ? paired.has(deviceId) : index.hasDeviceToken(accountId, deviceId);
  // Bridge (extension) presence, per device: a room counts only while its
  // local end is a live, post-auth bridge socket (room.local is set solely by
  // the room_register handler after auth, and cleared on close). "online"
  // alone only proves the attach window is connected; a device whose pi
  // processes never brought a bridge up looks online yet cannot mirror or
  // deliver anything (defect A3-F1), so the roster exposes the distinction
  // and the UI renders it as a degraded state.
  const bridgeIds = new Set();
  let unregisteredOnline = false;
  for (const room of rooms?.map?.values() ?? []) {
    if (!room || (room.accountId || DEFAULT_ACCOUNT) !== accountId) continue;
    if (room.deviceId && room.local) bridgeIds.add(String(room.deviceId));
    if (!room.deviceId && room.online) unregisteredOnline = true;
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
    const live = devices.get(indexRow.id);
    const deviceRecord = (live?.accountId || DEFAULT_ACCOUNT) === accountId ? live : undefined;
    const entry = {
      id: indexRow.id,
      ...(deviceRecord?.accessFailed ? {} : projectFields(indexRow.sessionPolicy)),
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
      requiresSealedContent: deviceRecord?.requiresSealedContent !== false,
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
      ...(deviceRecord.accessFailed ? {} : projectFields(deviceRecord.sessionPolicy)),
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
      requiresSealedContent: deviceRecord?.requiresSealedContent !== false,
      ...(deviceRecord?.libraryRev ? { libraryRev: deviceRecord.libraryRev } : {}),
      browseRoots: browseRootsOf(deviceRecord),
      latencyMs: latencyOf(deviceRecord),
      bridgeOnline: bridgeIds.has(String(deviceId)),
    });
  }
  // Contract section 4.2: the unregistered device entry is fixed as {id, online}. Display labels/projects
  // are supplied by the frontend. Online status follows its rooms so legacy/ALWAYS_ONLINE extensions that
  // omit deviceId remain usable (frontend composerGate checks device.online).
  if (unregisteredOnline) out.push({ id: UNREGISTERED_DEVICE, online: unregisteredOnline });
  return out;
}

module.exports = { UNREGISTERED_DEVICE, MAX_DEVICE_NAME, normalizePlatform, normPath, canonicalCwd, cwdAllowed, underRoots, cleanProjects, blankDevice, roomListsByDevice, boundAccount, buildDeviceList, deviceCounts };
