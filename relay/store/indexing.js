"use strict";
const { entryJson, savedBytes, fileStamp } = require("./pressure");
/**
 * relay/store/indexing.js — Room opening, sync & async chunked indexing,
 * prewarm queue, tail repair, line ingestion, hot-cache maintenance,
 * checkpoints, and async index job settlement/transplant.
 *
 * Methods exported here are installed onto `RoomStore.prototype` by `relay/store.js`.
 */
const fs = require("node:fs");
const { defineMethods } = require("./methods");
const { activeFileName } = require("./fileNames");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  WRAPPED_KEY_MAX_BYTES,
  MSG_PREFIX,
  MSG_ENC_PREFIX,
  HMAC_HEX_RE,
  ACK_FP_RE,
  TOOLMETA_CKPT_MAX,
  CKPT_VERSION,
  PREWARM_CHUNK,
  CKPT_TAIL_HASHES,
  CKPT_RECENT_MAX,
  CKPT_RECENT_MAX_BYTES,
  ROOM_FILE_WARN_RATIO,
  sha1,
  packSeqs,
  packedSeqsValid,
  cleanCid,
  cleanToolMeta,
  safeRoomId,
  hashOf,
  isEnvelope,
  envelopeFrameJson,
  remoteEnvelopeJson,
  encMetaOf,
  newRev,
  entryBytes,
  remoteJson,
} = require("./codec");

const { validRecordBody, canSaveState, noteHash, validHashes, loadHashes, restoreSuperseded, boundManifest, pendingBytes } = require("./recovery");

const { currentFiles, saveOpenMetadata, syncReplayed } = require("./cold-open");
const { rememberBytes } = require("./active-file");
const { repairTail, repairTailAsync } = require("./tail");

const CHECKPOINT_PREFIX = Buffer.from('{"k":"ckpt",');
const CHECKPOINT_TAG_OFFSET = CHECKPOINT_PREFIX.indexOf("ckpt");

/**
 * @typedef {import("./pressure").FileStamp} FileStamp
 * @typedef {import("./pressure").Segment & {segmentNumber: number, name: string, n?: number}} SealedSegment
 * @typedef {{seq: number, cid?: string | null, enc?: 1, h?: string, ct?: string, text?: string}} PendingRemote
 * @typedef {{toolCallId: string, endedAt?: number, isError?: boolean, exit_code?: number,
 *   wall_time_seconds?: number, termStatus?: "timeout" | "aborted"}} ToolMeta
 * @typedef {{off: number, len: number, end: number, sum: string}} Checkpoint
 * @typedef {{
 *   k: "ckpt", v: number, seq: 0, rev: string, maxSeq: number, msgCount: number, firstHash: string | null,
 *   lastHash: string | null, headTruncated: boolean, metaWritten: boolean, at: number,
 *   encMeta: {enc: 1, ackFp?: string, rckWrap?: string} | null, tailHashes?: string[],
 *   recent: {k: "msg" | "remote", seq: number, j: string}[], pending: PendingRemote[],
 *   toolMetas: ToolMeta[], superseded: import("./recovery").SeqRange[]
 * }} SavedState
 * @typedef {{file: string, bytes: number, events: number, firstSeq: number, lastSeq: number,
 *   state: SavedState | null}} ManifestEntry
 * @typedef {{size: number, sum: number}} ObservedBytes
 * @typedef {{file: string, _fileStamp?: FileStamp | null, _away?: FileStamp | null, _observed?: ObservedBytes | null,
 *   parts: {file: string, stamp: FileStamp | null}[]}} ReplacementTarget
 * @typedef {import("./writes").RetryRoom & import("./recovery").RecoveryFlags & import("./recovery").Anchors & {
 *   file: string, dir: string | null, rev: string | null, metaWritten: boolean, metaLine: string | null,
 *   metaExtra: Record<string, unknown> | null, headTruncated: boolean, seq: number, msgCount: number, lastActivity: number,
 *   recent: import("./pressure").CacheEntry[], recentBytes: number, _cacheCharge?: number, _cacheSaved?: number,
 *   superseded: Set<number>, pendingRemotes: PendingRemote[], toolMetas: Map<string, ToolMeta>, resetFailed: boolean,
 *   ckpt: Checkpoint | null, _ckptReject: {at: number, bytes: number} | null, _ckptRejectWarnAt: number,
 *   _ckptWriting: boolean, _sawCheckpoint?: boolean, capWarned: boolean, _capWarned: boolean,
 *   dirSynced: boolean, _dirSyncRetryAt: number, _dirSyncTries: number, _dirSyncUnsupported?: boolean,
 *   _indexing: boolean, _indexJob: {id: string, cancelled: boolean, promise: Promise<void>} | null,
 *   _journal: unknown[] | null, _replaySync?: Promise<void> | null, _encMetaNeedsFlush?: boolean, _scanSkipped?: number,
 *   segs: SealedSegment[], sealedBytes: number, _manifestEntries: (ManifestEntry | null)[],
 *   _segLines: number, _segFirstSeq: number, _segLastSeq: number, _diskState: SavedState | null, _diskStateStale: boolean,
 *   _captureNeed: Set<number> | null, _captureFilled: boolean, _isolated?: boolean, _staging?: boolean,
 *   _fileStamp?: FileStamp | null, _away?: FileStamp | null, _observed?: ObservedBytes | null, _backingChanged?: boolean,
 *   _replaceTarget?: ReplacementTarget | null, _pendingPublish?: boolean, _rollbackPending?: boolean, _unsynced?: boolean
 * }} StoreRoom
 */

function appendRecent(room, entry) {
  const bytes = entryBytes(entry);
  room.recent.push(entry);
  room.recentBytes += bytes;
}

// Only the first message and most recent alignment anchors survive a
// scan. Commit the last few plain messages at the end of each input slice,
// before any manifest snapshot, checkpoint, or asynchronous handoff.
function flushScanAnchors(room, indexContext) {
  const { lastMessages } = indexContext;
  for (const message of lastMessages) {
    try { noteHash(room, hashOf(message)); }
    catch { indexContext.skipped++; }
  }
  lastMessages.length = 0;
}

// After a restore, old offsets (including valid-looking manifest entries
// for same-size segments) cannot be used to start the next scan.
function fullScan(layout) {
  return { kind: "none", end: 0, checkpoint: null, entries: layout.sealed.map(() => null) };
}

const indexingMethods = defineMethods({
  /** Wait for startup cleanup and prewarming to settle. @returns {Promise<void>} */
  prewarmReady() {
    if (!this._prewarmScheduled && this._prewarmPending === 0) return Promise.resolve();
    return new Promise((resolve) => this._prewarmWaiters.push(resolve));
  },

  _notifyPrewarm() {
    if (this._prewarmScheduled || this._prewarmPending > 0) return;
    const waiters = this._prewarmWaiters;
    this._prewarmWaiters = [];
    for (const resolve of waiters) resolve();
  },

  /** Wait for a room's async indexing job to settle (resolves immediately when none is in flight). */
  whenIndexed(roomId) {
    const job = this._indexJobs.get(roomId);
    return job?.promise || this.rooms.get(roomId)?._replaySync || Promise.resolve();
  },

  /** Whether async indexing is in flight for a room (anchors are untrusted and snapshots report truncated). */
  indexing(roomId) {
    const room = this.rooms.get(roomId);
    return !!(room && room._indexing);
  },

  /** Drop an unopened prewarmed index (on adopt, reset, drop, cap overflow, or TTL expiry). */
  _dropPrewarmed(roomId) {
    const prewarmed = this._prewarmed.get(roomId);
    if (!prewarmed) return false;
    this._prewarmed.delete(roomId);
    this._budget.warm -= prewarmed.room.recentBytes;
    if (prewarmed.timer) clearTimeout(prewarmed.timer);
    return true;
  },

  /** Store a prewarmed result enforcing max count and TTL (evicting oldest past prewarmMaxRooms).
   *  TTL applies only while unopened; adopted rooms follow normal idle eviction (R-4 item 3). */
  _rememberPrewarmed(roomId, entry) {
    this._dropPrewarmed(roomId);
    // Prewarming is optional. Never retain extra copies at the expense
    // of opened rooms, or evict a live transcript just to warm a file.
    if (this._budget.limit) {
      // Candidates arrive newest first. An older unopened room may use
      // spare capacity, but cannot replace a more recent warmed room.
      const free = this._budget.limit - this._budget.resident - this._budget.warm;
      if (entry.room.recentBytes > free) return;
    }
    while (this._prewarmed.size >= this.prewarmMaxRooms) {
      const oldestRoomId = this._prewarmed.keys().next().value;
      if (!this._dropPrewarmed(oldestRoomId)) break;
    }
    if (this.prewarmTtlMs > 0) {
      entry.timer = setTimeout(() => {
        const current = this._prewarmed.get(roomId);
        if (current === entry) this._dropPrewarmed(roomId);
      }, this.prewarmTtlMs);
      if (entry.timer.unref) entry.timer.unref();
    }
    this._budget.warm += entry.room.recentBytes;
    this._prewarmed.set(roomId, entry);
  },

  /** @param {string} roomId @param {string} file @returns {StoreRoom} */
  _newRoom(roomId, file) {
    return {
      id: roomId,
      file,
      rev: null,
      metaWritten: false,
      metaExtra: null,   // Extra fields outside standard meta keys (rev/headTruncated) preserved verbatim
      headTruncated: false,
      seq: 0,
      // Hot cache entries: {k, seq, json, bytes} including the UTF-8 length of the delivered message JSON.
      recent: [],
      recentBytes: 0,
      superseded: new Set(),
      // Remote echoes not yet superseded by a matching user message (oldest -> newest). Cannot scan only hot cache tail
      // because steer messages wait for the current turn's tool calls to finish before becoming user messages.
      pendingRemotes: [],
      // Ended-tool metadata: toolCallId -> {toolCallId, isError?, exit_code?, wall_time_seconds?, termStatus?, endedAt}.
      // Consumes no seq and stays out of message history; Map insertion order is replay order (oldest -> newest).
      toolMetas: new Map(),
      bufBytes: 0,
      _retryCharge: 0,
      _writeFailures: 0,
      _syncPending: false,
      buf: [],
      metaLine: null,    // Pinned meta line in buffer: never dropped during buffer trimming (keeps rev intact)
      dropped: 0,        // Buffered lines dropped during sustained write failures (exposed via info())
      resetFailed: false, // Previous reset failed to truncate disk file: refuse seed/append
      timer: null,
      lastActivity: Date.now(),
      msgCount: 0,       // Stored message count (for positional alignment)
      firstMsgHash: null,
      _hashTail: [],
      lastMsgHash: null,
      ckpt: null,        // {off, len, end, sum}: location of the active checkpoint line
      _ckptReject: null,     // {at, bytes}: last oversize rejection (for cooldown)
      _ckptRejectWarnAt: 0,  // Last time an oversize checkpoint warning was logged (rate-limited)
      _indexFailed: false,
      indexPartial: false,   // Index is incomplete (scan failure / corrupt file): snapshots must report truncated
      _ckptWriting: false,
      dirSynced: false,  // Whether parent dir was fsynced after initial write (entry durability)
      _dirSyncRetryAt: 0, // Next directory fsync retry timestamp (backoff)
      _dirSyncTries: 0,
      fileCapped: false, // Room file reached maxRoomFileBytes: stop persisting, serve hot cache only
      _capWarned: false,
      // Latched the first time persisted bytes reach ROOM_FILE_WARN_RATIO of
      // the cap (the 80% soft warning); info()/capInfo() expose it as
      // fileWarned. Reset with the room generation, like fileCapped.
      capWarned: false,
      _indexing: false,  // Async indexing in flight (placeholder room): anchors untrusted, snapshots truncated
      _indexJob: null,   // In-flight index job (shared by constructor prewarm and first open)
      _journal: null,    // Queued writes during async indexing, replayed in order on settlement
      // ---- Segments / manifest ----
      dir: null,         // Room directory (grouped dir or this.dir); file names the active segment
      segs: [],          // Sealed segments [{n, name, file, bytes}], ascending; excludes active segment
      sealedBytes: 0,    // Total bytes in sealed segments = virtual offset base of the active segment
      _manifestEntries: [], // Manifest entries aligned with segs: {file, bytes, events, firstSeq, lastSeq, state|null}
      _segLines: 0,      // Persisted lines and first/last seq of the active segment (written into manifest on seal)
      _segFirstSeq: 0,
      _segLastSeq: 0,
      _diskState: null,  // Aggregate state snapshot at the end of the last clean flush (reused directly when sealing)
      _diskStateStale: false, // Set on partial write/leftover buffer; forces full rescan on seal
      _captureNeed: null, // Sealed segment indexes needing state capture during this scan
      _captureFilled: false,
    };
  },

  /** Clear indexed fields back to an unread blank room (caller manages identity fields like rev). */
  _resetRoomData(room) {
    room.rev = null;
    room.metaWritten = false;
    room.metaExtra = null; // Reset to unread state; subsequent scan reloads meta from disk
    room.headTruncated = false;
    room.seq = 0;
    room.recent = [];
    room.recentBytes = 0;
    room._cacheSaved = 0;
    this._budget.update(room);
    room.superseded = new Set();
    room.pendingRemotes = [];
    room.toolMetas = new Map();
    room.msgCount = 0;
    room.firstMsgHash = null;
    room._hashTail = [];
    room.lastMsgHash = null;
    room.ckpt = null;
    room._sawCheckpoint = false;
    room._indexFailed = false;
    room._observed = null;
    room._foreignTail = false;
    room.indexPartial = false;
  },

  _room(roomId, { create = false } = {}) {
    if (this._closed) return null;
    let room = this.rooms.get(roomId);
    if (room) { room.lastActivity = Date.now(); return room; }
    if (!safeRoomId(roomId)) return null;
    const dir = this._roomDir(roomId, { create });
    const layout = this.persist ? this._layoutIn(roomId, dir) : null;
    const onDisk = !!(layout && layout.exists);
    if (layout?.unclaimed) {
      this._dropPrewarmed(roomId);
      this._cancelIndexJob(roomId);
      room = this._newRoom(roomId, layout.active.file);
      room.dir = dir;
      this._markIndexFailed(room, "unverified numbered file");
      this.rooms.set(roomId, room);
      return room;
    }
    if (!create && !onDisk) {
      this._dropPrewarmed(roomId);
      return null;
    }
    if (onDisk) {
      // Prewarmed index: adopt directly when the on-disk fingerprint still matches.
      const prewarmed = this._prewarmed.get(roomId);
      if (prewarmed) {
        this._dropPrewarmed(roomId);
        if (this._sameTranscript(layout, prewarmed.layout)) {
          /** @type {StoreRoom} */
          const warmed = prewarmed.room;
          warmed.lastActivity = Date.now();
          warmed.buf = [];
          warmed.timer = null;
          warmed.dirSynced = layout.active.exists;
          this.rooms.set(roomId, warmed);
          return warmed;
        }
      }
      // Index job already in flight (prewarm or earlier touch): attach a placeholder instead of scanning twice (R-4).
      const flying = this._indexJobs.get(roomId);
      if (flying) return this._placeholderRoom(roomId, layout, flying);
      // Scan bytes (total - base.end) above threshold -> async chunked indexing; otherwise fast synchronous open.
      const base = prewarmed ? fullScan(layout) : this._probeBase(roomId, layout);
      const scanBytes = Math.max(0, layout.total - base.end);
      if (scanBytes > this.syncScanMaxBytes) {
        return this._placeholderRoom(roomId, layout, this._startIndexJob(roomId, layout, base));
      }
      return this._openRoomSync(roomId, layout, base);
    }
    this._dropPrewarmed(roomId);
    room = this._newRoom(roomId, path.join(dir, activeFileName(roomId)));
    room.dir = dir;
    if (this.persist) this._ensureRoomDir(dir);
    room.dirSynced = false; // New file: sync directory entry after the first flush
    if (!room.rev) room.rev = newRev();
    this.rooms.set(roomId, room);
    return room;
  },

  /** Placeholder room while async indexing runs: joins concurrent touches onto one job.
   *  Exposes null rev / 0 seq, forces truncated snapshots, and journals writes for ordered replay on settlement. */
  _placeholderRoom(roomId, layout, job) {
    const room = this._newRoom(roomId, layout.active.file);
    room.dir = layout.dir;
    room.segs = layout.sealed.map((sealedSegment) => ({ ...sealedSegment }));
    room.sealedBytes = layout.sealedBytes;
    room._segLines = -1; // Inherited active segment: line count unknown; count \n on seal
    room.dirSynced = layout.active.exists;
    room._indexing = true;
    room._indexJob = job;
    room._journal = [];
    this.rooms.set(roomId, room);
    return room;
  },

  /** Synchronous open: scan only the tail past `base` (checkpoint or manifest), or full scan when base is "none". */
  _openRoomSync(roomId, layout, base, retried = false) {
    const room = this._newRoom(roomId, layout.active.file);
    room.dir = layout.dir;
    room.segs = layout.sealed.map((sealedSegment) => ({ ...sealedSegment }));
    room.sealedBytes = layout.sealedBytes;
    room._manifestEntries = base.entries;
    room._segLines = -1; // Inherited active segment: line count unknown; count \n on seal
    room.dirSynced = layout.active.exists;
    let restored = false;
    const minimum = Math.max(0, base.end - layout.sealedBytes);
    let tailOk = !layout.active.exists || this._repairTail(room, minimum, layout);
    if (tailOk !== null && base.kind !== "none") {
      try {
        room._captureNeed = this._captureNeedFor(layout, base.entries, base.end);
        restored = this._restoreFromBase(room, base);
      } catch (restoreError) {
        console.warn("[store] base state restore failed; falling back to full scan:", roomId, restoreError.message);
        tailOk = !layout.active.exists || this._repairTail(room, 0, layout);
      }
    }
    if (tailOk !== null && !restored) {
      this._resetRoomData(room);
      room._captureNeed = this._captureNeedFor(layout, base.entries, 0);
      this._indexFile(room);
    }
    if (tailOk === null || !currentFiles(layout)) {
      this._resetRoomData(room);
      if (tailOk !== false && !retried) {
        const current = this._layoutIn(roomId, layout.dir);
        if (current.exists) {
          const plan = fullScan(current);
          if (current.total > this.syncScanMaxBytes) {
            return this._placeholderRoom(roomId, current, this._startIndexJob(roomId, current, plan));
          }
          return this._openRoomSync(roomId, current, plan, true);
        }
      }
      this._markIndexFailed(room, "transcript changed during repair or repeated scan");
    } else if (!tailOk) {
      this._markIndexFailed(room, "file tail is incomplete or unreadable");
    }
    if (layout.sealed.some((segment, i) => segment.segmentNumber !== i + 1)) this._markIndexFailed(room, "missing sealed segment");
    if (!room.rev) room.rev = newRev();
    // The idle-eviction clock starts from the file's own last write, not from
    // this process opening the room: a stored room nobody has touched since
    // startup must age by its on-disk record, not by the boot time. Later
    // touches still refresh the stamp through _room().
    if (layout.active.mtimeMs) room.lastActivity = layout.active.mtimeMs;
    this.rooms.set(roomId, room);
    if (room._captureFilled && !room._indexFailed) {
      this._writeManifest(room);
      room._captureFilled = false;
    }
    room._captureNeed = null;
    room._fileStamp = fileStamp(room.file);
    // Index matches disk verbatim after open: capture state so future sealing skips rescanning.
    this._captureDiskState(room);
    // A tiny synchronous read should leave the user's original file
    // and activity time alone. Repair existing checkpoints regardless
    // of size. Larger scans still seed a pointer for the next restart.
    const minimumBytes = room._sawCheckpoint || layout.hasMeta ? 0 : Math.min(this.ckptMinBytes, 64 * 1024);
    this._maybeCheckpoint(room, restored ? undefined : { minBytes: minimumBytes });
    return room;
  },

  _repairTail: repairTail,

  _newIndexCtx() {
    return {
      lastMessages: [],
      firstLine: null,
      skipped: 0,
      lines: 0,    // Lines fed (for manifest event counts during rebuild)
      firstSeq: 0, // First seq > 0 seen in this context (for manifest firstSeq during rebuild)
    };
  },

  /** Parse one line and update the room index (shared by full scan and checkpoint tail scan).
   *  Explicitly ignores ckpt lines. */
  _ingestLine(room, indexContext, raw) {
    const trimmed = raw.trim();
    if (room._foreignTail) return;
    if (!trimmed) return;
    if (indexContext.firstLine === null) indexContext.firstLine = trimmed;
    let record;
    try { record = JSON.parse(trimmed); } catch { indexContext.skipped++; return; }
    if (!record || typeof record.seq !== "number") { indexContext.skipped++; return; }
    if (record.seq > 0 && !indexContext.firstSeq) indexContext.firstSeq = record.seq;
    try {
      // Ignored just like older readers (numeric seq, unknown k)
      if (record.k === "ckpt") {
        room._sawCheckpoint = true;
        return;
      }
      if (record.k === "toolmeta") {
        const toolMetadata = cleanToolMeta(record);
        if (toolMetadata) this._applyToolMeta(room, toolMetadata);
        return;
      }
      if (record.k === "meta") {
        if (room.rev && typeof record.rev === "string" && room.rev !== record.rev) {
          room._foreignTail = true;
          this._markIndexFailed(room, "generation changed within transcript");
          return;
        }
        if (typeof record.rev === "string") room.rev = record.rev;
        room.headTruncated = !!record.headTruncated;
        room.metaWritten = true;
        // Preserve unknown fields (including enc/ackFp/rckWrap) verbatim for subsequent meta lines.
        const extra = {};
        for (const key of Object.keys(record)) {
          if (key === "k" || key === "seq" || key === "rev" || key === "room" || key === "headTruncated") continue;
          extra[key] = record[key];
        }
        room.metaExtra = Object.keys(extra).length ? extra : null;
        return;
      }
      if (record.k === "drop") {
        if (typeof record.ref === "number") {
          room.superseded.add(record.ref);
          const pendingIndex = room.pendingRemotes.findIndex((pendingRemote) => pendingRemote.seq === record.ref);
          if (pendingIndex >= 0) room.pendingRemotes.splice(pendingIndex, 1);
          this._trimSuperseded(room);
        }
        return;
      }
      if (record.k !== "msg" && record.k !== "remote") {
        if (record.seq > room.seq) room.seq = record.seq;
        return;
      }
      if (!Number.isSafeInteger(record.seq) || record.seq !== room.seq + 1) {
        this._markIndexFailed(room, "non-contiguous transcript sequence");
        if (!Number.isSafeInteger(record.seq) || record.seq <= room.seq) return;
      }
      // Keep the physical sequence even for a damaged row. Its neighbors
      // remain readable, while _finishIndex blocks deltas and appends.
      room.seq = record.seq;
      if (!validRecordBody(record)) { indexContext.skipped++; return; }
      if (record.k === "msg" && record.enc === 1) {
        // Encrypted record (design section 4.1): the body is an opaque envelope.
        // Anchors come from the keyed h the extension computed; the relay never
        // parses a body here, it only counts, caches the line and matches h.
        if (record.role === "system") return;
        if (indexContext.lastMessages.length) flushScanAnchors(room, indexContext);
        noteHash(room, record.h);
        room.msgCount += 1;
        appendRecent(room, this._entryFromRecord(record, trimmed));
        this._indexEcho(room, record, record);
      } else if (record.k === "msg") {
        if (record.m.role === "system") return;
        if (!room.firstMsgHash) {
          noteHash(room, hashOf(record.m));
        } else {
          const tail = indexContext.lastMessages;
          if (tail.length >= CKPT_TAIL_HASHES) tail.shift();
          tail.push(record.m);
        }
        room.msgCount += 1;
        appendRecent(room, this._entryFromRecord(record, trimmed));
        this._indexEcho(room, record, record.m);
      } else {
        if (record.enc === 1) {
          this._rememberRemote(room, { seq: record.seq, h: record.h, ct: record.ct, cid: cleanCid(record.cid) });
        } else {
          this._rememberRemote(room, { seq: record.seq, text: record.text, cid: cleanCid(record.cid) });
        }
        appendRecent(room, this._entryFromRecord(record, trimmed));
      }
    } catch { indexContext.skipped++; }
  },

  _finishIndex(room, indexContext) {
    if (indexContext.skipped) this._markIndexFailed(room, "unreadable transcript record");
    // Corrupt files may place drop before remote: filter once at end of indexing (no-op on clean files).
    if (room.pendingRemotes.length) {
      room.pendingRemotes = room.pendingRemotes.filter((pendingRemote) => !room.superseded.has(pendingRemote.seq));
    }
    // Legacy files without a meta line: derive a deterministic rev from line 0 so incremental reconnects survive restart.
    if (!room.rev && indexContext.firstLine) {
      room.rev = "l" + crypto.createHash("sha1").update(indexContext.firstLine).digest("hex").slice(0, 11);
      room.metaWritten = true;
    }
  },

  /** Mark a room as partially indexed (scan failure / corrupt file) so snapshots always report truncated:true.
   *  _indexFailed suppresses checkpointing; indexPartial is exposed externally via info().indexFailed. */
  _markIndexFailed(room, reason) {
    if (!room) return;
    room._indexFailed = true;
    room.indexPartial = true;
    if (!room._indexWarned) {
      room._indexWarned = true;
      console.error(
        `[store] room ${room.id} index is incomplete (${reason}); snapshots will report truncated until rescan`,
      );
    }
  },

  /** Find newline boundaries in bytes, not strings. A large record is
   * joined at most once, including when an emoji spans two reads. Older
   * checkpoints embed megabytes of duplicate text and can be skipped. */
  _lineFeeder(room, indexContext) {
    const parts = [];
    let size = 0;
    let skip = false;
    const consume = buf => {
      let start = 0;
      while (start < buf.length) {
        const nl = buf.indexOf(10, start);
        const length = (nl < 0 ? buf.length : nl) - start;
        if (!skip && size <= 256 && size + length > 256 &&
            (size || buf[start + CHECKPOINT_TAG_OFFSET] === CHECKPOINT_PREFIX[CHECKPOINT_TAG_OFFSET])) {
          // Check the kind byte before allocating a view for each ordinary
          // message. A read split inside the header still needs the prefix.
          const prefix = buf.subarray(start, start + CHECKPOINT_PREFIX.length);
          const head = size ? Buffer.concat([...parts, prefix], CHECKPOINT_PREFIX.length) : prefix;
          if (head.equals(CHECKPOINT_PREFIX)) {
            room._sawCheckpoint = true;
            skip = true;
            parts.length = 0;
            size = 0;
          }
        }
        if (nl < 0) {
          if (!skip) {
            parts.push(buf.subarray(start));
            size += length;
          }
          break;
        }
        if (size) {
          const whole = Buffer.concat([...parts, buf.subarray(start, nl)], size + length);
          parts.length = 0;
          size = 0;
          this._ingestLine(room, indexContext, whole.toString("utf8"));
        } else if (!skip) {
          this._ingestLine(room, indexContext, buf.toString("utf8", start, nl));
        }
        indexContext.lines++;
        skip = false;
        start = nl + 1;
      }
    };
    return (buf, moreInRead = false) => {
      // A scan only needs the newest contiguous suffix. Evict once per
      // input slice instead of moving the entire cache for each row.
      // Restore both limits before yielding or exposing a partial scan.
      const before = room.recent?.length;
      try { consume(buf); }
      finally {
        if (room.recent?.length !== before) this._trimRecent(room);
      }
      if (!moreInRead) flushScanAnchors(room, indexContext);
    };
  },

  /** Synchronous chunked scan of [start, EOF); use only for small files/tails (see SYNC_SCAN_MAX_BYTES). */
  _scanChunksSync(room, file, start, indexContext) {
    let fd;
    try {
      fd = fs.openSync(file, "r");
      const size = fs.statSync(file).size;
      let position = Math.max(0, start);
      const feed = this._lineFeeder(room, indexContext);
      while (position < size) {
        const chunkBytes = Math.min(1024 * 1024, size - position);
        const buf = Buffer.alloc(chunkBytes);
        const bytesRead = fs.readSync(fd, buf, 0, chunkBytes, position);
        if (bytesRead <= 0) throw new Error("Transcript shortened during scan");
        if (file === room.file) rememberBytes(room, position, buf.subarray(0, bytesRead));
        position += bytesRead;
        feed(buf.subarray(0, bytesRead));
      }
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** A delayed disk read must not block unrelated viewer connections. Each
   * buffer is independent because the feeder can retain an unfinished line.
   * Leave a partial read for the caller to reconcile against the live file. */
  async _scanRangeAsync(room, file, start, end, indexContext, shouldStop) {
    let position = Math.max(0, start);
    if (position >= end || shouldStop?.()) return { position };
    const feed = this._lineFeeder(room, indexContext);
    const handle = await fs.promises.open(file, "r");
    try {
      while (position < end && !shouldStop?.()) {
        const count = Math.min(PREWARM_CHUNK, end - position);
        const buf = Buffer.allocUnsafe(count);
        const { bytesRead } = await handle.read(buf, 0, count, position);
        if (!bytesRead || shouldStop?.()) break;
        if (file === room.file) rememberBytes(room, position, buf.subarray(0, bytesRead));
        // Short records can require thousands of JSON parses per read.
        // Bound the work per turn even when several cold rooms open together.
        // Share roughly 64 KiB of parsing between active scans. Keep
        // the reads large and let pending HTTP and socket work run in between.
        const slice = Math.max(8192, Math.floor(65536 / Math.max(1, this._indexJobs.size)));
        for (let off = 0; off < bytesRead; off += slice) {
          if (off) {
            await yieldTurn();
            if (shouldStop?.()) return { position };
          }
          feed(buf.subarray(off, Math.min(off + slice, bytesRead)), off + slice < bytesRead);
        }
        position += bytesRead;
      }
      return { position };
    } finally {
      await handle.close();
    }
  },

  /** Synchronously scan virtual offset range [fromVirtual, total) across segments.
   *  Captures manifest state at segment boundaries listed in room._captureNeed and returns the active indexContext. */
  _scanVirtual(room, fromVirtual, indexContext) {
    let base = 0;
    for (const segment of this._segRanges(room)) {
      const segEnd = base + segment.bytes;
      if (segEnd > fromVirtual) {
        const localStart = Math.max(0, fromVirtual - base);
        const linesAtSegmentStart = indexContext.lines;
        const firstSeqBeforeSegment = indexContext.firstSeq;
        if (segment.bytes > localStart) this._scanChunksSync(room, segment.file, localStart, indexContext);
        if (!segment.sealed && localStart === 0) room._segLines = indexContext.lines - linesAtSegmentStart;
        // Scanning active segment from offset 0: capture its firstSeq for manifest metadata on seal.
        if (!segment.sealed && localStart === 0 && !firstSeqBeforeSegment && indexContext.firstSeq && !room._segFirstSeq) {
          room._segFirstSeq = indexContext.firstSeq;
        }
        if (segment.sealed && localStart === 0 && room._captureNeed && room._captureNeed.has(segment.idx)) {
          room._scanSkipped = (room._scanSkipped || 0) + indexContext.skipped;
          this._captureSegState(room, indexContext, segment.idx, indexContext.lines - linesAtSegmentStart);
          indexContext = this._newIndexCtx();
        }
      }
      base = segEnd;
    }
    return indexContext;
  },

  /** Full scan: max seq, head/tail hashes, hot cache, remote supersede state, and meta(rev).
   *  Skips and counts corrupt records without aborting. Used on first open when no valid checkpoint exists. */
  _indexFile(room) {
    const started = Date.now();
    this._resetRoomData(room);
    room._scanSkipped = 0;
    let indexContext = this._newIndexCtx();
    try {
      indexContext = this._scanVirtual(room, 0, indexContext);
      this._finishIndex(room, indexContext);
      const skipped = (room._scanSkipped || 0) + indexContext.skipped;
      const elapsedMs = Date.now() - started;
      if (skipped || elapsedMs > 500) {
        console.warn(`[store] room ${room.id} indexed: seq=${room.seq} cached=${room.recent.length} skipped=${skipped} elapsed=${elapsedMs}ms`);
      }
    } catch (scanError) {
      // Interrupted scan leaves a partial index; mark failed so it never masquerades as complete history.
      this._markIndexFailed(room, `index build failed: ${scanError.message}`);
      console.warn("[store] index build failed (degrading room to hot-cache reads):", room.id, scanError.message);
    }
  },

  /** Structural validation for aggregate state records (shared by checkpoint lines and manifest entries).
   *  Returns null if valid, or a short rejection reason. Rejects out-of-range superseded ranges and malformed toolMetas
   *  so callers fall back to full scan instead of silently dropping entries. */
  _stateRecValid(record) {
    if (!record || record.k !== "ckpt" || record.v !== CKPT_VERSION || typeof record.rev !== "string") return "invalid state header";
    if (!Number.isInteger(record.seq) || record.seq < 0 || !Number.isInteger(record.msgCount) || record.msgCount < 0) {
      return "invalid checkpoint state";
    }
    if (!Number.isInteger(record.maxSeq) || record.maxSeq < 0) return "invalid maxSeq";
    if (!Array.isArray(record.recent) || !Array.isArray(record.pending) || !Array.isArray(record.superseded)) {
      return "invalid checkpoint arrays";
    }
    if (!Array.isArray(record.toolMetas) || record.toolMetas.length > TOOLMETA_CKPT_MAX) {
      return "invalid or oversized toolMetas array";
    }
    if (record.firstHash != null && typeof record.firstHash !== "string") return "invalid firstHash";
    if (record.lastHash != null && typeof record.lastHash !== "string") return "invalid lastHash";
    if (!validHashes(record)) return "invalid alignment tail";
    if (!packedSeqsValid(record.superseded, record.maxSeq)) return "invalid or oversized superseded ranges";
    let previousSeq = 0;
    for (const cacheEntry of record.recent) {
      if (
        !cacheEntry || (cacheEntry.k !== "msg" && cacheEntry.k !== "remote") || !Number.isInteger(cacheEntry.seq) ||
        cacheEntry.seq <= 0 || cacheEntry.seq > record.maxSeq || typeof cacheEntry.j !== "string"
      ) {
        return "invalid recent entry";
      }
      if (cacheEntry.seq <= previousSeq) return "invalid recent sequence";
      previousSeq = cacheEntry.seq;
      // These strings are embedded directly in the next WebSocket frame.
      // A damaged accelerator must never make the entire frame invalid.
      try {
        const value = JSON.parse(cacheEntry.j);
        if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.role !== "string") return "invalid recent message";
        if (value.enc === 1 && (!isEnvelope(value) || (cacheEntry.k === "msg" && Object.keys(value).length !== 4))) {
          return "invalid recent envelope";
        }
      } catch { return "invalid recent JSON"; }
    }
    if (record.encMeta != null) {
      const encMeta = record.encMeta;
      if (!encMeta || encMeta.enc !== 1 ||
          (encMeta.ackFp != null && (typeof encMeta.ackFp !== "string" || !ACK_FP_RE.test(encMeta.ackFp))) ||
          (encMeta.rckWrap != null && (typeof encMeta.rckWrap !== "string" || !encMeta.rckWrap || encMeta.rckWrap.length > WRAPPED_KEY_MAX_BYTES))) {
        return "invalid encMeta";
      }
    }
    for (const pendingRemote of record.pending) {
      if (!pendingRemote || !Number.isInteger(pendingRemote.seq) || pendingRemote.seq <= 0 || pendingRemote.seq > record.maxSeq) {
        return "invalid pending entry";
      }
      // Enc pending entries carry the envelope (ct+h) instead of text (section 4.1).
      if (pendingRemote.enc === 1) {
        if (typeof pendingRemote.h !== "string" || !HMAC_HEX_RE.test(pendingRemote.h) || typeof pendingRemote.ct !== "string" || !pendingRemote.ct) {
          return "invalid pending entry";
        }
      } else if (typeof pendingRemote.text !== "string") {
        return "invalid pending entry";
      }
    }
    for (const storedToolMeta of record.toolMetas) {
      const toolMetadata = cleanToolMeta(storedToolMeta);
      if (!toolMetadata || toolMetadata.toolCallId !== storedToolMeta.toolCallId) return "invalid toolMetas entry";
    }
    return null;
  },

  /** Read and verify <room>.ckpt.json and the ckpt line it references. Any mismatch returns null (triggers full scan).
   *  Checks version/room/rev, virtual offset/length, sha1, record fields, and superseded range bounds. */
  _readCheckpoint(roomId, layout, { quiet = false } = {}) {
    const pointerFile = this._ckptFile(roomId, layout?.dir);
    let raw;
    try {
      if (fs.statSync(pointerFile).size > 64 * 1024) return null;
      raw = fs.readFileSync(pointerFile, "utf8");
    } catch { return null; }
    const bad = (reason) => {
      if (!quiet) console.warn(`[store] room ${roomId} checkpoint invalid (${reason}); falling back to full scan`);
      try { fs.unlinkSync(pointerFile); } catch {}
      return null;
    };
    if (raw.length > 64 * 1024) return bad("pointer file too large");
    let pointer;
    try { pointer = JSON.parse(raw); } catch { return bad("pointer is not JSON"); }
    if (
      !pointer || pointer.v !== CKPT_VERSION || pointer.room !== roomId || typeof pointer.rev !== "string" ||
      !Number.isInteger(pointer.off) || pointer.off < 0 ||
      !Number.isInteger(pointer.len) || pointer.len <= 0 || pointer.len > this.ckptPayloadMaxBytes ||
      typeof pointer.sum !== "string"
    ) return bad("invalid pointer fields");
    if (!layout || !layout.exists) return bad("room file missing");
    const size = layout.total;
    if (pointer.off + pointer.len > size) return bad(`file truncated (${size} < ${pointer.off + pointer.len})`);
    // Map virtual offset -> (segment file, local offset): ckpt lines are written atomically inside a single segment.
    let segFile = null;
    let segOff = 0;
    {
      let base = 0;
      const all = [...layout.sealed, { file: layout.active.file, bytes: layout.active.size }];
      for (const segment of all) {
        if (pointer.off >= base && pointer.off + pointer.len <= base + segment.bytes) {
          segFile = segment.file;
          segOff = pointer.off - base;
          break;
        }
        base += segment.bytes;
      }
    }
    if (!segFile) return bad("checkpoint line crosses segment boundary or is out of bounds");
    let checkpointLine;
    try {
      checkpointLine = Buffer.alloc(pointer.len);
      const fd = fs.openSync(segFile, "r");
      try { fs.readSync(fd, checkpointLine, 0, pointer.len, segOff); } finally { fs.closeSync(fd); }
    } catch (readError) { return bad(`failed to read checkpoint line: ${readError.message}`); }
    if (checkpointLine.length && checkpointLine[checkpointLine.length - 1] === 0x0a) checkpointLine = checkpointLine.subarray(0, checkpointLine.length - 1);
    if (sha1(checkpointLine) !== pointer.sum) return bad("checksum mismatch (file rewritten or rotated)");
    let record;
    try { record = JSON.parse(checkpointLine.toString("utf8")); } catch { return bad("checkpoint line is not JSON"); }
    if (!record || record.k !== "ckpt" || record.v !== CKPT_VERSION || record.rev !== pointer.rev) return bad("checkpoint line does not match pointer");
    const recBad = this._stateRecValid(record);
    if (recBad) return bad(recBad);
    return { off: pointer.off, len: pointer.len, end: pointer.off + pointer.len, sum: pointer.sum, rev: pointer.rev, record };
  },

  /** Aggregate state payload for the room (shared format for checkpoints and manifest segment states). */
  _statePayload(room, deferRecent = false) {
    const recent = this._packRecent(room.recent, deferRecent);
    return {
      k: "ckpt",
      v: CKPT_VERSION,
      seq: 0, // Legacy readers require numeric seq (0 never raises room.seq) and ignore unknown k
      maxSeq: room.seq, // Actual max seq stored separately for legacy compatibility
      rev: room.rev,
      msgCount: room.msgCount,
      firstHash: room.firstMsgHash,
      lastHash: room.lastMsgHash,
      headTruncated: !!room.headTruncated,
      metaWritten: !!room.metaWritten,
      // The room's enc meta rides the state payload: a checkpoint/manifest-based
      // cold open never rescans the meta line (it sits before the state), so
      // without this field an enc room would resurrect as plaintext (Phase 0 gap).
      encMeta: encMetaOf(room.metaExtra),
      recent,
      ...(room._hashTail.length > recent.filter(entry => entry.k === "msg").length
        ? { tailHashes: room._hashTail.slice() } : {}),
      pending: room.pendingRemotes.map((pendingRemote) => (pendingRemote.enc === 1
        ? { seq: pendingRemote.seq, enc: 1, h: pendingRemote.h, ct: pendingRemote.ct, cid: pendingRemote.cid || undefined }
        : { seq: pendingRemote.seq, text: pendingRemote.text, cid: pendingRemote.cid || undefined })),
      toolMetas: [...room.toolMetas.values()].map((toolMetadata) => ({ ...toolMetadata })),
      superseded: packSeqs(room.superseded),
      at: Date.now(),
    };
  },

  /** Apply base state onto a room (manifest base preserves room.ckpt from a concurrent checkpoint probe for interval checks). */
  _applyBase(room, base) {
    if (!base) return;
    if (base.kind === "ckpt" && base.checkpoint) {
      this._applyCheckpointState(room, base.checkpoint);
    } else if (base.kind === "manifest" && base.state) {
      this._applyStateRec(room, base.state);
      if (base.checkpoint) room.ckpt = { off: base.checkpoint.off, len: base.checkpoint.len, end: base.checkpoint.end, sum: base.checkpoint.sum };
    }
    if (base.encMeta && !encMetaOf(room.metaExtra)) {
      room.metaExtra = { ...(room.metaExtra || {}), ...base.encMeta };
    }
  },

  /** Sealed segment indices missing manifest state that will be traversed from offset 0 during this open. */
  _captureNeedFor(layout, entries, fromVirtual) {
    const need = new Set();
    let base = 0;
    for (let segmentIndex = 0; segmentIndex < layout.sealed.length; segmentIndex++) {
      const segmentEnd = base + layout.sealed[segmentIndex].bytes;
      if (fromVirtual <= base && !(entries[segmentIndex] && entries[segmentIndex].state)) need.add(segmentIndex);
      base = segmentEnd;
    }
    return need.size ? need : null;
  },

  /** Capture manifest state at the end of a sealed segment after materializing indexContext. */
  _captureSegState(room, indexContext, segIdx, segLines = 0) {
    const segment = room.segs[segIdx];
    if (!segment) return;
    const firstSeq = indexContext.firstSeq;
    this._finishIndex(room, indexContext);
    if (!canSaveState(room)) return;
    const previousEntry = room._manifestEntries[segIdx] || {};
    room._manifestEntries[segIdx] = {
      file: segment.name,
      bytes: segment.bytes,
      events: segLines || previousEntry.events || 0,
      firstSeq: firstSeq || previousEntry.firstSeq || 0,
      lastSeq: room.seq,
      state: this._statePayload(room),
    };
    boundManifest(room._manifestEntries);
    room._captureFilled = true;
  },

  /** Load validated checkpoint state onto a room (without tail scan); shared by sync and async opens. */
  _applyCheckpointState(room, checkpoint) {
    this._applyStateRec(room, checkpoint.record);
    room.ckpt = { off: checkpoint.off, len: checkpoint.len, end: checkpoint.end, sum: checkpoint.sum };
  },

  /** Load aggregate state fields onto a room without touching room.ckpt (shared by manifest entries and checkpoints). */
  _applyStateRec(room, record) {
    const superseded = restoreSuperseded(record, this.supersededMax);
    const pending = [];
    for (const storedPending of record.pending) {
      if (superseded.has(storedPending.seq)) continue;
      if (storedPending.enc === 1) pending.push({ seq: storedPending.seq, enc: 1, h: storedPending.h, ct: storedPending.ct, cid: cleanCid(storedPending.cid) });
      else pending.push({ seq: storedPending.seq, text: storedPending.text, cid: cleanCid(storedPending.cid) });
    }
    if (record.encMeta) {
      room.metaExtra = { ...(room.metaExtra || {}), enc: 1 };
      if (record.encMeta.ackFp) room.metaExtra.ackFp = record.encMeta.ackFp;
      if (record.encMeta.rckWrap) room.metaExtra.rckWrap = record.encMeta.rckWrap;
    }
    room.rev = record.rev;
    room.metaWritten = !!record.metaWritten;
    room.headTruncated = !!record.headTruncated;
    room.seq = record.maxSeq;
    room.msgCount = record.msgCount;
    room.firstMsgHash = record.firstHash == null ? null : record.firstHash;
    room._hashTail = loadHashes(record);
    room.lastMsgHash = record.lastHash == null ? null : record.lastHash;
    room.superseded = superseded.ids;
    room.pendingRemotes = pending;
    room.toolMetas = new Map();
    for (const storedToolMeta of record.toolMetas) {
      const toolMetadata = cleanToolMeta(storedToolMeta);
      if (toolMetadata) this._applyToolMeta(room, toolMetadata);
    }
    this._trimToolMetas(room);
    room.recent = [];
    room.recentBytes = 0;
    room._cacheSaved = 0;
    this._budget.update(room);
    for (const cacheEntry of record.recent) this._cachePush(room, { k: cacheEntry.k, seq: cacheEntry.seq, json: cacheEntry.j });
  },

  /** Restore from base (checkpoint or manifest) and scan only the tail past base.end across segments. */
  _restoreFromBase(room, base) {
    this._applyBase(room, base);
    let indexContext = this._newIndexCtx();
    indexContext = this._scanVirtual(room, base.end, indexContext);
    this._finishIndex(room, indexContext);
    return true;
  },

  // ---------- Async indexing engine (R-4: shared by constructor prewarm and first open) ----------

  _prepareIndex(job, layout, base) {
    const roomId = job.id;
    const staging = this._newRoom(roomId, layout.active.file);
    staging.dir = layout.dir;
    staging.segs = layout.sealed.map((sealedSegment) => ({ ...sealedSegment }));
    staging.sealedBytes = layout.sealedBytes;
    staging._segLines = -1; // Inherited active segment: line count unknown; count \n on seal
    staging.dirSynced = layout.active.exists;
    let plan = base || fullScan(layout);
    staging._manifestEntries = plan.entries;
    if (plan.kind !== "none") {
      try {
        this._applyBase(staging, plan);
      } catch {
        this._resetRoomData(staging);
        plan = fullScan(layout);
        staging._manifestEntries = plan.entries;
      }
    }
    staging._captureNeed = this._captureNeedFor(layout, staging._manifestEntries, plan.end);
    staging._scanSkipped = 0;
    Object.assign(job, {
      layout, staging, base: plan,
      indexContext: this._newIndexCtx(),
      tailOk: true,
    });
  },

  /** Start (or reuse) an async indexing job scanning [base, total) across segments into a staging room.
   *  When done: if a live placeholder exists, transplant state and replay journal; otherwise store in _prewarmed. */
  _startIndexJob(roomId, layout, base) {
    const existing = this._indexJobs.get(roomId);
    if (existing) return existing;
    const job = {
      id: roomId,
      cancelled: false,
      error: null,
      restarts: 0,
      startedAt: Date.now(),
      promise: null,
      _resolve: null,
    };
    this._prepareIndex(job, layout, base);
    job.promise = new Promise((resolve) => { job._resolve = resolve; });
    this._indexJobs.set(roomId, job);
    // A failure or zero-byte repair can settle before the first async
    // read. Install the live placeholder before any such settlement.
    queueMicrotask(() => {
      if (job.cancelled) this._settleIndexJob(job);
      else this._runIndexJob(job);
    });
    return job;
  },

  /** Asynchronously scan virtual range [from, total) across segments (256KB chunks + setImmediate yield).
   *  Returns virtual offset reached; captures manifest state for segments listed in _captureNeed. */
  async _scanVirtualAsync(job, from, total) {
    const { staging } = job;
    const ranges = this._segRanges(staging, total - staging.sealedBytes);
    let base = 0;
    for (const segment of ranges) {
      const segEnd = base + segment.bytes;
      if (segEnd > from) {
        const localStart = Math.max(0, from - base);
        const localEnd = Math.min(segment.bytes, total - base);
        if (localEnd > localStart) {
          const linesAtStart = job.indexContext.lines;
          const firstSeqBefore = job.indexContext.firstSeq;
          const { position } = await this._scanRangeAsync(staging, segment.file, localStart, localEnd, job.indexContext, () => job.cancelled);
          from = base + position;
          if (!segment.sealed && localStart === 0 && !firstSeqBefore && job.indexContext.firstSeq && !staging._segFirstSeq) {
            staging._segFirstSeq = job.indexContext.firstSeq;
          }
          if (position < localEnd) {
            if (!job.cancelled && segment.sealed) throw new Error("Sealed transcript shortened during scan");
            return from;
          }
          // A checkpoint written immediately after a full cold scan can
          // seal this segment. Reuse its line count instead of reading the
          // whole transcript synchronously a second time. Retain -1 when
          // a checkpoint skipped the beginning of the active segment.
          if (!segment.sealed) {
            const lines = job.indexContext.lines - linesAtStart;
            if (localStart === 0) staging._segLines = lines;
            else if (staging._segLines >= 0) staging._segLines += lines;
          }
          if (segment.sealed && localStart === 0 && staging._captureNeed && staging._captureNeed.has(segment.idx)) {
            staging._scanSkipped = (staging._scanSkipped || 0) + job.indexContext.skipped;
            this._captureSegState(staging, job.indexContext, segment.idx, job.indexContext.lines - linesAtStart);
            job.indexContext = this._newIndexCtx();
          }
        }
      }
      base = segEnd;
    }
    return from;
  },

  async _runIndexJob(job) {
    try {
      while (!job.cancelled) {
        const { layout, staging, base } = job;
        const start = base.end;
        const minimum = Math.max(0, start - staging.sealedBytes);
        const repaired = !layout.active.exists || await repairTailAsync(job, minimum);
        if (job.cancelled) break;
        job.tailOk = repaired === true;
        let position = start;
        let readError;
        if (repaired !== null && layout.total > start) {
          try { position = await this._scanVirtualAsync(job, start, layout.total); }
          catch (error) { readError = error; }
        }
        if (job.cancelled) break;
        // Writes from this server are still in the live room's journal.
        // Any other change can be a restore, even in place with a matching
        // size and mtime. Never publish a mix of two versions or reuse the
        // first file's checkpoint boundary in its replacement.
        if (repaired !== null && currentFiles(layout)) {
          if (readError) throw readError;
          if (position !== layout.total) throw new Error("Transcript read stopped before the end");
          this._finishIndex(staging, job.indexContext);
          if (!staging.rev) staging.rev = newRev();
          staging._fileStamp = fileStamp(staging.file);
          if (staging.segs.some((segment, i) => segment.segmentNumber !== i + 1)) this._markIndexFailed(staging, "missing sealed segment");
          // Capture clean disk state right after indexing completes so future seals skip rescanning.
          this._captureDiskState(staging);
          // Corrupt file lacking a complete newline boundary: report truncated instead of complete history.
          if (!job.tailOk) this._markIndexFailed(staging, "file tail is truncated with no complete newline boundary");
          const ms = Date.now() - job.startedAt;
          const skipped = (staging._scanSkipped || 0) + job.indexContext.skipped;
          if (skipped || ms > 1000) {
            console.warn(`[store] room ${job.id} async index complete: seq=${staging.seq} skipped=${skipped} elapsed=${ms}ms`);
          }
          await saveOpenMetadata(this, job);
          if (job.cancelled || currentFiles(layout)) break;
        }
        this._resetRoomData(staging);
        const current = this._layoutIn(job.id, staging.dir);
        if (repaired === false || !current.exists || job.restarts >= 1) {
          throw new Error("Transcript changed during repair or repeated scan");
        }
        job.restarts++;
        this._prepareIndex(job, current, fullScan(current));
      }
    } catch (scanError) {
      job.error = scanError;
    }
    this._settleIndexJob(job);
  },

  /** Settle an indexing job: transplant or prewarm on success, mark indexPartial and degrade on error, discard if canceled. */
  async _settleIndexJob(job) {
    if (this._indexJobs.get(job.id) === job) this._indexJobs.delete(job.id);
    const { staging } = job;
    try {
      if (!job.cancelled) {
        if (job.error) {
          this._markIndexFailed(staging, `index build failed: ${job.error.message}`);
          console.warn("[store] index build failed (degrading room to hot-cache reads):", job.id, job.error.message);
        }
        const live = this.rooms.get(job.id);
        if (live && live._indexing && live._indexJob === job) {
          this._transplantIndex(live, staging);
          live._indexing = false;
          live._indexJob = null;
          live.lastActivity = Date.now();
          if (live._encMetaNeedsFlush) {
            live._encMetaNeedsFlush = false;
            this._encProbeCache.delete(live.id);
            if (live.metaWritten && this.persist && encMetaOf(live.metaExtra)) {
              const metadataRecord = { k: "meta", seq: 0, rev: live.rev, headTruncated: live.headTruncated || undefined };
              Object.assign(metadataRecord, live.metaExtra);
              this._writeLine(live, JSON.stringify(metadataRecord), { flush: true });
            }
          }
          const journal = live._journal || [];
          live._journal = null;
          for (const operation of journal) this._replayJournalOp(live, operation);
          // The checkpoint covers the scanned prefix, not messages that
          // arrived while reading. Persist those before notifying waiters.
          // Branch replacement can have installed a different generation.
          if (journal.length && this.rooms.get(live.id) === live && live.buf.length) {
            this._flush(live, { sync: false, allowCheckpoint: false });
            if (live._unsynced && !live._writeFailures) {
              live._replaySync = job.promise;
              this._retiringIndexes.add(job.promise);
              try { await syncReplayed(this, live); }
              finally {
                this._retiringIndexes.delete(job.promise);
                if (live._replaySync === job.promise) live._replaySync = null;
              }
            }
          }
        } else if (!job.error && !staging._indexFailed && !staging.indexPartial) {
          // Preheat is not activity: stamp the entry with the file's recorded
          // last write (from the layout this scan was based on), so a prewarmed
          // room ages by its on-disk record instead of the boot time.
          if (job.layout && job.layout.active && job.layout.active.mtimeMs) staging.lastActivity = job.layout.active.mtimeMs;
          const lay = this._layoutIn(job.id, staging.dir);
          if (lay.exists) {
            this._rememberPrewarmed(job.id, {
              room: staging,
              layout: lay,
            });
          }
        }
      }
    } catch (settleError) {
      console.warn("[store] failed to settle index job:", job.id, settleError.message);
    } finally {
      job._resolve();
    }
  },

  /** Transplant indexed state from staging onto the live placeholder (preserving object identity). */
  _transplantIndex(live, staging) {
    live.rev = staging.rev;
    live.metaWritten = staging.metaWritten;
    const liveEnc = encMetaOf(live.metaExtra);
    const stagingEnc = encMetaOf(staging.metaExtra);
    // The completed scan is authoritative. A temporary marker from
    // a journaled envelope can only fill an otherwise missing marker.
    live.metaExtra = staging.metaExtra;
    if (liveEnc && !stagingEnc) {
      live.metaExtra = { ...(staging.metaExtra || {}), enc: 1 };
      live._encMetaNeedsFlush = true;
    }
    live.headTruncated = staging.headTruncated;
    live.seq = staging.seq;
    live.recent = staging.recent;
    live.recentBytes = staging.recentBytes;
    live._cacheSaved = 0;
    this._budget.update(live);
    live.superseded = staging.superseded;
    live.pendingRemotes = staging.pendingRemotes;
    live.toolMetas = staging.toolMetas;
    live.msgCount = staging.msgCount;
    live.firstMsgHash = staging.firstMsgHash;
    live._hashTail = staging._hashTail;
    live.lastMsgHash = staging.lastMsgHash;
    live.ckpt = staging.ckpt;
    live._ckptReject = staging._ckptReject;
    live._ckptRejectWarnAt = staging._ckptRejectWarnAt;
    live._indexFailed = staging._indexFailed;
    live.indexPartial = staging.indexPartial;
    live._indexWarned = staging._indexWarned;
    live.dir = staging.dir;
    live.segs = staging.segs;
    live.sealedBytes = staging.sealedBytes;
    live._manifestEntries = staging._manifestEntries;
    live._segLines = staging._segLines;
    live._segFirstSeq = staging._segFirstSeq;
    live._segLastSeq = staging._segLastSeq;
    live._observed = staging._observed;
    live._fileStamp = staging._fileStamp;
    live._diskState = staging._diskState;
    live._diskStateStale = staging._diskStateStale;
    live.dirSynced = staging.dirSynced;
    live._dirSyncTries = staging._dirSyncTries;
    live._dirSyncRetryAt = staging._dirSyncRetryAt;
  },

  /** Queue write operations while async indexing is in flight so they never mutate half-built state. */
  _journalIfIndexing(room, operation) {
    if (!room || !room._indexing) return false;
    (room._journal || (room._journal = [])).push(operation);
    return true;
  },

  /** Replay one journaled operation now that _indexing is cleared (runs normal path including anchor checks). */
  _replayJournalOp(room, operation) {
    try {
      if (operation.op === "record") this.record(room.id, operation.event);
      else if (operation.op === "toolEnd") this.recordToolEnd(room.id, operation.event);
      else if (operation.op === "settleRestored") this.settleRestored(room.id, operation.ids, operation.current);
      else if (operation.op === "remoteFailed") this.markRemoteFailed(room.id, operation.text, operation.cid, operation.h);
      else if (operation.op === "seed") this.seedOrMerge(room.id, operation.messages, { truncated: operation.truncated, keepLive: operation.keepLive });
      else if (operation.op === "append") this.appendMessages(room.id, operation.base, operation.messages);
    } catch (replayError) {
      console.warn("[store] failed to replay journaled operation during indexing (skipping):", room.id, operation.op, replayError.message);
    }
  },

  /** Cancel an in-flight indexing job (for reset/drop); stops at the next chunk boundary and discards staging. */
  _cancelIndexJob(roomId) {
    const job = this._indexJobs.get(roomId);
    if (!job) return false;
    job.cancelled = true;
    this._indexJobs.delete(roomId);
    // A cancelled reader can still own a descriptor or temporary file.
    // Wait for its cleanup before releasing this directory at shutdown.
    this._retiringIndexes.add(job.promise);
    job.promise.then(() => this._retiringIndexes.delete(job.promise));
    return true;
  },

  /** Disk record -> hot-cache entry; slices canonical msg lines directly to avoid re-stringifying. */
  _entryFromRecord(record, line) {
    if (record.k === "remote") {
      if (record.enc === 1) return { k: "remote", seq: record.seq, h: record.h, json: remoteEnvelopeJson(record) };
      return { k: "remote", seq: record.seq, text: record.text, json: remoteJson(record.text, record.at || 0, cleanCid(record.cid)) };
    }
    const sealed = record.enc === 1;
    let json = null;
    if (line && line.endsWith("}")) {
      const prefix = (sealed ? MSG_ENC_PREFIX : MSG_PREFIX).exec(line);
      // A prefix alone cannot rule out extra fields after the payload.
      // Count k, seq and either m or the four public envelope fields.
      // A leading echoRef and the reverse reader's raw line are internal.
      if (prefix && Object.keys(record).length === (sealed ? 6 : 3) +
          Number(prefix[0].includes('"echoRef":')) + Number(record._line === line)) {
        const body = line.slice(prefix[0].length, -1);
        json = sealed ? `{"enc":1,${body}}` : body;
      }
    }
    if (json === null) json = sealed ? envelopeFrameJson(record) : JSON.stringify(record.m);
    const entry = { k: "msg", seq: record.seq, json };
    if (record.enc === 1 && typeof record.h === "string") entry.h = record.h;
    return entry;
  },

  _cachePush(room, entry) {
    appendRecent(room, entry);
    this._trimRecent(room);
  },

  _trimRecent(room) {
    let drop = 0;
    let bytes = room.recentBytes;
    // When persistence is off, trim by bytes only (keeping at least one item) so history has no count cliff.
    // When persistence is on, trim by both count and bytes; snapshots backfill older items from disk.
    while (
      room.recent.length - drop > 1 &&
      ((this.persist && room.recent.length - drop > this.cacheSize) || bytes > this.cacheMaxBytes)
    ) {
      bytes -= entryBytes(room.recent[drop]);
      if (room._cacheSaved) room._cacheSaved -= savedBytes(room.recent[drop]);
      drop++;
    }
    if (drop) {
      if (drop === 1) room.recent.shift();
      else room.recent.splice(0, drop);
      room.recentBytes = bytes;
    }
    this._budget.update(room);
  },

  // ---------- Checkpoints ----------

  /** A whole-record suffix. Alignment hashes are much smaller than messages. */
  _packRecent(recent, defer = false) {
    let start = recent.length;
    let free = CKPT_RECENT_MAX_BYTES;
    while (start > 0 && recent.length - start < CKPT_RECENT_MAX) {
      const bytes = entryBytes(recent[start - 1]);
      if (bytes > free) break;
      free -= bytes;
      start--;
    }
    const picked = recent.slice(start);
    // A clean flush keeps a state snapshot in case the next batch seals
    // this segment. Point at immutable entries so packing the hot cache
    // can actually free their strings. Materialize only at serialization.
    if (defer) return picked.map(entry => ({
      k: entry.k, seq: entry.seq, get j() { return entryJson(entry); },
    }));
    return picked.map((cacheEntry) => ({ k: cacheEntry.k, seq: cacheEntry.seq, j: entryJson(cacheEntry) }));
  },

  /** Skip serialization, writes, and logging while cooling down after an oversize checkpoint rejection. */
  _ckptCooling(room) {
    if (!room._ckptReject) return false;
    return this._now() - room._ckptReject.at < this.ckptRejectCooldownMs;
  },

  /**
   * Write a checkpoint only after enough growth since the previous checkpoint.
   * @param {{rev: string | null, _writeFailures: number, _isolated?: boolean, _ckptWriting?: boolean, _indexFailed: boolean,
   *   indexPartial: boolean, dropped: number, fileCapped: boolean, seq: number, msgCount: number, sealedBytes: number, file: string, ckpt?: {end: number} | null}} room
   * @param {{minBytes?: number}} [options]
   */
  _needsCheckpoint(room, options = {}) {
    const { minBytes = this.ckptMinBytes } = options;
    if (!room.rev || this._closing || room._writeFailures || room._isolated || !this.persist || room._ckptWriting || !canSaveState(room)) return false;
    if (this._ckptCooling(room)) return false;
    if (!room.seq && !room.msgCount) return false;
    // Virtual size/interval across all segments.
    let size = room.sealedBytes || 0;
    try { size += fs.statSync(room.file).size; } catch { return false; }
    if (size <= 0 || size < minBytes) return false;
    if (room.ckpt && size - room.ckpt.end < this.ckptIntervalBytes) return false;
    return true;
  },

  _maybeCheckpoint(room, options) {
    return this._needsCheckpoint(room, options) && this._writeCheckpoint(room);
  },

  _checkpointData(room) {
    const state = this._statePayload(room);
    const minimum = pendingBytes(state, this.ckptPayloadMaxBytes);
    const payload = minimum <= this.ckptPayloadMaxBytes ? JSON.stringify(state) : null;
    const length = payload === null ? minimum : Buffer.byteLength(payload) + 1;
    if (length > this.ckptPayloadMaxBytes) {
      const now = this._now();
      room._ckptReject = { at: now, bytes: length };
      // Rate-limit oversize warnings as well.
      if (now - room._ckptRejectWarnAt >= this.ckptRejectCooldownMs) {
        room._ckptRejectWarnAt = now;
        console.warn(
          `[store] room ${room.id} checkpoint too large (${length} bytes > ${this.ckptPayloadMaxBytes}); ` +
            `skipping retries for ${Math.ceil(this.ckptRejectCooldownMs / 1000)}s`,
        );
      }
      return false;
    }
    // This is a restart accelerator. Reserve the final part of the
    // room budget for messages and never latch a cap on metadata alone.
    if (this.maxRoomFileBytes > 0 && room.sealedBytes + fs.statSync(room.file).size + length >
        this.maxRoomFileBytes * ROOM_FILE_WARN_RATIO) return false;
    const lineBuf = Buffer.from(payload + "\n", "utf8");
    return { payload, lineBuf };
  },

  _appendCheckpoint(room, { payload, lineBuf }) {
    // Append checkpoint line safely so partial writes are truncated cleanly.
    const appended = this._appendBatch(room, lineBuf, 1);
    if (!appended.ok) {
      if (appended.tooLarge) return false;
      console.warn("[store] failed to append checkpoint line (continuing with normal appends/full scan):", room.id, appended.error && appended.error.message);
      return false;
    }
    // The line exists even when the next sync fails. Include it exactly
    // once in the segment event count without advancing the pointer.
    this._noteAppended(room, [payload]);
    // Use appended.off in case tail repair trimmed bytes; store virtual offset across segments.
    const off = room.sealedBytes + appended.off;
    const sum = sha1(lineBuf.subarray(0, -1));
    const pointer = { v: CKPT_VERSION, room: room.id, rev: room.rev, off, len: lineBuf.length, sum, at: Date.now() };
    return pointer;
  },

  _acceptCheckpoint(room, pointer, started) {
    const { off, len, sum } = pointer;
    room.ckpt = { off, len, end: off + len, sum };
    room._ckptReject = null;
    room._ckptRejectWarnAt = 0;
    const elapsedMs = Date.now() - started;
    if (elapsedMs > 200) console.warn(`[store] room ${room.id} checkpoint write slow: ${len} bytes in ${elapsedMs}ms`);
    return true;
  },

  /** Append a {k:"ckpt",...} line and update <room>.ckpt.json atomically only after fsync succeeds. */
  _writeCheckpoint(room) {
    if (this._closing || room._writeFailures || room._isolated || !this.persist || room._ckptWriting || !canSaveState(room)) return false;
    if (this._ckptCooling(room)) return false; // Enforce cooldown even on direct internal/test calls
    if (!room.rev || (!room.seq && !room.msgCount)) return false;
    room._ckptWriting = true;
    try {
      // Flush pending writes first so the checkpoint covers persisted records.
      this._flush(room, { sync: true, allowCheckpoint: false });
      // A failed flush can also empty its buffer by reaching a limit.
      if (room.buf.length || room._syncPending || room._writeFailures || !canSaveState(room)) return false;
      const data = this._checkpointData(room);
      if (!data) return false;
      const started = Date.now();
      const pointer = this._appendCheckpoint(room, data);
      if (!pointer || !this._fsyncFile(room.file, room._fileStamp)) return false;
      if (!this._writeCheckpointPointer(room, pointer)) return false;
      return this._acceptCheckpoint(room, pointer, started);
    } catch (checkpointError) {
      console.warn("[store] failed to write checkpoint (continuing with normal appends/full scan):", room.id, checkpointError.message);
      return false;
    } finally {
      room._ckptWriting = false;
    }
  },

  /** Write pointer via temp file + fsync + rename so partial JSON never replaces a valid pointer. */
  _writeCheckpointPointer(room, pointer) {
    const file = this._ckptFile(room.id, room.dir);
    const temporaryFile = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temporaryFile, "w");
      fs.writeFileSync(fd, JSON.stringify(pointer) + "\n", "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporaryFile, file);
      // Force directory fsync so the renamed pointer survives power loss.
      this._syncRoomDir(room, { force: true });
      return true;
    } catch (pointerError) {
      console.warn("[store] failed to write checkpoint pointer (keeping previous pointer):", room.id, pointerError.message);
      try { fs.unlinkSync(temporaryFile); } catch {}
      return false;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  _removeCheckpointPointer(roomId) {
    let removed = false;
    const file = this._ckptFile(roomId);
    try { fs.unlinkSync(file); removed = true; } catch {}
    // Sync directory entry after delete so stale pointers do not reappear on power loss.
    if (removed) this._fsyncDir(path.dirname(file));
  },

  // ---------- Constructor async prewarm ----------

  /** Load at most prewarmMaxRooms candidates. Keep only one parsed
   * manifest/checkpoint live per pass, even when thousands qualify. */
  async _prewarmAll() {
    this._prewarmPending++;
    try {
      const jobs = await this._prewarmCandidates();
      let started = 0;
      for (const spec of jobs) {
        if (this._closing || started >= this.prewarmMaxRooms || this._prewarmed.size >= this.prewarmMaxRooms) break;
        if (this._budget.limit && this._budget.resident + this._budget.warm >= this._budget.limit) break;
        if (this.rooms.has(spec.id) || this._prewarmed.has(spec.id) || this._indexJobs.has(spec.id)) continue;
        try {
          const pinned = this._roomDirs.get(spec.id);
          if (pinned && spec.dir && spec.dir !== pinned) continue;
          const layout = this._layoutIn(spec.id, spec.dir || this._roomDir(spec.id));
          if (!layout.exists || layout.unclaimed || layout.total < this.prewarmMinBytes) continue;
          const base = this._probeBase(spec.id, layout, { quiet: true, prewarm: true });
          if (!base || layout.total - base.end < this.prewarmMinBytes) {
            await new Promise(resolve => setImmediate(resolve));
            continue;
          }
          started++;
          await this._startIndexJob(spec.id, layout, base).promise;
        } catch (error) {
          console.warn("[store] prewarm error (will reindex on first open):", spec.id, error.message);
        }
      }
    } catch (error) {
      console.warn("[store] could not enumerate prewarm candidates:", error.message);
    } finally {
      this._prewarmPending--;
      this._notifyPrewarm();
    }
  },
});

module.exports = indexingMethods;
