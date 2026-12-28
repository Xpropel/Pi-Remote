"use strict";
// A relay may exit after ws.send and before the host emits its first
// receipt. Keep the handoff across restarts without persisting commands,
// plaintext cids or results. One writer owns the accounts directory.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { syncParent, ensureParent, sameRevision } = require("./metadata");
const { fileErrorCode, log } = require("./util");

/**
 * @typedef {{at: number}} Claim
 * @typedef {{body: string, rowCount: number, digest: string, claim: Claim | null, staged: fs.Stats}} Update
 * @typedef {{state: "failed" | "unknown" | "duplicate" | "full"} |
 *   {state: "reserved", ready?: Promise<boolean>, onResult: (result: {ok: boolean, code?: string}) => void}} Reservation
 */

const MAX_CLAIMS = 4096;
const COMPACT_AFTER = MAX_CLAIMS + 512;
const MAX_BYTES = COMPACT_AFTER * 96;
/** @param {string} file */
const fileOf = file => file.slice(0, -5) + ".sends";
/** @param {string} digest @param {number} at */
const lineFor = (digest, at) => JSON.stringify([digest, at]) + "\n";

/** @param {string} line @returns {[string, number]} */
function readRow(line) {
  const row = /** @type {unknown} */ (JSON.parse(line));
  if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" ||
      !/^[\w-]{43}$/.test(row[0]) || typeof row[1] !== "number" || !Number.isSafeInteger(row[1]) || !row[1]) {
    throw new Error("invalid send ledger entry");
  }
  return [row[0], row[1]];
}

// A copied ledger can have an older timestamp than its contents. Never
// discard a recent handoff or try to repair a partial row during a sweep.
/** @param {string} file @param {number} size @param {number} cutoff */
function expiredLedger(file, size, cutoff) {
  if (size > MAX_BYTES) return false;
  const rows = fs.readFileSync(file, "utf8").split("\n");
  if (rows.at(-1) === "") rows.pop();
  return rows.every(line => Math.abs(readRow(line)[1]) <= cutoff);
}

// The whole relay shares one log's worth of encoded ASCII rows. The
// object returned by stat after a successful install is the cache key,
// so a replacement or a different room cannot reuse the snapshot.
// Entries never own a ledger, room or socket.
class SendSnapshots {
  constructor() {
    /** @type {Map<fs.Stats, string>} */
    this.entries = new Map();
    this.bytes = 0;
  }

  /** @param {fs.Stats | undefined} revision */
  take(revision) {
    const body = revision && this.entries.get(revision);
    if (body && revision) {
      this.entries.delete(revision);
      this.bytes -= body.length;
    }
    return body;
  }

  /** @param {fs.Stats} revision @param {string} body */
  remember(revision, body) {
    // Small rooms cost little to re-encode. Keep space for busy ones.
    if (body.length < 4096 || body.length > MAX_BYTES) return;
    this.take(revision);
    for (const key of this.entries.keys()) {
      if (this.bytes + body.length <= MAX_BYTES) break;
      this.take(key);
    }
    this.entries.set(revision, body);
    this.bytes += body.length;
  }

  clear() {
    this.entries.clear();
    this.bytes = 0;
  }
}

class SendLedger {
  /** @param {string} file @param {number} ttl @param {SendSnapshots} [snapshots] */
  constructor(file, ttl, snapshots = new SendSnapshots()) {
    this.file = fileOf(file);
    this.scope = path.basename(path.dirname(path.dirname(file))) + "/" + path.basename(file);
    this.ttl = ttl;
    /** @type {Map<string, Claim>} */
    this.current = new Map();
    /** @type {fs.Stats | undefined} */
    this.revision = undefined;
    this.rows = 0;
    this.bytes = 0;
    this.syncing = false;
    this.snapshots = snapshots;
    this.loaded = false;
    this.warning = false;
    /** @type {Map<string, Claim>} */
    this._deferredReleases = new Map();
  }

  /** @param {string} cid */
  _digest(cid) {
    return crypto.createHash("sha256").update(this.scope + "\n" + cid).digest("base64url");
  }

  _stat() {
    const info = fs.lstatSync(this.file, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1 || info.size > MAX_BYTES)) throw new Error("invalid send ledger");
    return info;
  }

  /** @param {number} now */
  _load(now) {
    const info = this._stat();
    if (this.loaded && sameRevision(info, this.revision)) return;
    this.snapshots.take(this.revision);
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
    /** @type {Map<string, Claim>} */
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
    /** @type {[string, Claim][]} */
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
    this.snapshots.take(this.revision);
    const tmp = this.file + "." + crypto.randomUUID() + ".tmp";
    try {
      const body = Array.from(this.current, ([digest, claim]) => lineFor(digest, claim.at)).join("");
      fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx", flush: true });
      const size = Buffer.byteLength(body);
      const staged = fs.lstatSync(tmp);
      if (!staged.isFile() || staged.nlink !== 1 || staged.size !== size) throw new Error("short ledger rewrite");
      if (!sameRevision(this.revision, this._stat())) throw new Error("send ledger changed during compaction");
      fs.renameSync(tmp, this.file);
      this._confirmInstall(staged);
      this.bytes = size;
      this.rows = this.current.size;
    } catch (error) {
      if (fileErrorCode(error) !== "EEXIST") {
        try { fs.unlinkSync(tmp); } catch {}
      }
      throw error;
    }
  }

  /** @param {unknown} error */
  _failed(error) {
    if (!this.warning) log("unable to verify message handoffs:", fileErrorCode(error) || "io");
    this.loaded = false;
    this.warning = true;
  }

  // Stage the updated ledger in a sibling temp file so the live ledger is
  // never modified before fsync succeeds and is never held open across an
  // async fsync (allowing atomic external replacements on Windows too).
  /** @param {string} digest @param {number} at @param {boolean} [defer] @param {Claim | null} [claim] @returns {boolean | Promise<boolean>} */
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
      const replacing = this.current.has(digest);
      const rowCount = this.current.size - Number(replacing) + Number(at > 0);
      let body;
      const previous = this.snapshots.take(this.revision);
      if (previous && at > 0 && !replacing && this.current.size === this.rows) {
        body = previous + lineFor(digest, at);
      } else {
        const rows = [];
        for (const [key, prior] of this.current) {
          // An expired ID can be reused before the next periodic sweep.
          if (key !== digest) rows.push(lineFor(key, prior.at));
        }
        if (at > 0) rows.push(lineFor(digest, at));
        body = rows.join("");
      }
      const size = Buffer.byteLength(body);
      tmp = this.file + "." + crypto.randomUUID() + ".tmp";
      const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
      fd = fs.openSync(tmp, flags, 0o600);
      if (size) fs.appendFileSync(fd, body);
      const staged = fs.fstatSync(fd);
      if (staged.size !== size) throw new Error("short ledger append");
      const update = { body, rowCount, digest, claim, staged };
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
      if (tmp && !keepTmp && fileErrorCode(error) !== "EEXIST") {
        try { fs.unlinkSync(tmp); } catch {}
      }
      this._failed(error);
      return false;
    }
  }

  /** @param {fs.Stats | undefined} expected */
  _verifyRevision(expected) {
    const now = this._stat();
    if (!sameRevision(now, expected)) throw new Error("ledger replaced during flush");
  }

  // Rename updates ctime. Compare the installed file to the staged
  // inode and content metadata after the directory sync completes.
  /** @param {fs.Stats} staged */
  _confirmInstall(staged) {
    syncParent(this.file);
    const saved = this._stat();
    if (!saved || saved.dev !== staged.dev || saved.ino !== staged.ino ||
        saved.size !== staged.size || saved.mtimeMs !== staged.mtimeMs) {
      throw new Error("saved send ledger unavailable");
    }
    this.revision = saved;
    return saved;
  }

  /** @param {Update} update */
  _installed({ body, rowCount, digest, claim, staged }) {
    let installed;
    try {
      installed = this._confirmInstall(staged);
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
    this.bytes = staged.size;
    this.snapshots.remember(installed, body);
    this.rows = rowCount;
    this.warning = false;
  }

  _flushDeferredReleases() {
    if (!this._deferredReleases.size) return;
    /** @type {[string, Claim][]} */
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

  /** @param {number} fd @param {string} tmp @param {fs.Stats | undefined} priorRevision @param {Update} update */
  async _flush(fd, tmp, priorRevision, update) {
    let committed = false;
    try {
      try {
        await new Promise((resolve, reject) => fs.fsync(fd, error => error ? reject(error) : resolve(undefined)));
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

  /** @param {number} now */
  _prune(now) {
    for (const [digest, claim] of this.current) {
      if (now - claim.at >= this.ttl) this.current.delete(digest);
    }
  }

  // The browser may switch from prompt to steer or legacy message on a
  // retry. Scope all three by cid, regardless of their command cache keys.
  /** @param {string} cid @param {number} now @param {boolean} [defer] @returns {Reservation} */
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
      ...(saved !== true ? { ready: saved.then(ok => {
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

  /** @param {number} now */
  sweep(now) {
    this.snapshots.take(this.revision);
    if (!this.loaded || this.syncing) return;
    this._prune(now);
    if (this.current.size === this.rows) return;
    try { this._compact(); }
    catch (error) { this._failed(error); }
  }

  clear() {
    this.snapshots.take(this.revision);
    this.loaded = false;
    this.revision = undefined;
    this.bytes = 0;
    this.rows = 0;
    this._deferredReleases.clear();
    this.current.clear();
  }
}

module.exports = { SendLedger, SendSnapshots, fileOf, expiredLedger, MAX_CLAIMS };
