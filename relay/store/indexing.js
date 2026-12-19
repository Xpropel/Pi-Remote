"use strict";
/**
 * relay/store/indexing.js — Room opening, sync & async chunked indexing,
 * prewarm queue, tail repair, line ingestion, hot-cache & reverse scanning,
 * checkpoints, and async index job settlement/transplant.
 *
 * Methods exported here are installed onto `RoomStore.prototype` by `relay/store.js`.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");
const {
  WRAPPED_KEY_MAX_BYTES,
  MSG_PREFIX,
  MSG_ENC_PREFIX,
  HMAC_HEX_RE,
  ACK_FP_RE,
  TOOLMETA_CKPT_MAX,
  CKPT_VERSION,
  PREWARM_CHUNK,
  CKPT_RECENT_MAX,
  CKPT_RECENT_MAX_BYTES,
  CKPT_RECENT_MIN_MSGS,
  sha1,
  packSeqs,
  packedSeqsValid,
  unpackSeqs,
  cleanCid,
  cleanToolMeta,
  safeRoomId,
  contentText,
  hashOf,
  cleanEchoH,
  envelopeFrameJson,
  remoteEnvelopeJson,
  encMetaOf,
  newRev,
  remoteJson,
} = require("./codec");

const indexingMethods = {
  /** Wait until constructor-triggered async prewarming completes (for tests/ops; read APIs remain synchronous). */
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
    if (!job) return Promise.resolve();
    return job.promise;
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
    if (prewarmed.timer) clearTimeout(prewarmed.timer);
    return true;
  },

  /** Store a prewarmed result enforcing max count and TTL (evicting oldest past prewarmMaxRooms).
   *  TTL applies only while unopened; adopted rooms follow normal idle eviction (R-4 item 3). */
  _rememberPrewarmed(roomId, entry) {
    this._dropPrewarmed(roomId);
    while (this._prewarmed.size >= this.prewarmMaxRooms) {
      const oldestRoomId = this._prewarmed.keys().next().value;
      if (!this._dropPrewarmed(oldestRoomId)) break;
    }
    if (this.prewarmTtlMs > 0) {
      entry.timer = setTimeout(() => {
        const current = this._prewarmed.get(roomId);
        if (current === entry) this._prewarmed.delete(roomId);
      }, this.prewarmTtlMs);
      if (entry.timer.unref) entry.timer.unref();
    }
    this._prewarmed.set(roomId, entry);
  },

  _newRoom(roomId, file) {
    return {
      id: roomId,
      file,
      rev: null,
      metaWritten: false,
      metaExtra: null,   // Extra fields outside standard meta keys (rev/headTruncated) preserved verbatim
      headTruncated: false,
      seq: 0,
      // Hot cache entries: {k, seq, json} where json is the message JSON delivered to the UI
      recent: [],
      recentBytes: 0,
      superseded: new Set(),
      // Remote echoes not yet superseded by a matching user message (oldest -> newest). Cannot scan only hot cache tail
      // because steer messages wait for the current turn's tool calls to finish before becoming user messages.
      pendingRemotes: [],
      // Ended-tool metadata: toolCallId -> {toolCallId, isError?, exit_code?, wall_time_seconds?, termStatus?, endedAt}.
      // Consumes no seq and stays out of message history; Map insertion order is replay order (oldest -> newest).
      toolMetas: new Map(),
      buf: [],
      metaLine: null,    // Pinned meta line in buffer: never dropped during buffer trimming (keeps rev intact)
      dropped: 0,        // Buffered lines dropped during sustained write failures (exposed via info())
      resetFailed: false, // Previous reset failed to truncate disk file: refuse seed/append
      timer: null,
      lastActivity: Date.now(),
      msgCount: 0,       // Stored message count (for positional alignment)
      firstMsgHash: null,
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
      dir: null,         // Room directory (grouped dir or this.dir); file is always <dir>/<id>.jsonl (active segment)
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
    room.superseded = new Set();
    room.pendingRemotes = [];
    room.toolMetas = new Map();
    room.msgCount = 0;
    room.firstMsgHash = null;
    room.lastMsgHash = null;
    room.ckpt = null;
    room._indexFailed = false;
    room.indexPartial = false;
  },

  _room(roomId, { create = false } = {}) {
    let room = this.rooms.get(roomId);
    if (room) { room.lastActivity = Date.now(); return room; }
    if (!safeRoomId(roomId)) return null;
    const dir = this._roomDir(roomId, { create });
    const layout = this.persist ? this._layoutIn(roomId, dir) : null;
    const onDisk = !!(layout && layout.exists);
    if (!create && !onDisk) {
      this._dropPrewarmed(roomId);
      return null;
    }
    if (onDisk) {
      // Prewarmed index: adopt directly when the on-disk fingerprint still matches.
      const prewarmed = this._prewarmed.get(roomId);
      if (prewarmed) {
        this._dropPrewarmed(roomId);
        if (this._layoutMatchesFp(layout, prewarmed.fingerprint)) {
          room = prewarmed.room;
          room.lastActivity = Date.now();
          room.buf = [];
          room.timer = null;
          room.dirSynced = true; // File already existed on disk; directory entry is already durable
          this.rooms.set(roomId, room);
          return room;
        }
      }
      // Index job already in flight (prewarm or earlier touch): attach a placeholder instead of scanning twice (R-4).
      const flying = this._indexJobs.get(roomId);
      if (flying) return this._placeholderRoom(roomId, layout, flying);
      // Scan bytes (total - base.end) above threshold -> async chunked indexing; otherwise fast synchronous open.
      const base = this._probeBase(roomId, layout);
      const scanBytes = Math.max(0, layout.total - base.end);
      if (scanBytes > this.syncScanMaxBytes) {
        return this._placeholderRoom(roomId, layout, this._startIndexJob(roomId, layout, base));
      }
      return this._openRoomSync(roomId, layout, base);
    }
    this._dropPrewarmed(roomId);
    room = this._newRoom(roomId, path.join(dir, `${roomId}.jsonl`));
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
    room.dirSynced = true; // Existing file; directory entry already durable
    room._indexing = true;
    room._indexJob = job;
    room._journal = [];
    this.rooms.set(roomId, room);
    return room;
  },

  /** Synchronous open: scan only the tail past `base` (checkpoint or manifest), or full scan when base is "none". */
  _openRoomSync(roomId, layout, base) {
    const room = this._newRoom(roomId, layout.active.file);
    room.dir = layout.dir;
    room.segs = layout.sealed.map((sealedSegment) => ({ ...sealedSegment }));
    room.sealedBytes = layout.sealedBytes;
    room._manifestEntries = base.entries;
    room._segLines = -1; // Inherited active segment: line count unknown; count \n on seal
    room.dirSynced = true; // Existing file; no directory sync needed
    let fullScanned = false;
    let restored = false;
    if (base.kind !== "none") {
      try {
        // Repair partial tail only past the known newline boundary after base.end.
        const tailOk = this._repairTail(room, Math.max(0, base.end - layout.sealedBytes));
        // Capture missing manifest state for sealed segments traversed from offset 0.
        room._captureNeed = this._captureNeedFor(layout, base.entries, base.end);
        restored = this._restoreFromBase(room, base);
        // No newline boundary past base: truncated tail must be flagged instead of appearing complete.
        if (restored && !tailOk) this._markIndexFailed(room, "tail after checkpoint is truncated and unrecoverable");
      } catch (restoreError) {
        console.warn("[store] base state restore failed; falling back to full scan:", roomId, restoreError.message);
        restored = false;
      }
    }
    if (!restored) {
      this._resetRoomData(room);
      room._captureNeed = this._captureNeedFor(layout, base.entries, 0);
      const tailOk = this._repairTail(room); // Repair any partial line left by a crash before indexing
      this._indexFile(room);
      // Corrupt file with no newline boundary: mark partial so snapshots report truncated.
      if (!tailOk) this._markIndexFailed(room, "file tail is truncated with no complete newline boundary");
      fullScanned = true;
    }
    if (!room.rev) room.rev = newRev();
    // The idle-eviction clock starts from the file's own last write, not from
    // this process opening the room: a stored room nobody has touched since
    // startup must age by its on-disk record, not by the boot time. Later
    // touches still refresh the stamp through _room().
    if (layout.active.mtimeMs) room.lastActivity = layout.active.mtimeMs;
    this.rooms.set(roomId, room);
    if (room._captureFilled) {
      this._writeManifest(room);
      room._captureFilled = false;
    }
    room._captureNeed = null;
    // Index matches disk verbatim after open: capture state so future sealing skips rescanning.
    this._captureDiskState(room);
    // Write an initial checkpoint right after a full scan (any size) so next restart only scans the tail.
    this._maybeCheckpoint(room, fullScanned ? { minBytes: 0 } : undefined);
    return room;
  },

  /** Truncate any incomplete trailing line (prevents gluing the next append onto a torn record).
   *  minPos > 0 limits scanning to bytes after a verified checkpoint newline.
   *  Returns false if the file is corrupt (no newline found) or repair fails. */
  _repairTail(room, minPos = 0) {
    let fd;
    try {
      const size = fs.statSync(room.file).size;
      if (size <= minPos) return true;
      fd = fs.openSync(room.file, "r+");
      // Fast path: check only the final byte when already newline-terminated.
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] === 0x0a) return true;
      // Walk backward in 64KB chunks (a single record can exceed 64KB, so never inspect just one window).
      const cut = this._lastNewlinePos(fd, size, minPos);
      if (cut < 0) {
        if (minPos > 0) {
          // No newline past checkpoint: truncate cleanly back to minPos (guaranteed newline boundary).
          fs.ftruncateSync(fd, minPos);
          console.warn(`[store] room ${room.id} tail after checkpoint was truncated; cut back to ${minPos} (was ${size})`);
          return true;
        }
        console.error(`[store] room ${room.id} has no complete newline within ${size} bytes; leaving corrupt file untruncated`);
        return false;
      }
      fs.ftruncateSync(fd, cut);
      console.warn(`[store] room ${room.id} incomplete tail line truncated to ${cut} (was ${size})`);
      return true;
    } catch (repairError) {
      console.warn("[store] failed to repair file tail:", room.id, repairError.message);
      return false;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** Scan [minPos, size) backward in chunks for the byte offset right after the last newline (-1 if none). */
  _lastNewlinePos(fd, size, minPos = 0) {
    let position = size;
    const CH = 65536;
    while (position > minPos) {
      const chunkBytes = Math.min(CH, position - minPos);
      position -= chunkBytes;
      const chunk = Buffer.alloc(chunkBytes);
      fs.readSync(fd, chunk, 0, chunkBytes, position);
      const newlineOffset = chunk.lastIndexOf(0x0a);
      if (newlineOffset >= 0) return position + newlineOffset + 1;
    }
    return -1;
  },

  _newIndexCtx() {
    return {
      firstLine: null,
      // Compute first/last hashes once at end of scan (intermediate hashes are unused).
      firstMsg: null,
      lastMsg: null,
      // Enc records anchor on their keyed h instead of a parsed message (section 4.1).
      firstHash: null,
      lastHash: null,
      // Temporary ring buffer keeping only the last cacheSize records until JSON materialization.
      tail: [],
      skipped: 0,
      lines: 0,    // Lines fed (for manifest event counts during rebuild)
      firstSeq: 0, // First seq > 0 seen in this context (for manifest firstSeq during rebuild)
    };
  },

  /** Parse one line and update the room index (shared by full scan and checkpoint tail scan).
   *  Explicitly ignores ckpt lines. */
  _ingestLine(room, indexContext, raw) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (indexContext.firstLine === null) indexContext.firstLine = trimmed;
    let record;
    try { record = JSON.parse(trimmed); } catch { indexContext.skipped++; return; }
    if (!record || typeof record.seq !== "number") { indexContext.skipped++; return; }
    if (record.seq > 0 && !indexContext.firstSeq) indexContext.firstSeq = record.seq;
    try {
      // Ignored just like older readers (numeric seq, unknown k)
      if (record.k === "ckpt") return;
      if (record.k === "toolmeta") {
        const toolMetadata = cleanToolMeta(record);
        if (toolMetadata) this._applyToolMeta(room, toolMetadata);
        return;
      }
      if (record.k === "meta") {
        if (typeof record.rev === "string") room.rev = record.rev;
        room.headTruncated = !!record.headTruncated;
        room.metaWritten = true;
        // Preserve unknown fields (including enc/ackFp/rckWrap) verbatim for subsequent meta lines.
        const extra = {};
        for (const key of Object.keys(record)) {
          if (key === "k" || key === "seq" || key === "rev" || key === "headTruncated") continue;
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
      if (record.seq > room.seq) room.seq = record.seq;
      if (record.k === "msg" && record.enc === 1 && typeof record.ct === "string") {
        // Encrypted record (design section 4.1): the body is an opaque envelope.
        // Anchors come from the keyed h the extension computed; the relay never
        // parses a body here, it only counts, caches the line and matches h.
        if (record.role === "system") return;
        if (typeof record.h === "string" && HMAC_HEX_RE.test(record.h)) {
          if (!indexContext.firstHash) indexContext.firstHash = record.h;
          indexContext.lastHash = record.h;
        }
        room.msgCount += 1;
        indexContext.tail.push({ record, line: trimmed });
        if (record.role === "user") {
          const supersedeHash = cleanEchoH(record.echoH) || (typeof record.h === "string" && HMAC_HEX_RE.test(record.h) ? record.h : null);
          if (supersedeHash) this._supersedePendingByH(room, supersedeHash);
        }
      } else if (record.k === "msg" && record.m) {
        if (record.m.role === "system") return;
        if (!indexContext.firstMsg) indexContext.firstMsg = record.m;
        indexContext.lastMsg = record.m;
        room.msgCount += 1;
        indexContext.tail.push({ record, line: trimmed });
        if (record.m.role === "user") this._supersedePending(room, contentText(record.m));
      } else if (record.k === "remote") {
        if (record.enc === 1 && typeof record.ct === "string") {
          this._rememberRemote(room, { seq: record.seq, h: record.h, ct: record.ct, cid: cleanCid(record.cid) });
        } else {
          this._rememberRemote(room, { seq: record.seq, text: String(record.text || ""), cid: cleanCid(record.cid) });
        }
        indexContext.tail.push({ record, line: trimmed });
      }
      if (indexContext.tail.length > this.cacheSize * 2) indexContext.tail = indexContext.tail.slice(-this.cacheSize);
    } catch { indexContext.skipped++; }
  },

  _finishIndex(room, indexContext) {
    if (!room.firstMsgHash) room.firstMsgHash = indexContext.firstHash || (indexContext.firstMsg ? hashOf(indexContext.firstMsg) : null);
    if (indexContext.lastHash) room.lastMsgHash = indexContext.lastHash;
    else if (indexContext.lastMsg) room.lastMsgHash = hashOf(indexContext.lastMsg);
    const keep = indexContext.tail.length > this.cacheSize ? indexContext.tail.slice(-this.cacheSize) : indexContext.tail;
    for (const { record, line } of keep) this._cachePush(room, this._entryFromRecord(record, line));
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

  /** Line feeder: splits byte chunks by newline, preserving multibyte UTF-8 across chunk boundaries via StringDecoder. */
  _lineFeeder(room, indexContext) {
    const decoder = new StringDecoder("utf8");
    let carry = "";
    return (buf) => {
      const lines = (carry + decoder.write(buf)).split("\n");
      carry = lines.pop();
      for (const line of lines) {
        indexContext.lines++;
        this._ingestLine(room, indexContext, line);
      }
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
        if (bytesRead <= 0) break;
        position += bytesRead;
        feed(buf.subarray(0, bytesRead));
      }
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** Async chunked scan of [start, end): PREWARM_CHUNK (256KB) chunks yielding via setImmediate (R-4).
   *  Returns {position} reached (less than end on cancellation or EOF). Rejects on I/O error. */
  _scanRangeAsync(room, file, start, end, indexContext, shouldStop) {
    return new Promise((resolve, reject) => {
      let fd;
      let position = Math.max(0, start);
      const feed = this._lineFeeder(room, indexContext);
      const cleanup = () => {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch {} fd = undefined; }
      };
      const step = () => {
        try {
          if ((shouldStop && shouldStop()) || position >= end) { cleanup(); resolve({ position }); return; }
          if (fd === undefined) fd = fs.openSync(file, "r");
          const chunkBytes = Math.min(PREWARM_CHUNK, end - position);
          const buf = Buffer.alloc(chunkBytes);
          const bytesRead = fs.readSync(fd, buf, 0, chunkBytes, position);
          if (bytesRead <= 0) { cleanup(); resolve({ position }); return; } // File shortened: settle with position read; caller reconciles
          position += bytesRead;
          feed(buf.subarray(0, bytesRead));
          setImmediate(step);
        } catch (readError) {
          cleanup();
          reject(readError);
        }
      };
      setImmediate(step);
    });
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
    if (!packedSeqsValid(record.superseded, record.maxSeq)) return "invalid or oversized superseded ranges";
    for (const cacheEntry of record.recent) {
      if (
        !cacheEntry || (cacheEntry.k !== "msg" && cacheEntry.k !== "remote") || !Number.isInteger(cacheEntry.seq) ||
        cacheEntry.seq <= 0 || cacheEntry.seq > record.maxSeq || typeof cacheEntry.j !== "string"
      ) {
        return "invalid recent entry";
      }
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
    const pointerFile = this._ckptFile(roomId);
    let raw;
    try { raw = fs.readFileSync(pointerFile, "utf8"); } catch { return null; }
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
  _statePayload(room) {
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
      recent: this._packRecent(room.recent),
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
    const previousEntry = room._manifestEntries[segIdx] || {};
    room._manifestEntries[segIdx] = {
      file: segment.name,
      bytes: segment.bytes,
      events: segLines || previousEntry.events || 0,
      firstSeq: firstSeq || previousEntry.firstSeq || 0,
      lastSeq: room.seq,
      state: this._statePayload(room),
    };
    room._captureFilled = true;
  },

  /** Load validated checkpoint state onto a room (without tail scan); shared by sync and async opens. */
  _applyCheckpointState(room, checkpoint) {
    this._applyStateRec(room, checkpoint.record);
    room.ckpt = { off: checkpoint.off, len: checkpoint.len, end: checkpoint.end, sum: checkpoint.sum };
  },

  /** Load aggregate state fields onto a room without touching room.ckpt (shared by manifest entries and checkpoints). */
  _applyStateRec(room, record) {
    const superseded = unpackSeqs(record.superseded, record.maxSeq);
    if (!superseded) throw new Error("invalid or oversized superseded ranges"); // Defense in depth: _readCheckpoint validates first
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
    room.lastMsgHash = record.lastHash == null ? null : record.lastHash;
    room.superseded = superseded;
    this._trimSuperseded(room, true); // Trim older checkpoints exceeding the current superseded cap
    room.pendingRemotes = pending;
    room.toolMetas = new Map();
    for (const storedToolMeta of record.toolMetas) {
      const toolMetadata = cleanToolMeta(storedToolMeta);
      if (toolMetadata) this._applyToolMeta(room, toolMetadata);
    }
    this._trimToolMetas(room);
    room.recent = [];
    room.recentBytes = 0;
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

  /** Start (or reuse) an async indexing job scanning [base, total) across segments into a staging room.
   *  When done: if a live placeholder exists, transplant state and replay journal; otherwise store in _prewarmed. */
  _startIndexJob(roomId, layout, base) {
    const existing = this._indexJobs.get(roomId);
    if (existing) return existing;
    const staging = this._newRoom(roomId, layout.active.file);
    staging.dir = layout.dir;
    staging.segs = layout.sealed.map((sealedSegment) => ({ ...sealedSegment }));
    staging.sealedBytes = layout.sealedBytes;
    staging._segLines = -1; // Inherited active segment: line count unknown; count \n on seal
    staging._manifestEntries = base ? base.entries : layout.sealed.map(() => null);
    staging.dirSynced = true; // Existing file; directory entry already durable
    let plan = base || { kind: "none", end: 0, checkpoint: null, entries: staging._manifestEntries };
    if (plan.kind !== "none") {
      try {
        this._applyBase(staging, plan);
      } catch {
        plan = { kind: "none", end: 0, checkpoint: null, entries: staging._manifestEntries }; // Defense: fall back to full scan
      }
    }
    staging._captureNeed = this._captureNeedFor(layout, staging._manifestEntries, plan.end);
    staging._scanSkipped = 0;
    const job = {
      id: roomId, layout, file: layout.active.file, staging,
      base: plan,
      checkpoint: plan.kind === "ckpt" ? plan.checkpoint : null,
      indexContext: this._newIndexCtx(),
      cancelled: false,
      error: null,
      tailOk: true,
      restarts: 0,
      startedAt: Date.now(),
      promise: null,
      _resolve: null,
    };
    job.promise = new Promise((resolve) => { job._resolve = resolve; });
    this._indexJobs.set(roomId, job);
    this._runIndexJob(job);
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
          if (position < localEnd) return from;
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
    const { staging } = job;
    try {
      // Repair any partial tail after base.end before determining total bytes to scan.
      job.tailOk = this._repairTail(staging, Math.max(0, job.base.end - staging.sealedBytes));
      let from = job.base.end;
      let ino = null;
      for (;;) {
        if (job.cancelled) break;
        let st = null;
        try { st = fs.statSync(job.file); } catch {}
        const total = staging.sealedBytes + (st ? st.size : 0);
        if (st && ino === null) ino = st.ino;
        if (!st || (ino !== null && st.ino !== ino) || total < from) {
          // File truncated/rotated/deleted during indexing: restart at most once, then fail and degrade.
          if (job.restarts >= 1) throw new Error("file changed repeatedly during indexing; aborting index");
          job.restarts += 1;
          this._resetRoomData(staging);
          const relayout = this._layoutIn(job.id, staging.dir);
          job.layout = relayout;
          staging.segs = relayout.sealed.map((sealedSegment) => ({ ...sealedSegment }));
          staging.sealedBytes = relayout.sealedBytes;
          job.base = this._probeBase(job.id, relayout, { quiet: true });
          staging._manifestEntries = job.base.entries;
          if (job.base.kind !== "none") {
            try { this._applyBase(staging, job.base); } catch { job.base = { kind: "none", end: 0, checkpoint: null, entries: staging._manifestEntries }; }
          }
          job.checkpoint = job.base.kind === "ckpt" ? job.base.checkpoint : null;
          staging._captureNeed = this._captureNeedFor(relayout, staging._manifestEntries, job.base.end);
          staging._scanSkipped = 0;
          job.indexContext = this._newIndexCtx();
          from = job.base.end;
          job.tailOk = this._repairTail(staging, Math.max(0, from - staging.sealedBytes));
          ino = null;
          continue;
        }
        if (total === from) break;
        // Only external writes can grow the file during indexing (our own writes are journaled); loop to pick them up.
        from = await this._scanVirtualAsync(job, from, total);
      }
    } catch (scanError) {
      job.error = scanError;
    }
    this._settleIndexJob(job);
  },

  /** Settle an indexing job: transplant or prewarm on success, mark indexPartial and degrade on error, discard if canceled. */
  _settleIndexJob(job) {
    if (this._indexJobs.get(job.id) === job) this._indexJobs.delete(job.id);
    const { staging } = job;
    try {
      if (!job.cancelled) {
        if (job.error) {
          this._markIndexFailed(staging, `index build failed: ${job.error.message}`);
          console.warn("[store] index build failed (degrading room to hot-cache reads):", job.id, job.error.message);
        } else {
          this._finishIndex(staging, job.indexContext);
          if (!staging.rev) staging.rev = newRev();
          // Capture clean disk state right after indexing completes so future seals skip rescanning.
          this._captureDiskState(staging);
          // Corrupt file lacking a complete newline boundary: report truncated instead of complete history.
          if (!job.tailOk) this._markIndexFailed(staging, "file tail is truncated with no complete newline boundary");
          const ms = Date.now() - job.startedAt;
          const skipped = (staging._scanSkipped || 0) + job.indexContext.skipped;
          if (skipped || ms > 1000) {
            console.warn(`[store] room ${job.id} async index complete: seq=${staging.seq} skipped=${skipped} elapsed=${ms}ms`);
          }
          // Persist any manifest states captured along the way.
          if (staging._captureFilled) {
            this._writeManifest(staging);
            staging._captureFilled = false;
          }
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
          // Match sync open: force a checkpoint after full scan (minBytes:0), default threshold after base restore.
          this._maybeCheckpoint(live, job.base.kind === "none" ? { minBytes: 0 } : undefined);
        } else if (!job.error) {
          // Constructor prewarm with no waiter: checkpoint first (may grow file), then record adoption fingerprint.
          this._maybeCheckpoint(staging, { minBytes: 0 });
          // Preheat is not activity: stamp the entry with the file's recorded
          // last write (from the layout this scan was based on), so a prewarmed
          // room ages by its on-disk record instead of the boot time.
          if (job.layout && job.layout.active && job.layout.active.mtimeMs) staging.lastActivity = job.layout.active.mtimeMs;
          const lay = this._layoutIn(job.id, staging.dir);
          if (lay.exists) {
            this._rememberPrewarmed(job.id, {
              room: staging,
              fingerprint: {
                total: lay.total,
                activeSize: lay.active.size,
                ino: lay.active.ino,
                mtimeMs: lay.active.mtimeMs,
                sealedBytes: lay.sealedBytes,
                segCount: lay.sealed.length,
              },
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
    if (liveEnc) {
      // Preserve enc meta declared on live during async indexing (H-8), while
      // still respecting gate B if disk already had a conflicting ackFp.
      if (stagingEnc && stagingEnc.ackFp && liveEnc.ackFp && stagingEnc.ackFp !== liveEnc.ackFp) {
        live.metaExtra = staging.metaExtra;
      } else {
        live.metaExtra = { ...(staging.metaExtra || {}), ...live.metaExtra };
        live._encMetaNeedsFlush = true;
      }
    } else {
      live.metaExtra = staging.metaExtra;
    }
    live.headTruncated = staging.headTruncated;
    live.seq = staging.seq;
    live.recent = staging.recent;
    live.recentBytes = staging.recentBytes;
    live.superseded = staging.superseded;
    live.pendingRemotes = staging.pendingRemotes;
    live.toolMetas = staging.toolMetas;
    live.msgCount = staging.msgCount;
    live.firstMsgHash = staging.firstMsgHash;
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
    live._diskState = staging._diskState;
    live._diskStateStale = staging._diskStateStale;
    live.dirSynced = true;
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
      else if (operation.op === "remoteFailed") this.markRemoteFailed(room.id, operation.text, operation.cid, operation.h);
      else if (operation.op === "seed") this.seedOrMerge(room.id, operation.messages, { truncated: operation.truncated });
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
    return true;
  },

  /** Disk record -> hot-cache entry; slices canonical msg lines directly to avoid re-stringifying. */
  _entryFromRecord(record, line) {
    if (record.k === "remote") {
      if (record.enc === 1) return { k: "remote", seq: record.seq, h: record.h, json: remoteEnvelopeJson(record) };
      return { k: "remote", seq: record.seq, text: record.text, json: remoteJson(record.text, record.at || 0, cleanCid(record.cid)) };
    }
    let json = null;
    if (line && record.enc === 1 && !record.echoH && MSG_ENC_PREFIX.test(line) && line.endsWith("}")) {
      // Stored line is {"k":"msg","seq":N,"enc":1,"role":..,"h":..,"ct":..}:
      // the frame envelope is the same tail behind an {"enc":1, head.
      const encPrefixMatch = MSG_ENC_PREFIX.exec(line);
      json = `{"enc":1,${line.slice(encPrefixMatch[0].length, -1)}}`;
    } else if (line && MSG_PREFIX.test(line) && line.endsWith("}")) {
      const prefixMatch = MSG_PREFIX.exec(line);
      json = line.slice(prefixMatch[0].length, -1);
    }
    if (json === null) json = record.enc === 1 ? envelopeFrameJson(record) : JSON.stringify(record.m);
    const entry = { k: "msg", seq: record.seq, json };
    if (record.enc === 1 && typeof record.h === "string") entry.h = record.h;
    return entry;
  },

  _cachePush(room, entry) {
    room.recent.push(entry);
    room.recentBytes += entry.json.length;
    let drop = 0;
    let bytes = room.recentBytes;
    // When persistence is off, trim by bytes only (keeping at least one item) so history has no count cliff.
    // When persistence is on, trim by both count and bytes; snapshots backfill older items from disk.
    while (
      room.recent.length - drop > 1 &&
      ((this.persist && room.recent.length - drop > this.cacheSize) || bytes > this.cacheMaxBytes)
    ) {
      bytes -= room.recent[drop].json.length;
      drop++;
    }
    if (drop) {
      room.recent.splice(0, drop);
      room.recentBytes = bytes;
    }
  },

  /**
   * Reverse scan: returns records with after < seq < before (newest -> oldest), bounded by limit and maxBytes.
   * hasMore = stopped due to limit; more = stopped due to maxBytes with earlier history remaining on disk.
   */
  _scanBack(file, before, limit, maxBytes = 8 * 1024 * 1024, after = 0) {
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      return { records: [], hasMore: false, more: false, scanned: 0 };
    }
    if (size === 0) return { records: [], hasMore: false, more: false, scanned: 0 };
    const out = [];
    let position = size;
    // Keep partial leading bytes as a Buffer so UTF-8 characters split across chunks decode cleanly.
    let carry = Buffer.alloc(0);
    let scanned = 0;
    let reachedAfter = false;
    let fd;
    try {
      fd = fs.openSync(file, "r");
      while (position > 0 && out.length <= limit && scanned < maxBytes && !reachedAfter) {
        const chunkBytes = Math.min(65536, position);
        position -= chunkBytes;
        scanned += chunkBytes;
        const buf = Buffer.alloc(chunkBytes);
        fs.readSync(fd, buf, 0, chunkBytes, position);
        const full = carry.length ? Buffer.concat([buf, carry]) : buf;
        let text;
        if (position > 0) {
          const firstNl = full.indexOf(10);
          if (firstNl >= 0) {
            text = full.slice(firstNl + 1).toString("utf8");
            carry = full.slice(0, firstNl);
          } else {
            carry = full;
            continue;
          }
        } else {
          text = full.toString("utf8");
        }
        const lines = text.split("\n");
        for (let lineIndex = lines.length - 1; lineIndex >= 0; lineIndex--) {
          const line = lines[lineIndex].trim();
          if (!line) continue;
          let record;
          try {
            record = JSON.parse(line);
          } catch {
            continue;
          }
          if (!record || (record.k !== "msg" && record.k !== "remote") || typeof record.seq !== "number") continue;
          if (record.seq >= before) continue;
          if (record.seq <= after) { reachedAfter = true; break; }
          record._line = line;
          out.push(record);
          if (out.length > limit) break;
        }
      }
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
    const more = !reachedAfter && position > 0 && scanned >= maxBytes && out.length <= limit;
    const hasMore = out.length > limit;
    if (hasMore) out.pop();
    return { records: out, hasMore, more, scanned };
  },

  /** Cross-segment reverse scan from active segment down to oldest sealed segment (globally newest -> oldest).
   *  Conservatively marks hasMore/more true when uncertain so snapshots report truncated. */
  _scanBackSegs(room, before, limit, maxBytes = 8 * 1024 * 1024, after = 0) {
    const ranges = this._segRanges(room);
    const out = [];
    let scanned = 0;
    let hasMore = false;
    let more = false;
    for (let rangeIndex = ranges.length - 1; rangeIndex >= 0; rangeIndex--) {
      const segment = ranges[rangeIndex];
      if (segment.bytes <= 0) continue;
      if (out.length >= limit) { hasMore = true; break; }
      if (scanned >= maxBytes) { more = true; break; }
      const scanResult = this._scanBack(segment.file, before, limit - out.length, maxBytes - scanned, after);
      scanned += scanResult.scanned || 0;
      for (const record of scanResult.records) out.push(record);
      if (scanResult.hasMore) { hasMore = true; break; }
      if (scanResult.more) { more = true; break; }
    }
    return { records: out, hasMore, more, scanned };
  },

  // ---------- Checkpoints ----------

  /** Hot-cache slice stored in a checkpoint: up to CKPT_RECENT_MAX entries, keeping at least 8 messages for tailHashes. */
  _packRecent(recent) {
    if (!recent.length) return [];
    let start = Math.max(0, recent.length - CKPT_RECENT_MAX);
    let messageCount = 0;
    for (let entryIndex = recent.length - 1; entryIndex >= start; entryIndex--) if (recent[entryIndex].k === "msg") messageCount++;
    while (start > 0 && messageCount < CKPT_RECENT_MIN_MSGS) {
      start--;
      if (recent[start].k === "msg") messageCount++;
    }
    const picked = recent.slice(start);
    let bytes = 0;
    for (const cacheEntry of picked) bytes += cacheEntry.json.length;
    while (bytes > CKPT_RECENT_MAX_BYTES && picked.length > CKPT_RECENT_MIN_MSGS) {
      bytes -= picked[0].json.length;
      picked.shift();
    }
    return picked.map((cacheEntry) => ({ k: cacheEntry.k, seq: cacheEntry.seq, j: cacheEntry.json }));
  },

  /** Skip serialization, writes, and logging while cooling down after an oversize checkpoint rejection. */
  _ckptCooling(room) {
    if (!room._ckptReject) return false;
    return this._now() - room._ckptReject.at < this.ckptRejectCooldownMs;
  },

  /** Write a checkpoint when file size >= minBytes and growth since the previous checkpoint >= ckptIntervalBytes. */
  _maybeCheckpoint(room, { minBytes = this.ckptMinBytes } = {}) {
    if (!this.persist || room._ckptWriting || room._indexFailed || room.fileCapped) return false;
    if (this._ckptCooling(room)) return false;
    if (!room.seq && !room.msgCount) return false;
    // Virtual size/interval across all segments.
    let size = room.sealedBytes || 0;
    try { size += fs.statSync(room.file).size; } catch { return false; }
    if (size <= 0 || size < minBytes) return false;
    if (room.ckpt && size - room.ckpt.end < this.ckptIntervalBytes) return false;
    return this._writeCheckpoint(room);
  },

  /** Append a {k:"ckpt",...} line and update <room>.ckpt.json atomically only after fsync succeeds. */
  _writeCheckpoint(room) {
    if (!this.persist || room._ckptWriting || room._indexFailed || room.fileCapped) return false;
    if (this._ckptCooling(room)) return false; // Enforce cooldown even on direct internal/test calls
    if (!room.rev || (!room.seq && !room.msgCount)) return false;
    room._ckptWriting = true;
    try {
      // Flush pending writes first so the checkpoint covers persisted records.
      this._flush(room, { sync: true, allowCheckpoint: false });
      if (room.buf.length) return false; // Flush failed; do not checkpoint incomplete state
      const payload = JSON.stringify(this._statePayload(room));
      const lineBuf = Buffer.from(payload + "\n", "utf8");
      if (lineBuf.length > this.ckptPayloadMaxBytes) {
        const now = this._now();
        room._ckptReject = { at: now, bytes: lineBuf.length };
        // Rate-limit oversize warnings as well.
        if (now - room._ckptRejectWarnAt >= this.ckptRejectCooldownMs) {
          room._ckptRejectWarnAt = now;
          console.warn(
            `[store] room ${room.id} checkpoint too large (${lineBuf.length} bytes > ${this.ckptPayloadMaxBytes}); ` +
              `skipping retries for ${Math.ceil(this.ckptRejectCooldownMs / 1000)}s`,
          );
        }
        return false;
      }
      const started = Date.now();
      // Append checkpoint line safely so partial writes are truncated cleanly.
      const appended = this._appendBatch(room, lineBuf, 1);
      if (!appended.ok) {
        if (appended.tooLarge) this._markFileCapped(room);
        console.warn("[store] failed to append checkpoint line (continuing with normal appends/full scan):", room.id, appended.error && appended.error.message);
        return false;
      }
      // Do not advance the pointer if fsync fails (keep the old durable pointer).
      if (!this._fsyncFile(room.file)) return false;
      this._noteAppended(room, [payload]);
      // Use appended.off in case tail repair trimmed bytes; store virtual offset across segments.
      const off = room.sealedBytes + appended.off;
      const sum = sha1(Buffer.from(payload, "utf8"));
      const pointer = { v: CKPT_VERSION, room: room.id, rev: room.rev, off, len: lineBuf.length, sum, at: Date.now() };
      if (!this._writeCheckpointPointer(room, pointer)) return false;
      room.ckpt = { off, len: lineBuf.length, end: off + lineBuf.length, sum };
      room._ckptReject = null;
      room._ckptRejectWarnAt = 0;
      const elapsedMs = Date.now() - started;
      if (elapsedMs > 200) console.warn(`[store] room ${room.id} checkpoint write slow: ${lineBuf.length} bytes in ${elapsedMs}ms`);
      return true;
    } catch (checkpointError) {
      console.warn("[store] failed to write checkpoint (continuing with normal appends/full scan):", room.id, checkpointError.message);
      return false;
    } finally {
      room._ckptWriting = false;
    }
  },

  /** Write pointer via temp file + fsync + rename so partial JSON never replaces a valid pointer. */
  _writeCheckpointPointer(room, pointer) {
    const file = this._ckptFile(room.id);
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

  /** Prewarm only large rooms whose valid checkpoint/manifest leaves >= prewarmMinBytes unscanned. */
  _prewarmAll() {
    const jobs = [];
    for (const { id: roomId, layout } of this._enumerateLayouts()) {
      if (!layout.exists || layout.total < this.prewarmMinBytes) continue;
      const base = this._probeBase(roomId, layout, { quiet: true });
      if (layout.total - base.end < this.prewarmMinBytes) continue;
      jobs.push({ id: roomId, layout, base, size: layout.total, mtimeMs: layout.active.mtimeMs || 0 });
    }
    if (!jobs.length) {
      this._notifyPrewarm();
      return;
    }
    // Keep at most prewarmMaxRooms indexes, prioritized by most recent mtime.
    jobs.sort((left, right) => right.mtimeMs - left.mtimeMs || left.id.localeCompare(right.id));
    if (jobs.length > this.prewarmMaxRooms) {
      console.warn(
        `[store] ${jobs.length} rooms qualify for prewarm (cap ${this.prewarmMaxRooms}); prewarming the ${this.prewarmMaxRooms} most recent`,
      );
    }
    this._prewarmPending += 1;
    (async () => {
      try {
        for (const spec of jobs) {
          if (this._prewarmed.size >= this.prewarmMaxRooms) break;
          if (this.rooms.has(spec.id) || this._prewarmed.has(spec.id)) continue;
          // Reuse the shared async index engine sequentially to avoid I/O contention.
          const flying = this._indexJobs.get(spec.id);
          if (flying) { await flying.promise; continue; }
          try {
            await this._startIndexJob(spec.id, spec.layout, spec.base).promise;
          } catch (prewarmError) {
            console.warn("[store] room prewarm error (will reindex on first open):", spec.id, prewarmError.message);
          }
        }
      } finally {
        this._prewarmPending -= 1;
        this._notifyPrewarm();
      }
    })();
  },
};

module.exports = indexingMethods;
