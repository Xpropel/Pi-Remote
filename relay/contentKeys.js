"use strict";

const { isAckFp } = require("./acktrack");
const { b64buf } = require("./pairing");
const { limits } = require("./protocol.json");
const { keyFingerprint } = require("./util");
const { send, errorFrame } = require("./wire");

// Only opaque, canonical envelopes cross the relay. Sender and account
// always come from the authenticated session. Rotation is explicit and
// retains its previous-key binding end to end.
function grantFields(frame) {
  if (!frame || typeof frame !== "object" || Array.isArray(frame) || !isAckFp(frame.to)) return null;
  const { nonce, ct, purpose, supersedes } = frame;
  const iv = b64buf(nonce);
  if (iv?.length !== 12 || iv.toString("base64") !== nonce) return null;
  const blob = b64buf(ct);
  if (!blob || blob.length < 17 || blob.length > limits.wrappedKeyMaxBytes || blob.toString("base64") !== ct) return null;
  const grant = { to: frame.to, nonce, ct };
  if (purpose === undefined && supersedes === undefined) return grant;
  return purpose === "rotation" && isAckFp(supersedes) ? { ...grant, purpose, supersedes } : null;
}

const sender = endpoint => ({
  accountId: endpoint.accountId, from: endpoint.fp, fromBoxPub: endpoint.boxPub,
});

function matchesViewer(peer, row) {
  const { ws } = peer;
  const state = ws._state;
  return ws.readyState === 1 && state?.authed && state.auth === "key" && state.accountId === peer.accountId &&
    state.viewerId === peer.id && !!peer.signPub && !!peer.boxPub && row && !row.revokedAt &&
    row.signPub === peer.signPub && row.boxPub === peer.boxPub;
}

// One entry per live connection which proved its identity. The roster
// can change while a window is open. Check both public keys again before
// routing or reporting. An ID claimed by a room is never evidence of a
// key login. A waiting endpoint retains no key, request body or timer.
class ContentKeys {
  constructor(index, config, tracker) {
    this.index = index;
    this.config = config;
    this.tracker = tracker;
    this.clients = new Map();
    this.waiting = new Set();
  }

  register(ws, kind, id, { signPub, boxPub }) {
    const state = ws._state;
    const info = {
      ws, id, kind, accountId: state.accountId, signPub, boxPub, fp: keyFingerprint(signPub),
      label: kind + ":" + id + "#" + state.connId, delegate: null,
    };
    this.clients.set(ws, info);
  }

  current(ws) {
    const peer = this.clients.get(ws);
    const state = ws?._state;
    if (!peer || ws.readyState !== 1 || !state?.authed || state.auth !== "key" ||
        state.accountId !== peer.accountId || !peer.signPub || !peer.boxPub) return null;
    if (peer.kind === "viewer") {
      if (state.viewerId !== peer.id) return null;
      const row = this.index.getViewerRow(peer.accountId, peer.id);
      return matchesViewer(peer, row) ? peer : null;
    }
    if (state.boundDeviceId !== peer.id) return null;
    const keys = this.index.getDeviceRow(peer.accountId, peer.id)?.keys;
    return keys?.sign?.pub === peer.signPub && !keys.sign.revokedAt && keys.box?.pub === peer.boxPub ? peer : null;
  }

  // Presence is display-only. Use exactly the page of registrations
  // verified by this read, without opening a credential file per socket.
  // Issuance and content delivery always perform their own current() check.
  viewerPresence(accountId, page) {
    const online = new Set();
    if (!this.clients.size || !page.length) return online;
    const rows = new Map(page.map(row => [row.viewerId, row]));
    for (const peer of this.clients.values()) {
      if (peer.kind !== "viewer" || peer.accountId !== accountId || !rows.has(peer.id)) continue;
      if (!matchesViewer(peer, rows.get(peer.id))) continue;
      online.add(peer.id);
      rows.delete(peer.id);
      if (!rows.size) break;
    }
    return online;
  }

  *online(accountId) {
    for (const peer of this.clients.values()) {
      if (peer.accountId === accountId && this.current(peer.ws)) yield peer;
    }
  }

  forget(ws) {
    const peer = this.clients.get(ws);
    if (!peer) return;
    const { accountId, label } = peer;
    this.clients.delete(ws);
    this.waiting.delete(peer);
    this.tracker.forget(accountId, label);
    delete ws._state.ackFp;
    this.resume(accountId);
  }

  revoke(kind, accountId, id) {
    for (const [ws, peer] of this.clients) {
      if (peer.kind !== kind || peer.accountId !== accountId || peer.id !== id) continue;
      this.clients.delete(ws);
      this.waiting.delete(peer);
      delete ws._state.ackFp;
    }
    this.tracker.forgetPrefix(accountId, kind + ":" + id + "#");
    this.resume(accountId);
  }

  // A single computer can have an attach connection and many Pi
  // processes. One holder answers for each waiting identity. Reassign
  // immediately if the chosen holder disappears before completion.
  // State is bounded by live requests and disappears on disconnect.
  resume(accountId) {
    if (!this.waiting.size) return;
    try {
      const known = this.tracker.knownAckFp(accountId);
      const holders = [];
      const groups = new Map();
      let conflict = false;
      for (const peer of this.online(accountId)) {
        if (peer.ws._state.ackFp) {
          if (peer.ws._state.ackFp === known) holders.push(peer);
          else conflict = true;
          continue;
        }
        if (!this.waiting.has(peer)) continue;
        const key = peer.fp + ":" + peer.boxPub;
        let group = groups.get(key);
        if (!group) groups.set(key, group = []);
        group.push(peer);
      }
      for (const peers of groups.values()) {
        const source = peers[0];
        let selected = source.delegate;
        if (!holders.includes(selected)) {
          selected = null;
          for (const holder of holders) {
            if (holder.fp === source.fp) continue;
            if (send(holder.ws, { type: "content_key_request", ...sender(source) }, this.config)) {
              selected = holder;
              break;
            }
          }
        }
        for (const peer of peers) peer.delegate = selected;
      }
      if (conflict) return "key_mismatch";
    } catch {
      // Never deliver on a stale roster or let a read failure interrupt
      // close/revocation. A later report or fresh login can try again.
      return "offline";
    }
  }

  // Cross-check an optional first grant before consuming the pairing
  // code. An operator can still approve a new identity without a grant.
  pairing(ws, accountId, recipient, raw) {
    if (raw == null) return {};
    let source;
    try { source = this.current(ws); }
    catch { return { code: "server_error" }; }
    if (source?.kind !== "viewer" || source.accountId !== accountId || !ws._state.ackFp) {
      return { code: "crypto_required" };
    }
    const grant = grantFields(raw);
    if (!grant || grant.purpose || !recipient?.signPub || grant.to !== keyFingerprint(recipient.signPub)) {
      return { code: "bad_args" };
    }
    if (this.tracker.knownAckFp(accountId) !== ws._state.ackFp) return { code: "key_mismatch" };
    return { contentKeyGrant: { ...grant, ...sender(source) } };
  }

  request(source) {
    if (source.ws._state.ackFp) return "key_mismatch";
    if (this.waiting.has(source)) return;
    this.waiting.add(source);
    const code = this.resume(source.accountId);
    return source.delegate ? undefined : code || "offline";
  }

  report(source, fingerprint) {
    if (!isAckFp(fingerprint)) return "bad_args";
    const { ws, accountId } = source;
    if (ws._state.ackFp === fingerprint) return;
    this.index.noteContentKey(accountId);
    this.waiting.delete(source);
    source.delegate = null;
    ws._state.ackFp = fingerprint;
    this.tracker.report(accountId, source.label, fingerprint, frame => send(ws, frame, this.config));
    this.resume(accountId);
  }

  grant(source, raw) {
    const { accountId, ws } = source;
    const grant = grantFields(raw);
    if (!grant) return "bad_args";
    if (!ws._state.ackFp) return "crypto_required";
    if (!grant.purpose && this.tracker.knownAckFp(accountId) !== ws._state.ackFp) return "key_mismatch";
    const frame = { type: "content_key_grant", ...grant, ...sender(source) };
    let delivered = false, conflict = false;
    // One computer can have both an attach and several Pi connections.
    // Every authorized connection for the recipient gets its own copy.
    for (const target of this.online(accountId)) {
      if (target.fp !== grant.to || target.ws === ws) continue;
      const current = target.ws._state.ackFp;
      if ((grant.purpose && !current) || (current && current !== ws._state.ackFp && current !== grant.supersedes)) {
        conflict = true;
        continue;
      }
      if (send(target.ws, frame, this.config)) delivered = true;
    }
    return delivered ? undefined : conflict ? "key_mismatch" : "offline";
  }

  handle(ws, frame) {
    let code;
    try {
      const source = this.current(ws);
      if (!source) code = "device_mismatch";
      else if (frame.type === "ack_report") code = this.report(source, frame.ackFp);
      else if (frame.type === "content_key_request") code = this.request(source);
      else if (frame.type === "content_key_grant") code = this.grant(source, frame);
      else code = "bad_args";
    } catch {
      // Never substitute a cached or missing identity when its backing
      // roster cannot be verified.
      code = "server_error";
    }
    const id = typeof frame.id === "string" && frame.id.length <= 128 ? frame.id : undefined;
    if (code) send(ws, errorFrame(code, undefined, { id }), this.config);
  }
}

module.exports = { ContentKeys };
