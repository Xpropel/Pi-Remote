"use strict";
// A relay may exit after ws.send and before the host emits its first
// receipt. Keep the handoff across restarts without persisting commands,
// plaintext cids or results. One writer owns the accounts directory.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { syncParent, ensureParent, sameRevision } = require("./metadata");
const { log } = require("./util");

const MAX_CLAIMS = 4096;
const COMPACT_AFTER = MAX_CLAIMS + 512;
const MAX_BYTES = COMPACT_AFTER * 96;
const fileOf = file => file.slice(0, -5) + ".sends";
const lineFor = (digest, at) => JSON.stringify([digest, at]) + "\n";

function readRow(line) {
  const row = JSON.parse(line);
  if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" ||
      !/^[\w-]{43}$/.test(row[0]) || !Number.isSafeInteger(row[1]) || !row[1]) {
    throw new Error("invalid send ledger entry");
  }
  return row;
}

// A copied ledger can have an older timestamp than its contents. Never
// discard a recent handoff or try to repair a partial row during a sweep.
function expiredLedger(file, size, cutoff) {
  if (size > MAX_BYTES) return false;
  const rows = fs.readFileSync(file, "utf8").split("\n");
  if (rows.at(-1) === "") rows.pop();
  return rows.every(line => Math.abs(readRow(line)[1]) <= cutoff);
}

class SendLedger {
  constructor(file, ttl) {
    this.file = fileOf(file);
    this.scope = path.basename(path.dirname(path.dirname(file))) + "/" + path.basename(file);
    this.ttl = ttl;
    this.current = new Map();
    this.loaded = false;
    this.warning = false;
    this._deferredReleases = new Map();
  }

  _digest(cid) {
    return crypto.createHash("sha256").update(this.scope + "\n" + cid).digest("base64url");
  }

  _stat() {
    const info = fs.lstatSync(this.file, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1 || info.size > MAX_BYTES)) throw new Error("invalid send ledger");
    return info;
  }

  _load(now) {
    const info = this._stat();
    if (this.loaded && sameRevision(info, this.revision)) return;
    const body = info ? fs.readFileSync(this.file, "utf8") : "";
    if (!sameRevision(info, this._stat())) throw new Error("send ledger changed during read");
    // Keep a complete last row even without its newline. Only a strict
    // prefix of this log's own row format is safe to treat as a torn write.
    const lines = body.split("\n");
    const partial = lines.pop();
    if (partial?.endsWith("]")) lines.push(partial);
    else if (partial && !/^\[(?:"(?:[\w-]{0,42}|[\w-]{43}(?:"(?:,-?\d{0,16})?)?))?$/.test(partial)) {
      throw new Error("unrecognized send ledger tail");
    }
    const current = new Map();
    for (const line of lines) {
      const [digest, at] = readRow(line);
      if (at < 0) current.delete(digest);
      else if (now - at < this.ttl) current.set(digest, { at });
    }
    if (current.size > MAX_CLAIMS) throw new Error("send ledger too large");
    // A restore or sync client can replace a file while the server is up.
    // Missing data must not make an unresolved send look new. Reuse the
    // original object so an outstanding, explicit rejection can release it.
    for (const [digest, prior] of this.current) {
      if (now - prior.at >= this.ttl) continue;
      const saved = current.get(digest);
      // A release can be visible after rename even when its directory
      // sync failed. Only that exact rejection may already be absent.
      const released = !saved && this._deferredReleases.get(digest) === prior;
      if (!released && saved?.at !== prior.at) throw new Error("recent handoffs missing");
      current.set(digest, prior);
    }
    const appliedDeferred = [];
    for (const [digest, claim] of this._deferredReleases) {
      if (current.get(digest) === claim) {
        current.delete(digest);
        appliedDeferred.push([digest, claim]);
      }
    }
    this.revision = info;
    this.current = current;
    this.bytes = Buffer.byteLength(body);
    this.rows = lines.length;
    if (partial || appliedDeferred.length || this.rows >= COMPACT_AFTER) {
      try {
        this._compact();
      } catch (error) {
        for (const [digest, claim] of appliedDeferred) this.current.set(digest, claim);
        throw error;
      }
      this._deferredReleases.clear();
    } else if (this._deferredReleases.size) {
      this._deferredReleases.clear();
    }
    this.loaded = true;
  }

  _compact() {
    const tmp = this.file + "." + crypto.randomUUID() + ".tmp";
    try {
      const body = Array.from(this.current, ([digest, claim]) => lineFor(digest, claim.at)).join("");
      fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx", flush: true });
      const size = Buffer.byteLength(body);
      if (fs.statSync(tmp).size !== size) throw new Error("short ledger rewrite");
      if (!sameRevision(this.revision, this._stat())) throw new Error("send ledger changed during compaction");
      fs.renameSync(tmp, this.file);
      this.revision = this._stat();
      syncParent(this.file);
      this.bytes = size;
      this.rows = this.current.size;
    } catch (error) {
      if (error.code !== "EEXIST") {
        try { fs.unlinkSync(tmp); } catch {}
      }
      throw error;
    }
  }

  _failed(error) {
    if (!this.warning) log("unable to verify message handoffs:", error.code || "io");
    this.loaded = false;
    this.warning = true;
  }

  // Stage the updated ledger in a sibling temp file so the live ledger is
  // never modified before fsync succeeds and is never held open across an
  // async fsync (allowing atomic external replacements on Windows too).
  _append(digest, at, defer = false, claim = null) {
    if (at < 0 && this.syncing) {
      if (claim) this._deferredReleases.set(digest, claim);
      return true;
    }
    let fd;
    let tmp = null;
    let keepTmp = false;
    try {
      const priorRevision = this._stat();
      if (!sameRevision(this.revision, priorRevision)) throw new Error("send ledger changed before append");
      ensureParent(this.file);
      const rows = [];
      let rowCount = 0;
      for (const [key, claim] of this.current) {
        if (at < 0 && key === digest) continue;
        rows.push(lineFor(key, claim.at));
        rowCount++;
      }
      if (at > 0) {
        rows.push(lineFor(digest, at));
        rowCount++;
      }
      const body = rows.join("");
      const size = Buffer.byteLength(body);
      tmp = this.file + "." + crypto.randomUUID() + ".tmp";
      const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
      fd = fs.openSync(tmp, flags, 0o600);
      if (size) fs.appendFileSync(fd, body);
      const staged = fs.fstatSync(fd);
      if (staged.size !== size) throw new Error("short ledger append");
      const update = { size, rowCount, digest, claim };
      if (!defer) {
        const open = fd;
        fd = null;
        try { fs.fsyncSync(open); } finally { fs.closeSync(open); }
        this._verifyRevision(priorRevision);
        fs.renameSync(tmp, this.file);
        tmp = null;
        this._installed(update);
        return true;
      }
      this.syncing = true;
      keepTmp = true;
      return this._flush(fd, tmp, priorRevision, update);
    } catch (error) {
      if (fd != null) try { fs.closeSync(fd); } catch {}
      if (tmp && !keepTmp && error.code !== "EEXIST") {
        try { fs.unlinkSync(tmp); } catch {}
      }
      this._failed(error);
      return false;
    }
  }

  _verifyRevision(expected) {
    const now = this._stat();
    if (!sameRevision(now, expected)) throw new Error("ledger replaced during flush");
  }

  _installed({ size, rowCount, digest, claim }) {
    try {
      this.revision = this._stat();
      syncParent(this.file);
    } catch (error) {
      // The rename succeeded. This request was either never dispatched
      // or explicitly rejected. Reconcile only this claim when the
      // ledger can next be verified.
      if (claim) {
        this.current.set(digest, claim);
        this._deferredReleases.set(digest, claim);
      }
      throw error;
    }
    this.bytes = size;
    this.rows = rowCount;
    this.warning = false;
  }

  _flushDeferredReleases() {
    if (!this._deferredReleases.size) return;
    const removed = [];
    for (const [digest, claim] of this._deferredReleases) {
      if (this.current.get(digest) === claim) {
        this.current.delete(digest);
        removed.push([digest, claim]);
      }
    }
    try {
      if (removed.length) this._compact();
      this._deferredReleases.clear();
    } catch (error) {
      for (const [digest, claim] of removed) this.current.set(digest, claim);
      this._failed(error);
    }
  }

  async _flush(fd, tmp, priorRevision, update) {
    let committed = false;
    try {
      try {
        await new Promise((resolve, reject) => fs.fsync(fd, error => error ? reject(error) : resolve()));
      } finally { fs.closeSync(fd); }
      if (!this.loaded) return false;
      this._verifyRevision(priorRevision);
      fs.renameSync(tmp, this.file);
      committed = true;
      this._installed(update);
      return true;
    } catch (error) {
      this._failed(error);
      return false;
    } finally {
      this.syncing = false;
      if (!committed) {
        try { fs.unlinkSync(tmp); } catch {}
      } else if (this.loaded && this._deferredReleases.size) {
        this._flushDeferredReleases();
      }
    }
  }

  _prune(now) {
    for (const [digest, claim] of this.current) {
      if (now - claim.at >= this.ttl) this.current.delete(digest);
    }
  }

  // The browser may switch from prompt to steer or legacy message on a
  // retry. Scope all three by cid, regardless of their command cache keys.
  claim(cid, now, defer = false) {
    if (this.syncing) return { state: "failed" };
    try { this._load(now); }
    catch (error) {
      this._failed(error);
      return { state: "unknown" };
    }
    const digest = this._digest(cid);
    const previous = this.current.get(digest);
    if (previous && now - previous.at < this.ttl) return { state: "duplicate" };
    if (this.current.size >= MAX_CLAIMS) this._prune(now);
    if (this.current.size >= MAX_CLAIMS) return { state: "full" };
    const claim = { at: now };
    const saved = this._append(digest, now, defer, claim);
    if (!saved) return { state: "failed" };
    this.current.set(digest, claim);
    return {
      state: "reserved",
      // Failed durability prevents dispatch. Keep the old handoffs, but
      // don't require a restored file to include the never-sent write.
      ...(defer ? { ready: saved.then(ok => {
        if (!ok && this.current.get(digest) === claim && this._deferredReleases.get(digest) !== claim) {
          this.current.delete(digest);
        }
        return ok;
      }) } : {}),
      onResult: result => {
        // A late rejection from an earlier attempt cannot release a new
        // claim or recreate a ledger that a deletion has invalidated.
        if (result.ok || result.code === "result_unknown" || result.code === "timeout") return;
        if (this.current.get(digest) !== claim) return;
        if (!this.loaded) {
          // Another write may have failed before this rejection arrived.
          this._deferredReleases.set(digest, claim);
          try { this._load(now); } catch (error) { this._failed(error); }
          return;
        }
        const ok = this._append(digest, -now, false, claim);
        if (!ok) this._deferredReleases.set(digest, claim);
        else if (this._deferredReleases.get(digest) !== claim) this.current.delete(digest);
      },
    };
  }

  sweep(now) {
    if (!this.loaded || this.syncing) return;
    this._prune(now);
    if (this.current.size === this.rows) return;
    try { this._compact(); }
    catch (error) { this._failed(error); }
  }

  clear() {
    this.loaded = false;
    this.revision = undefined;
    this.bytes = 0;
    this.rows = 0;
    this._deferredReleases.clear();
    this.current.clear();
  }
}

module.exports = { SendLedger, fileOf, expiredLedger, MAX_CLAIMS };
