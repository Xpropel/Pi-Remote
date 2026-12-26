"use strict";
const { pairCheckDigits, pairCheckDigitsV2, pairSourceBlocked, notePairFailure } = require("../pairing");
const { keyFingerprint } = require("../util");
const { proto } = require("../protocol.json");
const { send } = require("../wire");
const { ReadFailure } = require("./replies");

// A short code opens a review. Approval names only the independent,
// boot-local registration reference returned in that review. Scanning a
// code again, or reusing one after a disconnect, cannot redirect approval.
class PendingLinks {
  constructor(context, expirePending) {
    this.context = context;
    this.expirePending = expirePending;
  }

  waiting({ accountId, source }, code, now) {
    const { pairFailures, pairCodes } = this.context;
    if (pairSourceBlocked(pairFailures, source, now)) throw new ReadFailure("rate_limited");
    const entry = code && pairCodes.get(code);
    if (!entry?.pending || entry.accountId !== accountId) {
      notePairFailure(pairFailures, source, now);
      throw new ReadFailure("pair_invalid");
    }
    if (entry.expiresAt <= now) {
      notePairFailure(pairFailures, source, now);
      pairCodes.delete(code);
      this.expirePending(entry);
      throw new ReadFailure("pair_expired");
    }
    if (entry.pending.ws?.readyState !== 1) {
      pairCodes.delete(code);
      throw new ReadFailure("offline");
    }
    return entry;
  }

  lookup(scope, { code, ifAccountId, ifBoot }) {
    const { accountId, rooms, config } = scope;
    if (ifAccountId !== accountId) throw new ReadFailure("session_switched");
    if (ifBoot !== rooms.boot) throw new ReadFailure("stale_generation");
    const serverTime = Date.now();
    const { pending, expiresAt, pairRef } = this.waiting(scope, code, serverTime);
    const { device, keys, ws } = pending;
    if (!pending.claimed && send(ws, { type: "pair_claimed" }, config)) pending.claimed = true;
    return {
      accountId, boot: rooms.boot, pairRef, serverTime, expiresAt, name: device.name, platform: device.platform,
      checkDigits: keys ? pairCheckDigitsV2(code, keys.signPub, keys.boxPub) : pairCheckDigits(code),
      ...(keys && { keyFp: keyFingerprint(keys.signPub), boxPub: keys.boxPub }),
    };
  }

  approve(scope, socket, { ifPairRef, contentKeyGrant }, now) {
    const { accountId, config } = scope;
    const { pairCodes, contentKeys, issuePairEntry } = this.context;
    let code;
    for (const [value, candidate] of pairCodes) {
      if (candidate.pending && candidate.pairRef === ifPairRef && candidate.accountId === accountId) {
        code = value;
        break;
      }
    }
    const entry = this.waiting(scope, code, now);
    if (typeof issuePairEntry !== "function") throw new ReadFailure("server_error");
    const { device, deviceToken, keys, ws } = entry.pending;
    const pairing = contentKeys.pairing(socket, accountId, keys, contentKeyGrant);
    if (pairing.code) throw new ReadFailure(pairing.code);
    const issued = issuePairEntry({ code, entry, cleaned: device, presentedToken: deviceToken, exceptWs: ws, keys });
    if (!issued.ok) {
      // Storage may be temporarily unavailable. The originating socket
      // still owns this request and its original expiry remains in force.
      if (issued.code === "server_error") throw new ReadFailure(issued.code);
      pairCodes.delete(code);
      send(ws, { type: "pair_result", ok: false, code: issued.code, error: issued.error }, config);
      try { ws.close(1000, "pair done"); } catch {}
      throw new ReadFailure(issued.code);
    }
    const { deviceId } = issued;
    // Credentials only travel to the waiting computer, never to the
    // approver or into the idempotency receipt.
    send(ws, {
      type: "pair_result", proto, ok: true, accountId, deviceId,
      ...(issued.keyRegistered ? { keyRegistered: true, hasKeyHolder: !!issued.hasKeyHolder, ...pairing }
        : { deviceToken: issued.deviceToken }),
    }, config);
    try { ws.close(1000, "pair done"); } catch {}
    return { deviceId, name: device.name, pairRef: ifPairRef };
  }
}

module.exports = { PendingLinks };
