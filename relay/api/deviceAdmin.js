"use strict";
const { createHash, randomUUID } = require("node:crypto");
const { PAIR_CODES_MAX, canonicalJson, newPairCode, formatPairCode } = require("../pairing");
const { boundAccount } = require("../devices");
const { limits } = require("../protocol.json");
const { PendingLinks } = require("./pendingLinks");
const { ViewerDirectory } = require("./viewers");
const { ReadFailure } = require("./replies");

// Registration is deliberately process-local. Changing the relay boot id
// invalidates both the outstanding codes and any delayed request from a
// previous boot. A receipt is only a reference, never another secret store.
const RETRY_WINDOW = 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 4096;

class DeviceAdmin {
  constructor(context, expirePending) {
    this.context = context;
    this.links = new PendingLinks(context, expirePending);
    this.viewers = new ViewerDirectory(context, (account, viewer) => this.withdraw(account, viewer));
    this.expirePending = expirePending;
    this.receipts = new Map();
  }

  apply(scope, socket, frame) {
    const { accountId, rooms } = scope;
    const { op, params, idempotencyKey } = frame;
    if (params.ifAccountId !== accountId) throw new ReadFailure("session_switched");
    if (params.ifBoot !== rooms.boot) throw new ReadFailure("stale_generation");
    const now = Date.now();
    const actor = socket._state.auth === "key" ? socket._state.viewerId : null;
    const key = JSON.stringify([accountId, actor, idempotencyKey]);
    // Matching a lost receipt never requires retaining the grant,
    // public key material or administrator proof.
    const intent = createHash("sha256").update(canonicalJson([op, params])).digest("hex");
    const prior = this.receipts.get(key);
    if (prior && prior.until > now) {
      if (intent !== prior.intent) throw new ReadFailure("idempotency_conflict");
      if (op === "viewers.register" || op === "viewers.update") {
        const row = scope.index.getViewerRow(accountId, params.viewerId);
        if (!row || this.viewers.registration(row) !== prior.data.registration) throw new ReadFailure("access_changed");
      }
      if (op === "pairings.approve") {
        const row = scope.index.getDeviceRow(accountId, prior.data.deviceId);
        if (!row || row.pairRef !== prior.data.pairRef) throw new ReadFailure("access_changed");
      }
      if (op !== "pairings.create") return prior.data;
      if (prior.data.expiresAt <= now) throw new ReadFailure("pair_expired");
      const code = this.find(accountId, prior.data.pairRef);
      if (!code) throw new ReadFailure("already_applied");
      return { ...prior.data, serverTime: now, code: formatPairCode(code) };
    }
    if (this.receipts.size >= MAX_RECEIPTS) {
      for (const [k, row] of this.receipts) if (row.until <= now) this.receipts.delete(k);
      if (this.receipts.size >= MAX_RECEIPTS) throw new ReadFailure("rate_limited");
    }
    const base = { accountId, boot: rooms.boot };
    let data;
    if (op === "viewers.register") {
      data = { ...base, ...this.viewers.register(scope, params) };
    } else if (op === "viewers.update") {
      data = { ...base, ...this.viewers.update(scope, params) };
    } else if (op === "viewers.revoke") {
      data = { ...base, ...this.viewers.revoke(scope, params) };
    } else if (op === "pairings.approve") {
      data = { ...base, ...this.links.approve(scope, socket, params, now) };
    } else if (op === "devices.revoke") {
      data = { ...base, ...this.revoke(scope, params, now) };
    } else {
      const codes = this.context.pairCodes;
      for (const [code, entry] of codes) {
        if (entry.expiresAt > now) continue;
        codes.delete(code);
        this.expirePending(entry);
      }
      if (op === "pairings.cancel") {
        const code = this.find(accountId, params.pairRef);
        data = { ...base, pairRef: params.pairRef, cancelled: !!code && codes.delete(code) };
      } else {
        const old = params.replacePairRef && this.find(accountId, params.replacePairRef);
        // A replacement racing a successful claim cannot mint a second
        // invitation. Validate and allocate before retiring the old code.
        if (params.replacePairRef && !old) throw new ReadFailure("pair_invalid");
        if (!old && codes.size >= PAIR_CODES_MAX) throw new ReadFailure("rate_limited");
        const code = newPairCode(codes);
        const expiresAt = now + (scope.config.pairCodeTtlMs || limits.pairCodeTtlMs);
        const pairRef = randomUUID();
        data = { ...base, pairRef, expiresAt };
        if (old) codes.delete(old);
        codes.set(code, { accountId, issuer: actor, name: params.name?.trim() || "", pairRef, expiresAt });
        this.receipts.set(key, { intent, data, until: Math.max(expiresAt, now + RETRY_WINDOW) });
        return { ...data, serverTime: now, code: formatPairCode(code) };
      }
    }
    this.receipts.set(key, { intent, data, until: now + RETRY_WINDOW });
    return data;
  }

  // A pending offer must not outlive the role that authorized it. The
  // device-initiated QR path has no issuer and is checked on approval.
  withdraw(accountId, viewerId) {
    if (!viewerId) return;
    for (const [code, offer] of this.context.pairCodes) {
      if (offer.accountId === accountId && !offer.pending && offer.issuer === viewerId) {
        this.context.pairCodes.delete(code);
      }
    }
  }

  find(accountId, pairRef) {
    for (const [code, item] of this.context.pairCodes) {
      if (!item.pending && item.accountId === accountId && item.pairRef === pairRef) return code;
    }
    return null;
  }

  revoke({ index, rooms, devices, accountId, config }, { deviceId, ifPairRef }, now) {
    if (boundAccount(index, devices, deviceId, config.accountId) !== accountId) throw new ReadFailure("no_device");
    const row = index.getDeviceRow(accountId, deviceId);
    if (!row && !devices.has(deviceId) && !index.hasDeviceToken(accountId, deviceId)) throw new ReadFailure("no_device");
    if ((row?.pairRef || null) !== ifPairRef) throw new ReadFailure("access_changed");
    const revoked = index.revokeDeviceTokens(accountId, deviceId, now, () => {
      const active = row?.keys?.sign?.pub && !row.keys.sign.revokedAt;
      if (active || row?.pairRef) {
        index.upsertDevice(accountId, {
          id: deviceId, pairRef: null,
          ...(active ? { keys: { ...row.keys, sign: { ...row.keys.sign, revokedAt: now } } } : {}),
        });
      }
    });
    this.context.contentKeys.revoke("device", accountId, deviceId);
    const closed = this.context.dropDevice(deviceId);
    rooms.broadcastRoomList();
    return { deviceId, pairRef: ifPairRef, revoked, closed };
  }
}

module.exports = { DeviceAdmin };
