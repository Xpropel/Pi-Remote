"use strict";
const { randomBytes } = require("node:crypto");
const { cleanViewerPubKeys } = require("../pairing");
const { keyFingerprint } = require("../util");
const { send, errorFrame } = require("../wire");
const { ReadFailure } = require("./replies");

const reference = () => randomBytes(16).toString("hex");
const newestFirst = (a, b) => Number(!!a.revokedAt) - Number(!!b.revokedAt) ||
  b.createdAt - a.createdAt || a.viewerId.localeCompare(b.viewerId);

// A verified registry replaces a row object only after the change reaches
// disk. Bind each confirmation to that object for this relay boot. A
// replacement using the same viewer id never reuses its predecessor's ref.
class ViewerDirectory {
  constructor(context, withdrawOffers) {
    this.context = context;
    this.withdrawOffers = withdrawOffers;
    this.registrations = new WeakMap();
    this.pages = new WeakMap();
  }

  registration(row) {
    let tag = this.registrations.get(row);
    if (!tag) this.registrations.set(row, tag = reference());
    return tag;
  }

  page({ rooms, index, accountId }, params) {
    const { ifAccountId, ifBoot, limit = 40, cursor } = params;
    if (ifAccountId !== accountId) throw new ReadFailure("session_switched");
    if (ifBoot !== rooms.boot) throw new ReadFailure("stale_generation");
    // Validate storage on every read, including between pages. Cache only
    // the sorted order of that revision. Compute fingerprints and presence
    // for the current page instead of rebuilding every roster entry.
    const { version, rows } = index.viewerRecords(accountId);
    let snapshot = this.pages.get(version);
    if (!snapshot) {
      snapshot = { revision: reference(), order: [...rows].sort(newestFirst) };
      this.pages.set(version, snapshot);
    }
    const { revision, order } = snapshot;
    const total = order.length;
    const offset = cursor ? Number(cursor.split(".")[1]) : 0;
    if (cursor && (!cursor.startsWith(revision + ".") || offset >= total)) throw new ReadFailure("stale_cursor");
    const page = order.slice(offset, offset + limit);
    const online = this.context.contentKeys.viewerPresence(accountId, page);
    const viewers = page.map(row => ({
      viewerId: row.viewerId, registration: this.registration(row),
      name: typeof row.name === "string" ? row.name.slice(0, 64) : "",
      keyFp: row.signPub ? keyFingerprint(row.signPub) : null,
      admin: row.admin === true, createdAt: Number(row.createdAt) || 0,
      revokedAt: row.revokedAt || null, online: !row.revokedAt && online.has(row.viewerId),
    }));
    const end = offset + viewers.length;
    return { accountId, boot: rooms.boot, revision, offset, total, viewers,
      nextCursor: end < total ? revision + "." + end : null };
  }

  register({ index, accountId }, params) {
    const { viewerId, admin } = params;
    const pubs = cleanViewerPubKeys(params);
    if (!pubs) throw new ReadFailure("bad_args");
    const previous = index.getViewerRow(accountId, viewerId);
    const name = params.name?.trim();
    let saved = previous;
    if (previous && !previous.revokedAt) {
      if (previous.signPub !== pubs.signPub || previous.boxPub !== pubs.boxPub) throw new ReadFailure("device_mismatch");
      // A first enrollment may have lost its receipt. Retrying it cannot
      // restore a role or a name changed by a different administrator.
      if ((admin !== undefined && admin !== (previous.admin === true)) ||
          (name && name !== previous.name)) throw new ReadFailure("access_changed");
    } else {
      if (previous?.signPub === pubs.signPub) throw new ReadFailure("device_revoked");
      const result = index.upsertViewer(accountId, {
        viewerId, ...pubs, ...(name && { name }), admin: admin === true,
        ...(previous?.revokedAt && { revokedAt: null }),
      });
      if (!result?.ok || result.stale || !result.row) throw new ReadFailure("server_error");
      saved = result.row;
    }
    return { viewerId, registration: this.registration(saved), keyFp: keyFingerprint(pubs.signPub), admin: saved.admin === true };
  }

  update({ index, accountId, rooms, config }, { viewerId, ifRegistration, name, admin }) {
    const row = index.getViewerRow(accountId, viewerId);
    if (!row || row.revokedAt || this.registration(row) !== ifRegistration) throw new ReadFailure("access_changed");
    const label = name.trim();
    const changedRole = (row.admin === true) !== admin;
    let saved = row;
    if (changedRole || label !== (row.name || "")) {
      const result = index.upsertViewer(accountId, { viewerId, name: label, admin });
      if (!result?.ok || result.stale || !result.row) throw new ReadFailure("server_error");
      saved = result.row;
    }
    if (changedRole) {
      if (!admin) this.withdrawOffers(accountId, viewerId);
      const change = { type: "update", op: "viewer.access", data: { accountId, viewerId, viewerAdmin: admin } };
      for (const peer of rooms.viewers) {
        const identity = peer._state;
        if (identity?.auth === "key" && identity.viewerId === viewerId && identity.accountId === accountId) {
          send(peer, change, config);
        }
      }
    }
    return { viewerId, registration: this.registration(saved), name: label, admin };
  }

  revoke({ rooms, index, accountId, config }, { viewerId, ifRegistration }) {
    const previous = index.getViewerRow(accountId, viewerId);
    if (!previous) throw new ReadFailure("not_found");
    if (previous.revokedAt || this.registration(previous) !== ifRegistration) throw new ReadFailure("access_changed");
    const result = index.upsertViewer(accountId, { viewerId, revokedAt: Date.now() });
    if (!result?.ok || result.stale || !result.row?.revokedAt) throw new ReadFailure("server_error");
    this.withdrawOffers(accountId, viewerId);
    this.context.contentKeys.revoke("viewer", accountId, viewerId);
    let closed = 0;
    for (const peer of [...rooms.viewers]) {
      const identity = peer._state;
      if (identity?.accountId !== accountId || identity.viewerId !== viewerId) continue;
      send(peer, errorFrame("device_revoked"), config);
      try { peer.close(4003, "viewer revoked"); } catch {}
      closed++;
    }
    // Revocation cuts off sign-in. Locally held copies of the content key
    // are still usable, so the caller must show the rotation warning.
    return { viewerId, registration: ifRegistration, closed, ackRotationRequired: true };
  }
}

module.exports = { ViewerDirectory };
