"use strict";
const { createHash } = require("node:crypto");
const { manifestBatch, batchPolicy } = require("./manifestBatch");
const { CatalogInventory } = require("./catalogInventory");
const { withinScope } = require("./catalogRows");
const { send, errorFrame } = require("./wire");
const { announce } = require("./api/lifecycle");
const { catalogHint } = require("./api/contract.mjs");
const { canonicalCwd } = require("./devicePaths");
const { purgeSessions, canRemove } = require("./purge");
const { refreshPreviews } = require("./sessionArchive");
const { log } = require("./util");

// Extensions observe live rooms. Only the registered computer observes files.
// A hint contains no metadata and can only wake the room's own computer.
function hint(device, accountId, sessionId, config) {
  if (!device?.conn || device.accountId !== accountId || !sessionId) return;
  const frame = { type: "session_changed", deviceId: device.id, sessionId };
  if (catalogHint.is(frame)) send(device.conn, frame, config);
}

function notifyRestore(rooms, accountId, deviceId, ids, config, index) {
  for (const id of ids) {
    const room = rooms.peek(id);
    if (room?.accountId === accountId && room.deviceId === deviceId) rooms.attachReceipts(room);
  }
  const store = index.sessionCatalog(accountId, deviceId);
  announce(rooms, config, accountId, deviceId, "restored", ids.map(id => [id, store.read(id).clearedAt]));
}

// The computer computes a digest of its observation. Bind it to
// the actual scope, platform and project roots known by the relay. Each
// account/device pair has its own database and independent write history.
function proofFor(device, frame, digest) {
  const total = frame.inventory?.total ?? frame.total ?? frame.batch.total;
  return createHash("sha256").update(JSON.stringify([
    frame.inventory || frame.presence ? "presence" : "atomic",
    device.accountId, device.id, device.sessionPolicy?.revision, device.platform,
    device.projects, frame.root, frame.coverage, total, digest,
  ])).digest("hex");
}

function openCatalog(socket, budget, context) {
  const { rooms, devices, config, index } = context;
  const policy = batchPolicy(config);
  const inventory = new CatalogInventory();
  const batch = manifestBatch(budget, policy, receipt => send(socket, receipt, config), () => inventory.clear());
  function discard() {
    batch.discard();
    inventory.clear();
  }

  function commit(device, frame) {
    const { accountId, id: deviceId, platform } = device;
    const removable = id => canRemove(rooms, accountId, deviceId, id);
    if (frame.removed?.some(id => !removable(id))) return { ok: false, reason: "session_in_use" };
    const sessions = frame.sessions.map(row => ({ ...row, cwd: canonicalCwd(row.cwd, platform) }));
    let confirmed;
    const result = index.applyManifest(accountId, deviceId, {
      canRemove: removable,
      beforeRemove: ids => {
        if (rooms.cleanup && !rooms.cleanup.begin(accountId, deviceId, ids)) return false;
        confirmed = ids;
        return true;
      },
      allowRestore: row => !rooms.cleanup?.has(accountId, deviceId, row.id) && withinScope({ root: frame.root, platform }, device.projects, row),
      full: frame.full, updatedAt: frame.updatedAt, sessions,
      removed: frame.removed, truncated: frame.truncated,
    }, Date.now(), { root: frame.root, platform, coverage: frame.coverage });

    return publish(device, result, confirmed);
  }

  function publish(device, result, confirmed) {
    const { accountId, id: deviceId } = device;
    // The cleanup journal is durable before the index append. Invalidate
    // queued deliveries even when writing the index itself failed. Fanout
    // cannot turn a committed transaction into a rejected one.
    if (result.libraryChanged) device.libraryRev = (device.libraryRev || 0) + 1;
    try {
      if (confirmed?.length) purgeSessions({ ...context, accountId, deviceId, ids: confirmed });
      if (result.ok) refreshPreviews(device, rooms, result.changed, config, index, context.store);
      if (result.restored?.length) notifyRestore(rooms, accountId, deviceId, result.restored, config, index);
    } catch (error) {
      log("session index notification failed", error.code || "internal");
    }
    if (result.libraryChanged || confirmed || result.restored?.length) rooms.broadcastRoomList();
    return result;
  }

  function matches(device, total, stamp, catalog) {
    if (rooms.catalogImports.committing.has(device.id) ||
        rooms.cleanup?.pendingIds(device.accountId, device.id).length) return false;
    const store = catalog ?? index.sessionCatalog(device.accountId, device.id);
    return store.proof === stamp && store.total === total;
  }

  function verify(device, frame) {
    const prior = frame.baseDigest ?? frame.digest;
    if (!matches(device, frame.total, proofFor(device, frame, prior))) {
      return { ok: false, reason: "upload_required" };
    }
    if (!frame.replacements) {
      return publish(device, { ok: true, written: 0, changed: [], catalogDigest: prior });
    }
    // Chain only acknowledged replacements. The host can carry this
    // opaque baseline across a reconnect. Neither peer needs a copy of
    // every serialized page, and a lost reply merely causes a full scan.
    const catalogDigest = createHash("sha256").update(JSON.stringify([prior, frame.replacements])).digest("hex");
    const sessions = frame.replacements.map(row => ({ ...row, cwd: canonicalCwd(row.cwd, device.platform) }));
    const outcome = index.applyManifest(device.accountId, device.id, {
      sessions, replacementProof: proofFor(device, frame, catalogDigest),
    }, Date.now(), { platform: device.platform, root: frame.root, coverage: frame.coverage });
    if (outcome.ok) outcome.catalogDigest = catalogDigest;
    return publish(device, outcome);
  }

  async function bulk(device, header, parts, base) {
    const { accountId, id: deviceId, platform, projects, sessionPolicy, requiresSealedContent } = device;
    let group;
    const owner = () => devices.get(deviceId) === device && device.id === deviceId && device.accountId === accountId;
    const current = () => owner() && device.online && device.conn === socket && socket.readyState === 1 &&
      device.projects === projects && device.sessionPolicy === sessionPolicy && device.requiresSealedContent === requiresSealedContent &&
      !device.accessFailed && (!group || group.current()) &&
      device.platform === platform && !rooms.shuttingDown;
    if (!current()) return { ok: false, reason: "device_mismatch" };
    if (base && base !== index.sessionRevision(accountId, deviceId)) return { ok: false, reason: "stale_revision" };
    const store = index.sessionCatalog(accountId, deviceId, true);
    const version = store.revision;
    let stamp = null, catalogDigest;
    if (header.inventory) {
      group = inventory.prepare(header, proofFor(device, header, ""), version, parts[0]);
      if (group.reason) return { ok: false, reason: group.reason };
      catalogDigest = group.digest;
      if (catalogDigest) stamp = proofFor(device, header, catalogDigest);
    } else if (header.full && !header.truncated && !header.removed) {
      const hash = createHash("sha256").update(JSON.stringify([header.root, header.coverage]));
      for (const part of parts) hash.update(new Uint8Array(part));
      catalogDigest = hash.digest("hex");
      stamp = proofFor(device, header, catalogDigest);
      if (matches(device, header.batch.total, stamp, store)) {
        return publish(device, { ok: true, written: 0, changed: [], catalogDigest });
      }
    }
    const live = [];
    for (const id of rooms.map.keys()) if (!canRemove(rooms, accountId, deviceId, id)) live.push(id);
    let confirmed, prepared;
    const outcome = await rooms.catalogImports.submit({
      file: store.file, version, accountId, projects, policy: store.policy, header, parts, stamp, protectedIds: live,
      scope: { platform, root: header.root, coverage: header.coverage }, inventoryAfter: group?.after,
    }, summary => {
      if (!current()) return "device_mismatch";
      if (version !== index.sessionRevision(accountId, deviceId)) return "stale_revision";
      if (summary.restored.some(id => rooms.cleanup?.has(accountId, deviceId, id))) return "restore_unavailable";
      const ids = summary.tombstoned;
      if (ids.length) {
        if (ids.some(id => !canRemove(rooms, accountId, deviceId, id))) return "session_in_use";
        if (rooms.cleanup && !rooms.cleanup.begin(accountId, deviceId, ids)) return "cleanup_unavailable";
        confirmed = ids;
      }
      prepared = summary;
      return null;
    });
    if (!prepared) return outcome; // The worker never received permission to commit.
    // COMMIT can precede a worker exit. Invalidate whichever handle is
    // current before even the policy read, which can fail independently.
    index.catalogs.invalidate(store.file);
    let latest;
    function failed(reason) {
      rooms.archiveCache.drop(device);
      if (!owner() || rooms.shuttingDown) return { ok: false, reason };
      // A later retry may hit the new proof. Notify the original account
      // of a durable change without starting reads on a replacement host.
      const committed = outcome.ok || (latest?.revision === prepared.revision && prepared.revision !== version);
      return publish(device, { ok: false, reason, libraryChanged: committed && prepared.libraryChanged }, confirmed);
    }
    try { latest = index.sessionCatalog(accountId, deviceId); }
    catch { return failed("write_failed"); }
    if (!current()) return failed("device_mismatch");
    if (latest.revision !== prepared.revision) return failed(outcome.reason || "stale_revision");
    if (!outcome.ok) {
      // A unique new revision proves the prepared rows reached disk even
      // if the worker died before replying. Keep the sequence retryable.
      rooms.archiveCache.drop(device);
      if (latest.revision !== version) publish(device, { ...prepared, changed: [] }, confirmed);
      return outcome;
    }
    if (outcome.written) {
      // Keep untouched previews only on this same connection and grant,
      // after verifying the committed revision and complete edit list.
      if (outcome.changedIds?.length === outcome.written) {
        for (const id of outcome.changedIds) rooms.archiveCache.forget(device, id);
      } else rooms.archiveCache.drop(device);
    }
    if (group) group.commit(latest.revision, outcome.lastId);
    if (stamp && matches(device, header.inventory?.total ?? header.batch.total, stamp, latest)) {
      outcome.catalogDigest = catalogDigest;
    }
    outcome.changed = [];
    return publish(device, outcome, confirmed);
  }

  function receive(frame, bytes, raw) {
    const { deviceId } = frame;
    const device = devices.get(deviceId);
    if (socket._deviceId !== deviceId || device?.conn !== socket || !device.accountId ||
        (socket._state.accountId && device.accountId !== socket._state.accountId)) {
      discard();
      send(socket, errorFrame("device_mismatch", "Only the registered computer can publish its session list"), config);
      return;
    }
    if (device.accessFailed || (device.sessionPolicy?.mode === "projects" && frame.coverage !== "listed")) {
      const code = device.accessFailed ? "access_changed" : "session_outside_root";
      if (!batch.refuse(frame, code)) send(socket, errorFrame(code), config);
      return;
    }
    try {
      batch.accept(frame, bytes, () => index.sessionRevision(device.accountId, deviceId),
        input => commit(device, input), {
          raw, warm: () => rooms.catalogImports.warm(), bulk: bulk.bind(null, device), verify: verify.bind(null, device),
          totalRows: () => index.sessionCatalog(device.accountId, deviceId).total,
        });
    } catch (error) {
      if (!batch.refuse(frame, "write_failed")) send(socket, errorFrame("server_error"), config);
      log("session index unavailable", error.code || "internal");
    }
  }

  function changed(frame) {
    const room = socket._room;
    if (!catalogHint.is(frame) || !room?.online || room.local !== socket ||
        room.id !== frame.sessionId || room.deviceId !== frame.deviceId ||
        (socket._state.accountId && socket._state.accountId !== room.accountId)) return;
    hint(devices.get(frame.deviceId), room.accountId, room.id, config);
  }

  return { receive, changed, policy, discard };
}

module.exports = { openCatalog };
