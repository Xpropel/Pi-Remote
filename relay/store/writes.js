"use strict";
const { entryJson, fileStamp, sameVersion, recoverable, isUnsupportedDirSyncError } = require("./pressure");
/**
 * relay/store/writes.js — Live event recording, tool-end metadata, remote
 * echo supersede/failure, write batching & fsync durability, segment sealing,
 * cap enforcement, reset/reseed/migration, lifecycle cleanup, and snapshot reads.
 *
 * Methods exported here are installed onto `RoomStore.prototype` by `relay/store.js`.
 */
const { rememberBytes, prepareAppend, openForAppend, stageFirstBatch, scheduleRetry, replacementTarget, verifyTarget } = require("./active-file");
const removal = require("./removal");
const { sourceProblem } = require("./migration");
const { visitReverse, snapshotReadLimit } = require("./reverse");
const { canSaveState, noteHash } = require("./recovery");
const fs = require("node:fs");
const { defineMethods } = require("./methods");
const path = require("node:path");
const {
  FLUSH_BUF_MAX_BYTES,
  FLUSH_BUF_MAX_COUNT,
  FLUSH_BATCH,
  INDEX_REMOTE_WINDOW,
  HMAC_HEX_RE,
  TOOLMETA_FIELDS,
  DIR_FSYNC_RETRY_MIN_MS,
  DIR_FSYNC_RETRY_MAX_MS,
  ROOM_FILE_WARN_RATIO,
  SUPERSEDED_TRIM_SLACK,
  TRUNC_FALLBACK_MIN_OVERLAP,
  cleanCid,
  cleanToolMeta,
  toolMetaSame,
  safeRoomId,
  escapeRegExp,
  contentText,
  hashOf,
  hashPinsTimestamp,
  isEnvelope,
  cleanEchoH,
  envelopeFrameJson,
  remoteEnvelopeJson,
  remoteEnvelopeOf,
  cleanEncMeta,
  sameEncMeta,
  encMetaOf,
  anchorOf,
  newRev,
  entryBytes,
  remoteJson,
  remoteEchoMatches,
} = require("./codec");

// Do not wait for 200 records when a batch contains large messages.
const FLUSH_BATCH_BYTES = 8 * 1024 * 1024;

// Checkpoints retain the wire JSON, but not the live entry's optional h.
// Recover the same anchor for a saved envelope as for a live one.
function cachedAnchors(room, limit) {
  const newest = [];
  for (let i = room.recent.length - 1; i >= 0 && newest.length < limit; i--) {
    const entry = room.recent[i];
    if (entry.k !== "msg") continue;
    newest.push(entry.h ?? anchorOf(JSON.parse(entryJson(entry))));
  }
  return newest;
}

// Older files can contain system rows. As in _ingestLine, their seq
// still counts toward coverage but they never participate in a transcript.
function systemMessage(record) {
  return (record.enc === 1 ? record.role : record.m?.role) === "system";
}

// Only the sending computer knows which copy entered Pi. A terminal
// user message may be local or expanded from a template. New events
// without a cid can only settle an old, unidentified echo. Earlier disk
// records lacked an explicit decision, so recover their original FIFO
// behavior when rebuilding the index.
function echoIndex(room, message, cid, historic = false) {
  if (!room.pendingRemotes.length || message.role !== "user") return -1;
  const pending = room.pendingRemotes;
  if (cid !== undefined) {
    const id = cleanCid(cid);
    return id ? pending.findIndex(row => row.cid === id) : -1;
  }
  const eligible = row => (historic || !row.cid) && !room.superseded.has(row.seq);
  if (message.enc === 1) {
    const h = cleanEchoH(message.echoH) || cleanEchoH(message.h);
    return h ? pending.findIndex(row => eligible(row) && row.enc === 1 && row.h === h) : -1;
  }
  const body = contentText(message);
  return pending.findIndex(row => eligible(row) && typeof row.text === "string" && remoteEchoMatches(row.text, body));
}

// A private sequence reference survives a lost trailing drop record.
// Zero is an explicit non-match. Keep it separate from the Pi message,
// encrypted payload, snapshot projection and history anchors.
function echoField(room, message, index) {
  if (message.role !== "user" || !room.pendingRemotes.length) return "";
  return `"echoRef":${index < 0 ? 0 : room.pendingRemotes[index].seq},`;
}

/**
 * @typedef {{
 *   id: string, _writeFailures: number, _writeConflict?: boolean, _retryCharge: number,
 *   _syncPending: boolean, timer: NodeJS.Timeout | null, buf: string[], bufBytes: number
 * }} RetryRoom
 */
const writeMethods = defineMethods({
  // ---------- Tool-end metadata ----------

  /** Merge one ended-tool metadata entry: keep one record per toolCallId.
   *  - Only new fields overwrite old values (duplicate frames missing fields do not erase exit codes);
   *  - endedAt never moves backward (out-of-order end frames cannot wind back completion time);
   *  - Only new ids grow the map; entries beyond toolMetaMax are evicted oldest-first (Map head).
   *  Returns {changed, meta}: changed=false means duplicate frame; caller skips writing/broadcasting. */
  _applyToolMeta(room, toolMetadata) {
    const previous = room.toolMetas.get(toolMetadata.toolCallId);
    let merged;
    if (!previous) {
      merged = { ...toolMetadata };
    } else {
      merged = { ...previous };
      for (const field of TOOLMETA_FIELDS) {
        if (toolMetadata[field] === undefined) continue;
        if (field === "endedAt" && previous.endedAt != null && toolMetadata.endedAt < previous.endedAt) continue;
        merged[field] = toolMetadata[field];
      }
    }
    const changed = !previous || !toolMetaSame(previous, merged);
    if (changed) {
      room.toolMetas.set(toolMetadata.toolCallId, merged);
      this._trimToolMetas(room);
    }
    return { changed, meta: merged };
  },

  /** Per-room cap: drop oldest entries. Map head deletion is O(1) (normally 0-1 evictions on the hot path). */
  _trimToolMetas(room) {
    while (room.toolMetas.size > this.toolMetaMax) {
      const oldest = room.toolMetas.keys().next().value;
      if (oldest === undefined) break;
      room.toolMetas.delete(oldest);
    }
  },

  /** Record tool_execution_end metadata and persist it (consumes no seq).
   *  Uses receive time when endedAt is omitted; duplicate ends preserve the original timestamp for idempotency.
   *  Returns {changed, meta}, or {changed:false, meta:null} when toolCallId is invalid. */
  recordToolEnd(roomId, event) {
    const toolMetadata = cleanToolMeta(event);
    if (!toolMetadata) return { changed: false, meta: null };
    const room = this._room(roomId, { create: true });
    if (!room) return { changed: false, meta: null };
    // Indexing in flight: queue for ordered replay once landed (report unchanged so callers do not broadcast live meta).
    if (this._journalIfIndexing(room, { op: "toolEnd", event })) return { changed: false, meta: null };
    const previous = room.toolMetas.get(toolMetadata.toolCallId);
    if (toolMetadata.endedAt === undefined) {
      toolMetadata.endedAt = previous && previous.endedAt != null ? previous.endedAt : Date.now();
    }
    const applied = this._applyToolMeta(room, toolMetadata);
    if (applied.changed) {
      const line = { k: "toolmeta", seq: 0 };
      for (const field of ["toolCallId", ...TOOLMETA_FIELDS]) {
        if (applied.meta[field] !== undefined) line[field] = applied.meta[field];
      }
      // toolmeta is rare and excluded from message history; checkpoints lag behind, so flush immediately with fsync
      // (piggybacking any buffered messages) so power loss does not lose the last ended-tool metadata.
      this._writeLine(room, JSON.stringify(line), { flush: true });
    }
    return applied;
  },

  /** Read-only copy of one ended-tool metadata entry; returns null if room or entry is absent. */
  toolEnd(roomId, toolCallId) {
    const room = this.rooms.get(roomId);
    if (!room || !room.toolMetas) return null;
    const toolMetadata = room.toolMetas.get(toolCallId);
    return toolMetadata ? { ...toolMetadata } : null;
  },

  /** All ended-tool metadata entries (oldest -> newest, trimmed to room cap) for viewer catch-up. */
  toolEnds(roomId) {
    const room = this._room(roomId);
    if (!room || !room.toolMetas) return [];
    return [...room.toolMetas.values()].map((toolMetadata) => ({ ...toolMetadata }));
  },

  // ---------- Remote supersede and set trimming ----------

  /** Keep superseded bounded so it does not grow linearly: trim oldest seqs past cap+slack, keeping more than 2x
   *  the default snapshot window (maxSnapshotRecords=10000). Slack avoids sorting on every drop during full indexing. */
  _trimSuperseded(room, force = false) {
    const max = this.supersededMax;
    const slack = Math.min(SUPERSEDED_TRIM_SLACK, Math.max(1, max >> 2));
    if (!force && room.superseded.size <= max + slack) return;
    if (room.superseded.size <= max) return;
    const sequenceNumbers = [...room.superseded].sort((left, right) => left - right);
    room.superseded = new Set(sequenceNumbers.slice(sequenceNumbers.length - max));
  },

  _indexEcho(room, record, message) {
    if (message.role !== "user" || !room.pendingRemotes.length) return;
    const index = Object.hasOwn(record, "echoRef")
      ? (record.echoRef > 0 ? room.pendingRemotes.findIndex(row => row.seq === record.echoRef) : -1)
      : echoIndex(room, message, undefined, true);
    if (index >= 0) this._dropRemote(room, index, false);
  },

  // ---------- Buffering, flush, fsync, sealing, and cap enforcement ----------

  /** Append one line to the room buffer. flush=true flushes immediately with fsync (for low-frequency durable records
   *  such as toolmeta) instead of waiting for the 200ms timer. Once fileCapped is latched, drop new records instead
   *  of buffering writes that can never succeed. */
  _writeLine(room, line, { flush = false } = {}) {
    if (!this.persist || room._indexFailed) return;
    if (room.fileCapped) {
      room.dropped = (room.dropped || 0) + 1;
      return;
    }
    if (!room.metaWritten) {
      room.metaWritten = true;
      // Preserve the original metadata layout across generations.
      const metadataRecord = { k: "meta", seq: 0, rev: room.rev, headTruncated: room.headTruncated || undefined };
      if (room.metaExtra) Object.assign(metadataRecord, room.metaExtra);
      const metaLine = JSON.stringify(metadataRecord);
      room.metaLine = metaLine;
      room.buf.push(metaLine);
      room.bufBytes += Buffer.byteLength(metaLine) + 1;
    }
    room.buf.push(line);
    room.bufBytes += Buffer.byteLength(line) + 1;
    // A migration writes one complete generation to a private file. Never
    // let a timer or the normal 200-line flush touch the current generation.
    if (room._staging) return;
    if (room._writeFailures) return this._budgetRetry(room);
    if (flush) this._flush(room, { sync: true });
    else this._scheduleFlush(room);
  },

  /** Store one encrypted message record (design section 4.1): the envelope is
   *  written verbatim — nonce/ct are never re-generated relay-side — the room
   *  anchors track its keyed h. The delivery tag belongs only to the live event. */
  _pushEnvelope(room, envelope, cid) {
    const match = echoIndex(room, envelope, cid);
    room.seq += 1;
    const json = envelopeFrameJson(envelope);
    const entry = { k: "msg", seq: room.seq, h: envelope.h, json };
    this._cachePush(room, entry);
    noteHash(room, envelope.h);
    room.msgCount += 1;
    const echoH = cleanEchoH(envelope.echoH);
    // The public cached JSON already contains the correctly escaped wire
    // fields in disk order. Serialize the ciphertext only once. echoH is
    // private supersession metadata and must never enter the viewer copy.
    if (this.persist) {
      const fields = echoH ? json.slice(1, -1) + ',"echoH":' + JSON.stringify(echoH) + "}" : json.slice(1);
      this._writeLine(room, `{"k":"msg","seq":${room.seq},` + echoField(room, envelope, match) + fields);
    }
    if (match >= 0) this._dropRemote(room, match);
    return entry;
  },

  /** Seed/append dispatch: snapshot items are envelopes for enc rooms and
   *  plaintext messages otherwise; each keeps its own storage form. */
  _pushItem(room, item) {
    return isEnvelope(item) ? this._pushEnvelope(room, item) : this._pushMsg(room, item);
  },

  _pushMsg(room, message, cid) {
    const match = echoIndex(room, message, cid);
    room.seq += 1;
    const serializedJson = JSON.stringify(message);
    const entry = { k: "msg", seq: room.seq, json: serializedJson };
    this._cachePush(room, entry);
    noteHash(room, hashOf(message));
    room.msgCount += 1;
    this._writeLine(room, `{"k":"msg","seq":${room.seq},${echoField(room, message, match)}"m":${serializedJson}}`);
    if (match >= 0) this._dropRemote(room, match);
    return entry;
  },

  _scheduleFlush(room) {
    if (this._closing) return;
    // Flush immediately with fsync at 200 buffered lines, otherwise schedule a 200ms batch flush (never per delta).
    if (room.buf.length >= FLUSH_BATCH || room.bufBytes >= FLUSH_BATCH_BYTES) this._flush(room, { sync: true });
    else if (!room.timer) {
      room.timer = setTimeout(() => {
        room.timer = null;
        this._flush(room, { sync: true });
      }, this.flushIntervalMs);
      if (room.timer.unref) room.timer.unref();
    }
  },

  /** fsync a written room file. Warn only on failure: data is already in the page cache (survives process crash);
   *  never treat an fsync error as unwritten and rewrite the batch, or records would duplicate. */
  _fsyncFile(file, expected) {
    let fd;
    try {
      fd = fs.openSync(file, "r+");
      if (expected && !sameVersion(expected, fileStamp(fd))) return false;
      fs.fsyncSync(fd);
      return !expected || sameVersion(expected, fileStamp(file));
    } catch (fsyncError) {
      console.warn("[store] fsync failed (written to page cache; survives crash, may be lost on power loss):", file, fsyncError.message);
      return false;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** fsync the data directory for entry durability: file fsync covers data blocks only, not new/renamed/deleted entries.
   *  Best effort: Windows and some filesystems disallow directory fsync, so warn once and degrade without blocking writes
   *  (checkpoint pointers have sha1/rev checks and fall back to full scan if lost).
   *  @param {string} [dir]
   *  @param {{strict?: boolean, room?: {_dirSyncUnsupported?: boolean} | null}} [options]
   */
  _fsyncDir(dir, { strict = false, room = null } = {}) {
    if (dir === undefined) dir = this.dir;
    let fd;
    try {
      fd = fs.openSync(dir, "r");
      fs.fsyncSync(fd);
      if (room) room._dirSyncUnsupported = false;
      return true;
    } catch (dirFsyncError) {
      // Until a migration commits, a real directory I/O failure must abort
      // publication. Preserve the usual fallback on unsupported filesystems.
      const unsupported = isUnsupportedDirSyncError(dirFsyncError);
      if (strict && !unsupported) throw dirFsyncError;
      if (room && unsupported) room._dirSyncUnsupported = true;
      this._warnDirSync(dir, dirFsyncError);
      return false;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  _warnDirSync(dir, error) {
    if (this._dirFsyncWarned) return;
    this._dirFsyncWarned = true;
    console.warn("[store] directory fsync failed (degrading directory durability to best-effort):", dir, error.message);
  },

  /** Retry entry for directory entry durability: marks dirSynced on success and backs off on failure (never gives up permanently).
   *  force=true is used after pointer renames so the new directory entry is synced even if synced previously. */
  _syncRoomDir(room, { force = false } = {}) {
    const now = this._now();
    if (!force && (room.dirSynced || room._dirSyncUnsupported)) return room.dirSynced;
    if (!force && room._dirSyncRetryAt && now < room._dirSyncRetryAt) return false;
    return this._noteDirSync(room, this._fsyncDir(room.dir || path.dirname(room.file), { room }));
  },

  _noteDirSync(room, success) {
    if (success) {
      room.dirSynced = true;
      room._dirSyncUnsupported = false;
      room._dirSyncRetryAt = 0;
      room._dirSyncTries = 0;
      return true;
    }
    room.dirSynced = false;
    if (room._dirSyncUnsupported) {
      room._dirSyncRetryAt = 0;
      room._dirSyncTries = 0;
      return false;
    }
    room._dirSyncTries = (room._dirSyncTries || 0) + 1;
    const delay = Math.min(
      DIR_FSYNC_RETRY_MAX_MS,
      DIR_FSYNC_RETRY_MIN_MS * 2 ** Math.min(room._dirSyncTries - 1, 6),
    );
    room._dirSyncRetryAt = this._now() + delay;
    return false;
  },

  /** Record lines confirmed written to disk (manifest counts + first/last seq for msg/remote).
   *  Call only after _appendBatch confirms complete lines (slice by writtenLines on partial write). */
  _noteAppended(room, batchLines) {
    if (!batchLines || !batchLines.length) return;
    if (room._segLines >= 0) room._segLines += batchLines.length;
    for (const line of batchLines) {
      const seqMatch = /^\{"k":"(?:msg|remote)","seq":(\d+)/.exec(line);
      if (!seqMatch) continue;
      const sequenceNumber = Number(seqMatch[1]);
      if (!room._segFirstSeq) room._segFirstSeq = sequenceNumber;
      if (sequenceNumber > room._segLastSeq) room._segLastSeq = sequenceNumber;
    }
  },

  /** Snapshot in-memory state after a clean flush so it matches disk exactly when sealing the segment
   *  (letting cold opens skip sealed segments). After partial writes, _diskStateStale triggers _rebuildSegState. */
  _captureDiskState(room) {
    if (!this.persist || !canSaveState(room)) return;
    // A successful retry also clears the eviction barrier for single-file
    // rooms, which have no need for a segment snapshot.
    room._diskState = this.segmentMaxBytes > 0 ? this._statePayload(room, true) : null;
    room._diskStateStale = false;
  },

  /** Seal fallback: when _diskState is absent or stale (first seal after restart or partial write),
   *  rescan all sealed segments plus the active segment into a scratch room. Slow but rare and bounded. */
  _rebuildSegState(room) {
    const scratch = this._newRoom(room.id, room.file);
    scratch.dir = room.dir;
    scratch.segs = room.segs.map((sealedSegment) => ({ ...sealedSegment }));
    scratch.sealedBytes = room.sealedBytes;
    let indexContext = this._newIndexCtx();
    indexContext = this._scanVirtual(scratch, 0, indexContext);
    this._finishIndex(scratch, indexContext);
    if (!canSaveState(scratch)) return null;
    if (!scratch.rev) scratch.rev = room.rev;
    return this._statePayload(scratch);
  },

  /** Count newlines (complete lines) in a file without parsing JSON (fills manifest events count on seal). */
  _countLines(file) {
    let fd;
    let newlineCount = 0;
    try {
      fd = fs.openSync(file, "r");
      const buf = Buffer.alloc(1024 * 1024);
      let bytesRead;
      while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        for (let byteIndex = 0; byteIndex < bytesRead; byteIndex++) if (buf[byteIndex] === 0x0a) newlineCount++;
      }
    } catch {}
    finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
    return newlineCount;
  },

  // The first rotation can leave a single numbered file after a crash.
  // Publish its index before the rename. An early index with no matching
  // segment is harmless. A failed index write leaves the active log usable.
  _sealSegment(room) {
    let size = 0;
    try { size = fs.statSync(room.file).size; } catch { return false; }
    if (size <= 0 || !this._fsyncFile(room.file, room._fileStamp)) return false;
    const plan = this._planSegment(room, size);
    if (!plan || (plan.first && !this._writeManifest(plan.first, { strict: true }))) return false;
    if (!this._moveSegment(room, plan)) return false;
    this._fsyncDir(room.dir, { room });
    if (!plan.first) this._writeManifest(room);
    return true;
  },

  _planSegment(room, size) {
    const prevSeg = room.segs[room.segs.length - 1];
    const prevNum = prevSeg ? (typeof prevSeg.segmentNumber === "number" ? prevSeg.segmentNumber : prevSeg.n) : 0;
    const nextSegmentNumber = (Number.isInteger(prevNum) && prevNum >= 0 ? prevNum : room.segs.length) + 1;
    const name = `${room.id}.${String(nextSegmentNumber).padStart(4, "0")}.jsonl`;
    const dest = path.join(room.dir, name);
    // A known gap cannot be fixed by rescanning every earlier segment.
    // The manifest can preserve the segment's location without a state.
    let state = null;
    if (canSaveState(room)) state = !room._diskStateStale && room._diskState ? room._diskState : this._rebuildSegState(room);
    const entry = {
      file: name,
      bytes: size,
      events: room._segLines >= 0 ? room._segLines : this._countLines(room.file),
      firstSeq: room._segFirstSeq || 0,
      lastSeq: room._segLastSeq || state?.maxSeq || 0,
      state,
    };
    if (fs.existsSync(dest) || !sameVersion(room._fileStamp, fileStamp(room.file))) return null;
    const first = room.segs.length ? null : {
      id: room.id, dir: room.dir, rev: room.rev, metaExtra: room.metaExtra,
      segs: [{ name, bytes: size }], _manifestEntries: [entry],
    };
    return { entry, dest, first, nextSegmentNumber };
  },

  // Both paths sync the original before renaming and the directory
  // afterwards. Keep the rename and all in-memory changes in one turn.
  _moveSegment(room, { entry, dest, first, nextSegmentNumber }) {
    const { file: name, bytes: size } = entry;
    if (first && (fs.existsSync(dest) || !sameVersion(room._fileStamp, fileStamp(room.file)))) return false;
    fs.renameSync(room.file, dest);
    room.segs.push({ segmentNumber: nextSegmentNumber, n: nextSegmentNumber, name, file: dest, bytes: size, stamp: fileStamp(dest) });
    room._observed = null;
    room._fileStamp = null;
    room.dirSynced = false;
    room._dirSyncUnsupported = false;
    room.sealedBytes += size;
    room._manifestEntries[room.segs.length - 1] = entry;
    room._segLines = 0;
    room._segFirstSeq = 0;
    room._segLastSeq = 0;
    return true;
  },

  /**
   * Append a serialized batch; returns {ok, off, size, error, writtenLines, partial, tooLarge}.
   *  - Ensures trailing newline before appending (truncates any partial tail to avoid gluing lines);
   *  - Tracks bytes written via writeSync: on failure, complete lines count as persisted (writtenLines)
   *    and partial trailing bytes are truncated so retries never duplicate records;
   *  - Rejects batches that would exceed maxRoomFileBytes (tooLarge) across all segments without writing half records;
   *  - Seals the active segment when reaching segmentMaxBytes so no record spans two segments;
   *    returned off/size are local to the active segment (callers add room.sealedBytes for virtual offset).
   */
  _appendBatch(room, data, lineCount) {
    if (room._rollbackPending) {
      try { this._restoreMigration(room); } catch (error) {
        return { ok: false, off: 0, error, writtenLines: 0, partial: false };
      }
    }
    let fd;
    let off = 0;
    let haveOff = false;
    let staged;
    let written = 0;
    try {
      prepareAppend(room);
      ({ fd, off } = openForAppend(room));
      haveOff = true;
      if (this.maxRoomFileBytes > 0 && room.sealedBytes + off + data.length > this.maxRoomFileBytes) {
        return {
          ok: false,
          off,
          tooLarge: true,
          error: new Error(`Room file would exceed cap ${this.maxRoomFileBytes} bytes (current ${room.sealedBytes + off} + ${data.length})`),
          writtenLines: 0,
          partial: false,
        };
      }
      // Segment sealing: if active segment is non-empty and this batch crosses segmentMaxBytes, seal first.
      // Never seal an empty segment (a single oversized batch lands in one segment and seals on the next batch).
      if (this.segmentMaxBytes > 0 && off > 0 && off + data.length > this.segmentMaxBytes) {
        try { fs.closeSync(fd); } catch {}
        fd = undefined;
        haveOff = false;
        try { this._sealSegment(room); } catch {}
        // If renaming failed, the same original is still eligible for appends.
        ({ fd, off } = openForAppend(room));
        haveOff = true;
      }
      // Full replacements already target their own private staging file.
      if (!off && room.file.endsWith(".jsonl")) {
        haveOff = false;
        const empty = fd;
        fd = undefined;
        const expected = fileStamp(empty);
        fs.closeSync(empty);
        staged = stageFirstBatch(room, expected);
        fd = staged.fd;
      }
      while (written < data.length) {
        const bytesWritten = fs.writeSync(fd, data, written, data.length - written);
        if (!(bytesWritten > 0)) throw new Error("writeSync wrote 0 bytes");
        written += bytesWritten;
      }
      if (staged) {
        fd = undefined;
        staged.publish(data.length);
      }
      rememberBytes(room, off, data);
      room._fileStamp = fileStamp(staged ? room.file : fd);
      if (room._fileStamp?.size !== off + data.length) room._backingChanged = true;
      return { ok: true, off, size: off + data.length, writtenLines: lineCount, partial: false };
    } catch (writeError) {
      // A rejected replacement wrote only to its private file. Retry the
      // whole batch, even if every staged line reached the page cache.
      if (staged) return { ok: false, off, error: writeError, writtenLines: 0, partial: false };
      // Keep complete lines written (caller drops them from buffer to prevent duplicates); truncate partial tail.
      let complete = 0;
      for (let byteIndex = 0; byteIndex < written; byteIndex++) if (data[byteIndex] === 0x0a) complete++;
      let partial = false;
      // Truncate only when initial offset was captured safely (fstat failure must never truncate to 0).
      if (fd !== undefined && haveOff) {
        let cut = off;
        for (let byteIndex = written - 1; byteIndex >= 0; byteIndex--) {
          if (data[byteIndex] === 0x0a) { cut = off + byteIndex + 1; break; }
        }
        try {
          // A failing syscall may still have written unaccounted bytes; always cut back to the last full line.
          if (fs.fstatSync(fd).size > cut) {
            try {
              fs.ftruncateSync(fd, cut);
            } catch {
              // On Windows, libuv may reject ftruncate on an O_APPEND ("a+") handle; retry via a writable "r+" handle.
              const curFd = fd;
              const before = fileStamp(fd);
              fd = undefined;
              try { fs.closeSync(curFd); } catch {}
              const rfd = fs.openSync(room.file, "r+");
              try {
                if (!sameVersion(before, fileStamp(rfd))) throw new Error("Transcript replaced before rollback");
                fs.ftruncateSync(rfd, cut);
                room._fileStamp = fileStamp(rfd);
              } finally {
                fs.closeSync(rfd);
              }
            }
          }
        } catch {
          partial = true;
        }
        if (fd !== undefined) {
          if (cut > off) rememberBytes(room, off, data.subarray(0, cut - off));
          const saved = fileStamp(fd);
          if (saved?.size === cut) room._fileStamp = saved;
          else if (saved && partial && saved.size > cut) room._fileStamp = { ...saved, size: cut };
        }
      }
      return { ok: false, off, error: writeError, writtenLines: complete, partial };
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      staged?.discard();
    }
  },

  /** Enforce buffer hard cap after write failures: drop oldest entries while never dropping the pinned meta line
   *  (losing meta leaves metaWritten=true and mismatches rev on restart). */
  _trimBuffer(room, maxBytes = FLUSH_BUF_MAX_BYTES) {
    const pinned = room.metaLine && room.buf[0] === room.metaLine ? 1 : 0;
    let bytes = room.bufBytes ?? room.buf.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    let skip = pinned;
    while (skip < room.buf.length && (bytes > maxBytes || room.buf.length - skip + pinned > FLUSH_BUF_MAX_COUNT)) {
      bytes -= Buffer.byteLength(room.buf[skip++]) + 1;
    }
    room.bufBytes = bytes;
    const removed = skip - pinned;
    if (!removed) return;
    room.buf.splice(pinned, removed);
    const previous = room.dropped || 0;
    room.dropped = previous + removed;
    if (!previous) {
      room._diskState = null;
      console.error("[store] retry buffer full, oldest records no longer persisted:", room.id);
      this._notifyCapState(room);
    }
  },

  _budgetRetry(room) {
    this._retryBytes -= room._retryCharge;
    const available = Math.min(FLUSH_BUF_MAX_BYTES, this._retryMaxBytes - this._retryBytes);
    if (room._pendingPublish && (room.bufBytes > available || room.buf.length > FLUSH_BUF_MAX_COUNT ||
        (this.maxRoomFileBytes > 0 && room.bufBytes > this.maxRoomFileBytes))) {
      // Never publish a truncated replacement over a complete older copy.
      room._retryCharge = 0;
      room._pendingPublish = false;
      this._markFileCapped(room);
      return false;
    }
    if (room.bufBytes > available || room.buf.length > FLUSH_BUF_MAX_COUNT) this._trimBuffer(room, available);
    room._retryCharge = room.bufBytes;
    this._retryBytes += room._retryCharge;
  },

  /**
   * One timer per room. Neither a tool completion nor a snapshot read
   * may restart the full write loop while a failed batch is waiting.
   * @param {RetryRoom} room
   * @returns {void}
   */
  _retryLater(room, conflict = false) {
    if (this._budgetRetry(room) === false) return;
    const changed = !!room._writeConflict !== conflict;
    room._writeConflict = conflict;
    this._retrying.add(room.id);
    room._writeFailures++;
    if (room._writeFailures === 1 || changed) this._notifyCapState(room);
    if (this._closing) return;
    const delay = Math.min(30000, 1000 * (2 ** Math.min(5, room._writeFailures - 1)));
    scheduleRetry(this, room, delay);
  },

  /** @param {RetryRoom} room */
  _clearRetry(room) {
    this._retryBytes -= room._retryCharge;
    room._retryCharge = 0;
    room._syncPending = false;
    if (room.timer) clearTimeout(room.timer);
    room.timer = null;
    if (room._writeFailures) {
      this._retrying.delete(room.id);
      room._writeFailures = 0;
      room._writeConflict = false;
      this._notifyCapState(room);
    }
  },

  /** Tell the optional cap-state observer that a room crossed a cap
   *  threshold (soft warning or hard cap). Observer errors never break the
   *  write path: this is a presentation hook, not part of persistence. */
  _notifyCapState(room) {
    if (typeof this.onCapState !== "function") return;
    try { this.onCapState(room.id); } catch {}
  },

  /** Soft warning at ROOM_FILE_WARN_RATIO of the cap: after a successful
   *  append, the first time a room's persisted bytes (all segments) reach
   *  the warning point, latch capWarned, log once, and notify the observer.
   *  Writing continues; only the hard cap stops persistence. A room loaded
   *  from disk already past the warning point warns on its next append --
   *  the latch is per generation, same discipline as _capWarned. */
  _noteCapWarn(room) {
    if (!this.persist || this.maxRoomFileBytes <= 0 || room.fileCapped || room.capWarned) return;
    let total = room.sealedBytes || 0;
    try { total += fs.statSync(room.file).size; } catch { return; }
    if (total < Math.floor(this.maxRoomFileBytes * ROOM_FILE_WARN_RATIO)) return;
    room.capWarned = true;
    console.error(
      `[store] room ${room.id} reached ${Math.round(ROOM_FILE_WARN_RATIO * 100)}% of file cap` +
        ` (${total} / ${this.maxRoomFileBytes} bytes): continuing writes until cap stops new records`,
    );
    this._notifyCapState(room);
  },

  /** Room file reached its hard cap: stop persisting. Drop the pending batch (already in hot cache) and warn once.
   *  Subsequent _writeLine calls drop new records (seq keeps advancing); snapshots mark truncated on gaps. */
  _markFileCapped(room) {
    const dropped = room.buf.length;
    room.buf = [];
    room.bufBytes = 0;
    room.metaLine = null;
    room.fileCapped = true;
    this._clearRetry(room);
    if (dropped) room.dropped = (room.dropped || 0) + dropped;
    if (!room._capWarned) {
      room._capWarned = true;
      console.error(
        `[store] room ${room.id} reached file cap of ${this.maxRoomFileBytes} bytes; stopping disk persistence` +
          ` (hot cache keeps serving live traffic; snapshots mark truncated on gaps, older history remains readable)`,
      );
    }
    this._notifyCapState(room);
  },

  /**
   * Batch append and flush. sync defaults to true: every flush (200ms timer, 200-line batch, seed/tail catch-up,
   * eviction, snapshot, flushAll) fsyncs after append. Stores only record non-streaming events (message_end,
   * remote_message), never deltas. Hard power loss can lose at most one un-flushed tail (<=200ms / <=200 lines);
   * process crashes do not lose flushed batches (already in kernel page cache). sync=false leaves durability to the caller.
   */
  _flush(room, { sync = true, allowCheckpoint = true, force = false } = {}) {
    if (this._closed || (room._writeFailures && !force)) return;
    clearTimeout(room.timer);
    room.timer = null;
    if (room._pendingPublish) {
      try { this._commitBranch(room); }
      catch (error) { return this._retryLater(room, error.code === "TRANSCRIPT_CHANGED"); }
      this._clearRetry(room);
      this._noteCapWarn(room);
      this._budget.update(room);
      return;
    }
    // Retrying fsync must never append a second copy of page-cached data.
    if (room._syncPending || (sync && room._unsynced)) {
      // A replay can leave an empty buffer awaiting its first fsync.
      // Keep that obligation visible if a file check or fsync fails.
      room._syncPending = true;
      try { prepareAppend(room, false); }
      catch (error) { return this._retryLater(room, error.code === "TRANSCRIPT_CHANGED"); }
      if (!this._fsyncFile(room.file, room._fileStamp)) return this._retryLater(room);
      room._syncPending = false;
      room._unsynced = false;
      this._budget.update(room);
      if (!room.dirSynced && !room._dirSyncUnsupported) this._syncRoomDir(room);
    }
    if (!room.buf.length) return this._clearRetry(room);
    const batchLines = room.buf;
    const data = Buffer.from(batchLines.join("\n") + "\n", "utf8");
    const appendResult = this._appendBatch(room, data, batchLines.length);
    if (appendResult.ok) {
      room.buf = [];
      room.bufBytes = 0;
      room.metaLine = null;
      // Record manifest counts and capture disk state (memory now matches disk verbatim).
      this._noteAppended(room, batchLines);
      this._captureDiskState(room);
      // 80% soft warning: check the new on-disk total against the cap.
      this._noteCapWarn(room);
      room._unsynced = !sync;
      if (sync && !this._fsyncFile(room.file, room._fileStamp)) {
        room._syncPending = true;
        return this._retryLater(room);
      }
      this._clearRetry(room);
      // Sync directory entry after first successful write to a new file so filename survives power loss.
      // _syncRoomDir keeps dirSynced=false on failure and retries with backoff on later flushes.
      if (sync && !room.dirSynced && !room._dirSyncUnsupported) this._syncRoomDir(room);
      if (allowCheckpoint) this._maybeCheckpoint(room);
      if (sync) this._budget.update(room);
      return;
    }
    if (appendResult.tooLarge) {
      // Hitting the hard cap is permanent, not transient; retrying would just inflate the buffer until dropped.
      this._markFileCapped(room);
      return;
    }
    // Write failures must not break live streaming; keep unwritten lines for retry after trimming completed ones.
    console.warn("[store] flush failed (will retry):", room.id, appendResult.error && appendResult.error.message);
    // Partial write or leftover buffer: memory no longer matches disk, so disallow _diskState reuse on seal.
    room._diskStateStale = true;
    if (appendResult.writtenLines) {
      room._syncPending = sync;
      const done = room.buf.splice(0, appendResult.writtenLines);
      this._noteAppended(room, done);
      for (const line of done) room.bufBytes -= Buffer.byteLength(line) + 1;
      if (room.metaLine && done.includes(room.metaLine)) room.metaLine = null;
    }
    this._retryLater(room, appendResult.error?.code === "TRANSCRIPT_CHANGED");
  },

  // ---------- Generation reset / writes / enc declaration / migration ----------

  // Never overwrite a generation that could only be read in part. A full
  // replay from Pi can still replace the live view in memory. No reverse
  // reads or writes may mix the two generations until the next clean open.
  _isolateHistory(room) {
    const extra = room.metaExtra;
    this._resetRoomData(room);
    room.metaExtra = extra;
    room.rev = newRev();
    room._isolated = true;
    room._indexFailed = true;
    room.indexPartial = true;
    return true;
  },

  // On Windows, libuv's MoveFileExW rejects replacing an open destination even
  // when opened with FILE_SHARE_DELETE (e.g. an in-flight cold read or replay
  // sync). Renaming the open file away as the source and unlinking retired
  // files both succeed while keeping the replacement inode distinct.
  _resetActiveWin32(roomId, next, previous, layout, error) {
    if (process.platform !== "win32" || !layout.active.exists || !["EPERM", "EBUSY"].includes(error?.code)) return false;
    if (previous?._rollbackPending) return false;
    if (!this._indexJobs.get(roomId) && !previous?._replaySync) return false;
    const { dir, file } = next;
    const prefix = path.join(dir, `.migrate!${roomId}!${next.rev}!`);
    const staged = prefix + "new.tmp";
    const displaced = path.join(dir, `.append!${roomId}!${newRev()}.tmp`);
    const sidecar = new RegExp(`^${escapeRegExp(roomId)}\\.(\\d{4}\\.jsonl|index\\.json|ckpt\\.json)$`);
    const target = replacementTarget(previous || next, this._indexJobs.get(roomId)?.layout);
    let movedActive = false;
    try {
      const names = fs.readdirSync(dir);
      verifyTarget(target, true);
      fs.accessSync(file, fs.constants.W_OK);
      const fd = fs.openSync(staged, "wx", 0o600);
      fs.closeSync(fd);
      if (!this._fsyncFile(staged)) throw new Error("failed to sync staged transcript");
      this._fsyncDir(dir, { strict: true });
      verifyTarget(target, true);
      for (const name of names) {
        const match = sidecar.exec(name);
        if (match) fs.renameSync(path.join(dir, name), prefix + match[1] + ".tmp");
      }
      this._fsyncDir(dir, { strict: true });
      verifyTarget(target);
      fs.renameSync(file, displaced);
      movedActive = true;
      fs.renameSync(staged, file);
    } catch {
      let restoredActive = !movedActive;
      if (movedActive) {
        try { fs.renameSync(displaced, file); restoredActive = true; } catch {}
      }
      if (previous) previous._rollbackPending = true;
      if (restoredActive) {
        try { this._restoreMigration(previous || next); } catch {}
      }
      return false;
    }
    try { fs.unlinkSync(displaced); } catch (unlinkError) {
      console.warn("[store] displaced reset file cleanup deferred:", roomId, unlinkError.message);
    }
    this._syncRoomDir(next, { force: true });
    try { this._restoreMigration(next); } catch (cleanupError) {
      console.warn("[store] migration cleanup deferred until next open:", roomId, cleanupError.message);
    }
    return true;
  },

  /** Reset room storage (called on session switch / branch jump): clear memory and disk, mint new rev, await seed.
   *  Returns false without mutating memory if truncating the old file fails so callers refuse to mix two generations. */
  reset(roomId) {
    this.migrations.cancel(roomId);
    this.sources.cancel(roomId);
    if (this._closed) return false;
    const room = this.rooms.get(roomId);
    if (room?._indexFailed) return this._isolateHistory(room);
    const dir = this._roomDir(roomId);
    const layout = this._layoutIn(roomId, dir);
    if (layout.unclaimed) return false;
    const file = layout.active.file;
    try {
      // Clearing a generation also has one commit point. Until then all
      // existing segments and pointers can be restored together.
      if (this.persist || layout.exists || layout.hasMeta) {
        const next = this._newRoom(roomId, file);
        next.dir = dir;
        next.rev = newRev();
        try {
          this._publishMigration(next, Buffer.alloc(0));
        } catch (migrationError) {
          const previous = room || this._prewarmed.get(roomId)?.room;
          if (!this._resetActiveWin32(roomId, next, previous, layout, migrationError)) throw migrationError;
        }
      }
    } catch (resetError) {
      console.error("[store] room reset failed (old file may remain; refusing seed):", roomId, resetError.message);
      if (room) room.resetFailed = true;
      return false;
    }
    // Only cancel after commit. A rejected reset cannot orphan an index job.
    this._dropPrewarmed(roomId);
    this._cancelIndexJob(roomId);
    if (room) {
      this._clearRetry(room);
      room.buf = [];
      room.bufBytes = 0;
      room.metaLine = null;
      room.dropped = 0;
      room.seq = 0;
      room.recent = [];
      room.recentBytes = 0;
      room._cacheSaved = 0;
      this._budget.update(room);
      room.superseded = new Set();
      room.pendingRemotes = [];
      room.toolMetas = new Map();
      room._hashTail = [];
      room.lastMsgHash = null;
      room.firstMsgHash = null;
      room.msgCount = 0;
      room.rev = newRev();
      room.metaWritten = false;
      room.headTruncated = false;
      room.ckpt = null;
      room._ckptWriting = false;
      room._ckptReject = null;
      room._ckptRejectWarnAt = 0;
      room._isolated = false;
      room._replaceTarget = null;
      room._pendingPublish = false;
      room.resetFailed = false;
      // New (or freshly truncated) file: re-sync directory entry (retries with backoff on failure).
      room.dirSynced = false;
      room._dirSyncUnsupported = false;
      room._dirSyncRetryAt = 0;
      room._dirSyncTries = 0;
      room.fileCapped = false;
      room._capWarned = false;
      room.capWarned = false;
      room.indexPartial = false;
      room._indexFailed = false;
      room._indexing = false;
      room._indexJob = null;
      room._replaySync = null;
      room._journal = null; // Queued operations belong to the previous generation; discard on reset
      // Clear segmentation state: sealed segments were removed, so the new generation grows fresh.
      room.segs = [];
      room.sealedBytes = 0;
      room._manifestEntries = [];
      room._segLines = 0;
      room._segFirstSeq = 0;
      room._segLastSeq = 0;
      room._backingChanged = false;
      room._observed = null;
      room._away = null;
      room._fileStamp = null;
      room._unsynced = false;
      room._diskState = null;
      room._diskStateStale = false;
      room._captureNeed = null;
      room._captureFilled = false;
    }
    if (this.persist) {
      // File may be newly created: sync directory entry so the new generation survives power loss.
      if (room) this._syncRoomDir(room, { force: true });
      else this._fsyncDir(dir);
    }
    return true;
  },

  /** Record one pi event (message_end / remote_message / tool_execution_end; ignore others and system messages).
   *  Returns assigned seq (0 for ignored/metadata events), carried on room_event for dedup and gap detection. */
  record(roomId, event) {
    if (!event || typeof event.type !== "string") return 0;
    if (event.type === "message_end" && event.message && typeof event.message.role === "string") {
      if (event.message.role === "system") return 0;
      const room = this._room(roomId, { create: true });
      if (!room) return 0;
      if (this._journalIfIndexing(room, { op: "record", event })) return 0; // Assign seq when replayed after indexing
      if (isEnvelope(event.message)) {
        // Safety net: an envelope record marks the room enc even without a prior
        // declaration, so the version gates engage instead of leaking ciphertext
        // to incapable viewers as if it were a message.
        if (!encMetaOf(room.metaExtra)) this._markEncUnknown(room);
        this._pushEnvelope(room, event.message, event.cid);
      } else {
        this._pushMsg(room, event.message, event.cid);
      }
      return room.seq;
    }
    if (event.type === "tool_execution_end") {
      this.recordToolEnd(roomId, event);
      return 0; // Metadata is not a transcript record and consumes no seq
    }
    if (event.type === "remote_message" && (typeof event.text === "string" || remoteEnvelopeOf(event))) {
      const room = this._room(roomId, { create: true });
      if (!room) return 0;
      if (this._journalIfIndexing(room, { op: "record", event })) return 0;
      room.seq += 1;
      const at = event.at || Date.now();
      const cid = cleanCid(event.cid);
      const envelope = remoteEnvelopeOf(event);
      if (envelope) {
        if (!encMetaOf(room.metaExtra)) this._markEncUnknown(room);
        const line = { k: "remote", seq: room.seq, enc: 1, at };
        if (cid) line.cid = cid;
        line.h = envelope.h;
        line.ct = envelope.ct;
        this._cachePush(room, { k: "remote", seq: room.seq, h: envelope.h, json: remoteEnvelopeJson(line) });
        this._writeLine(room, JSON.stringify(line));
        this._rememberRemote(room, { seq: room.seq, h: envelope.h, ct: envelope.ct, cid });
      } else {
        this._cachePush(room, { k: "remote", seq: room.seq, text: event.text, json: remoteJson(event.text, at, cid) });
        const line = { k: "remote", seq: room.seq, text: event.text, at };
        if (cid) line.cid = cid;
        this._writeLine(room, JSON.stringify(line));
        this._rememberRemote(room, { seq: room.seq, text: event.text, cid });
      }
      return room.seq;
    }
    // A terminal receipt can be the only event that survives a reconnect.
    // Settle only that identified echo, even when no message_end reached us.
    if (event.type === "remote_message_failed" || event.type === "remote_message_canceled" ||
        event.type === "remote_message_delivered") {
      const id = cleanCid(event.cid);
      if (id) this.settleRemote(roomId, id);
    }
    return 0;
  },

  /** Install the first key pointer of an empty generation. A repeat
   *  must be identical, including the opaque wrap. Only a verified
   *  migration may replace existing records and their key together. */
  setEncMeta(roomId, declaration) {
    const cleaned = cleanEncMeta(declaration);
    if (!cleaned) return false;
    const room = this._room(roomId, { create: true });
    if (!room || room._indexing || room._indexFailed || room.indexPartial) return false;
    const stored = encMetaOf(room.metaExtra);
    if (stored) return sameEncMeta(stored, cleaned);
    if (room.msgCount || room.seq) return false;
    room.metaExtra = { ...(room.metaExtra || {}), ...cleaned };
    this._encProbeCache.delete(roomId);
    if (room.metaWritten && this.persist && !room._indexing) {
      const metadataRecord = { k: "meta", seq: 0, rev: room.rev, headTruncated: room.headTruncated || undefined };
      Object.assign(metadataRecord, room.metaExtra);
      this._writeLine(room, JSON.stringify(metadataRecord), { flush: true });
    }
    return true;
  },

  /** Mark a room enc without key material (safety net for envelope records that
   *  arrive without a prior declaration): the version gates engage and snapshot
   *  keyInfo simply lacks rckWrap, so capable viewers fail loudly on decrypt
   *  instead of rendering ciphertext as text. */
  _markEncUnknown(room) {
    if (encMetaOf(room.metaExtra)) return;
    room.metaExtra = { ...(room.metaExtra || {}), enc: 1 };
    this._encProbeCache.delete(room.id);
    console.warn(`[store] room ${room.id} received envelope record without enc metadata; treating as enc room (keyInfo missing rckWrap)`);
  },

  /** Encrypted-generation migration (design section 5). The candidate history
   *  is verified against the trailer before staging. Keep the live room
   *  (including any buffered writes) intact until the replacement commits. */
  migrateRoom(roomId, messages, trailer, meta, { hasLiveWriter = false, snapshotBytes = Infinity, allowRotation = false } = {}) {
    const fail = (reason, extra) => ({ ok: false, reason, ...(extra || {}) });
    const room = this._room(roomId, { create: true });
    if (!room) return fail("bad_room");
    const problem = sourceProblem(room);
    if (problem) return fail(problem);
    if (hasLiveWriter) return fail("live_writer");
    const cleaned = cleanEncMeta(meta);
    if (!cleaned) return fail("bad_enc_meta");
    if (!trailer || !Number.isInteger(trailer.msgCount) || trailer.msgCount < 0 ||
        typeof trailer.lastHash !== "string" || !trailer.lastHash) {
      return fail("bad_trailer");
    }
    const candidates = Array.isArray(messages) ? messages : [];
    if (!candidates.length || candidates.some((message) => !isEnvelope(message) || message.role === "system")) {
      return fail("not_envelopes");
    }
    const current = encMetaOf(room.metaExtra);
    if (current && (!allowRotation || current.ackFp === cleaned.ackFp)) return fail("already_encrypted");
    if (this.migrations.jobs.has(roomId)) return fail("live_writer");
    const lastHash = candidates[candidates.length - 1].h;
    if (candidates.length !== trailer.msgCount || lastHash !== trailer.lastHash) {
      return fail("trailer_mismatch", { landed: { msgCount: candidates.length, lastHash } });
    }
    // The trailer authenticates only the proposed set. A self-consistent
    // suffix cannot authorize replacing the complete local mirror.
    if (candidates.length < room.msgCount) return fail("history_incomplete");
    const next = this._newRoom(roomId, room.file);
    next.dir = room.dir;
    next.rev = newRev();
    next.metaExtra = cleaned;
    next._staging = true;
    try {
      for (const message of candidates) {
        if (entryBytes(this._pushEnvelope(next, message)) > snapshotBytes) return fail("snapshot_cap");
      }
      if (!this.persist && next.recent.length !== next.msgCount) return fail("file_cap");
      if (this.persist) {
        const data = Buffer.from(next.buf.join("\n") + "\n", "utf8");
        if (this.maxRoomFileBytes > 0 && data.length > this.maxRoomFileBytes) return fail("file_cap");
        this._noteAppended(next, next.buf);
        this._captureDiskState(next);
        this._publishMigration(next, data);
        rememberBytes(next, 0, data);
        next._fileStamp = fileStamp(next.file);
      } else if (!this.reset(roomId)) {
        return fail("reset_failed");
      }
    } catch (error) {
      console.warn("[store] migration failed:", roomId, error.message);
      return fail("write_failed");
    }
    return this._activateMigration(room, next);
  },

  _activateMigration(room, next) {
    const roomId = room.id;
    next._staging = false;
    next.buf = [];
    next.bufBytes = 0;
    next.metaLine = null;
    this._clearRetry(room);
    this.rooms.set(roomId, next);
    this._encProbeCache.delete(roomId);
    this._noteCapWarn(next);
    return { ok: true, msgCount: next.msgCount, lastHash: next.lastMsgHash };
  },

  // ---------- Anchor queries, seed/append, pending remote ----------

  /** Alignment anchor (used by reconnecting extensions to choose tail append vs full sync).
   *  indexFailed=true indicates the room index is incomplete (scan error / corrupt file). */
  info(roomId) {
    const room = this._room(roomId);
    if (!room) {
      return { exists: false, rev: null, seq: 0, msgCount: 0, firstHash: null, lastHash: null, dropped: 0, fileCapped: false, fileWarned: false, indexFailed: false, indexing: false, enc: 0 };
    }
    return {
      exists: true,
      rev: room.rev,
      seq: room.seq,
      msgCount: room.msgCount,
      firstHash: room.firstMsgHash,
      lastHash: room.lastMsgHash,
      enc: encMetaOf(room.metaExtra) ? 1 : 0,
      ...(room._writeFailures && room._writeConflict ? { writeConflict: true } : {}),
      ...(room._writeFailures ? { writePending: true } : {}),
      dropped: room.dropped || 0,
      // Cap state (persist + cap enabled only; both latches live on the room).
      fileCapped: !!room.fileCapped,
      fileWarned: !!room.capWarned,
      ...(room._indexFailed && !room._isolated ? { historyIncomplete: true } : {}),
      indexFailed: !!(room._indexFailed || room.indexPartial),
      // Async indexing in flight (R-4): anchor fields are placeholders until indexing settles.
      indexing: !!room._indexing,
    };
  },

  /** Hashes of the latest max messages (oldest -> newest) for extension alignment.
   *  Falls back to reverse disk scan when checkpoint hot cache holds fewer than max items. */
  _tailHashes(room, max = 8) {
    const wanted = Math.min(room.msgCount, Math.max(0, max));
    if (!wanted) return [];
    if (room._hashTail.length >= wanted) return room._hashTail.slice(-wanted);
    let newestFirst;
    try { newestFirst = cachedAnchors(room, wanted); }
    catch { return []; }
    if (newestFirst.length < wanted && this.persist && !room._isolated) {
      // Count only message anchors. Restarting at EOF for each batch of
      // remote echoes would spend the 8 MiB budget on the same suffix.
      const before = room.recent.length ? room.recent[0].seq : Number.MAX_SAFE_INTEGER;
      visitReverse(this._segRanges(room), before, 0, 8 * 1024 * 1024, record => {
        if (systemMessage(record)) return true;
        newestFirst.push(record.enc === 1 && typeof record.h === "string" ? record.h : hashOf(record.m));
        return newestFirst.length < wanted;
      }, { messagesOnly: true });
    }
    newestFirst.reverse();
    return newestFirst;
  },

  tailHashes(roomId, max = 8) {
    const room = this._room(roomId);
    if (!room) return [];
    return this._tailHashes(room, max);
  },

  _seedAll(room, incoming, headTruncated) {
    room.headTruncated = !!headTruncated;
    if (!encMetaOf(room.metaExtra) && incoming.some((message) => isEnvelope(message))) this._markEncUnknown(room);
    for (const message of incoming) this._pushItem(room, message);
    if (!room._staging) this._flush(room, { sync: true });
  },

  /** Synchronize the mirror with an extension snapshot (full mirror of local current branch):
   *   - Empty store -> seed
   *   - Continuation (head/tail anchors match) -> append only new messages after index N
   *   - Head-truncated snapshot -> locate hot-cache tail window in snapshot and append following items;
   *     if full tail misses, accept memory-suffix == snapshot-prefix (subject to minimum overlap + timestamp anchor)
   *   - Refuse incomplete snapshots that cannot prove continuity. Only
   *     a complete snapshot can replace the branch after a session switch.
   *  Returns {seeded, merged, reset, baseSeq, items} where items are appended JSON strings for incremental broadcast. */
  seedOrMerge(roomId, messages, { truncated = false, keepLive = false } = {}) {
    const none = { seeded: 0, merged: 0, reset: false, baseSeq: 0, items: [] };
    const conflict = { ...none, reason: "history_conflict" };
    if (!Array.isArray(messages) || !messages.length) return truncated ? conflict : none;
    const room = this._room(roomId, { create: true });
    if (!room) return none;
    // Indexing in flight: anchors do not exist yet, so queue the full seed for replay once indexing completes.
    if (this._journalIfIndexing(room, { op: "seed", messages, truncated, keepLive })) return none;
    const incoming = messages.filter((message) => message && typeof message.role === "string" && message.role !== "system");
    if (truncated && (incoming.length !== messages.length || room._indexFailed || room.indexPartial || room.resetFailed)) {
      return conflict;
    }
    if (!incoming.length) return none;

    if (room._indexFailed && !room._isolated) this._isolateHistory(room);
    if (room.msgCount === 0 && room.seq === 0) {
      // Previous reset failed to truncate disk file: retry reset before seeding to avoid mixing generations.
      if (room.resetFailed && !this.reset(roomId)) {
        console.error(`[store] room ${roomId} failed to truncate old file; refusing seed to avoid mixing generations`);
        return { seeded: 0, merged: 0, reset: false, resetFailed: true, baseSeq: 0, items: [] };
      }
      this._seedAll(room, incoming, truncated);
      return { seeded: incoming.length, merged: 0, reset: false, baseSeq: 0, items: [] };
    }

    const N = room.msgCount || 0;
    const M = incoming.length;
    let appendFrom = -1;
    if (truncated) {
      // Align only messages. The saved tail survives large records that could not fit in the checkpoint.
      // Never match on the last hash alone because custom/summary hashes omit timestamps and collide easily.
      // At most M messages can overlap. Keep one extra to distinguish a
      // suffix from the entire tail so the minimum-overlap rule still applies.
      let tail;
      try { tail = cachedAnchors(room, M + 1).reverse(); }
      catch { tail = []; }
      if (room._hashTail.length > tail.length) tail = room._hashTail;
      if (tail.length) {
        const incomingHash = incoming.map((message) => anchorOf(message));
        const tailLength = tail.length;
        if (M >= tailLength) {
          // Search right-to-left so duplicate tail windows match the most recent occurrence.
          for (let snapshotIndex = M - tailLength; snapshotIndex >= 0; snapshotIndex--) {
            let matched = true;
            for (let tailIndex = 0; tailIndex < tailLength; tailIndex++) if (incomingHash[snapshotIndex + tailIndex] !== tail[tailIndex]) { matched = false; break; }
            if (matched) { appendFrom = snapshotIndex + tailLength; break; }
          }
        }
        // Fallback for memory-longer-than-truncated-snapshot: accept memory-suffix == snapshot-prefix only when
        // overlap >= TRUNC_FALLBACK_MIN_OVERLAP and at least one message pins a timestamp.
        if (appendFrom < 0) {
          const maxOverlap = Math.min(tailLength, M);
          for (let overlap = maxOverlap; overlap >= 1; overlap--) {
            let matched = true;
            for (let tailIndex = 0; tailIndex < overlap; tailIndex++) if (incomingHash[tailIndex] !== tail[tailLength - overlap + tailIndex]) { matched = false; break; }
            if (!matched) continue;
            // Test only the longest overlap found: do not fall back to a shorter one.
            let pinned = false;
            for (let messageIndex = 0; messageIndex < overlap; messageIndex++) if (hashPinsTimestamp(incoming[messageIndex])) { pinned = true; break; }
            if (overlap >= TRUNC_FALLBACK_MIN_OVERLAP && pinned) {
              appendFrom = overlap;
            }
            break;
          }
        }
      }
    } else {
      // Positional alignment checks count, head hash, and tail hash only (hash sets break on repeated messages like "continue").
      const headOk = !!room.firstMsgHash && anchorOf(incoming[0]) === room.firstMsgHash;
      const tailOk = !!room.lastMsgHash && N > 0 && M >= N && anchorOf(incoming[N - 1]) === room.lastMsgHash;
      if (headOk && tailOk) appendFrom = N;
      else console.warn(`[store] room ${roomId} mirror generation changed: resetting and reseeding (snapshot=${M}, stored=${N}, headOk=${headOk}, tailOk=${tailOk})`);
    }

    if (appendFrom < 0) {
      if (truncated) return conflict;
      if (this.persist && !room._indexFailed) return this._replaceBranch(room, incoming, truncated, keepLive);
      if (!this.reset(roomId)) {
        // Old file truncation failed: never append a new generation onto the old file.
        console.error(`[store] room ${roomId} reset failed; aborting seed`);
        return { seeded: 0, merged: 0, reset: false, resetFailed: true, baseSeq: 0, items: [] };
      }
      this._seedAll(room, incoming, truncated);
      return { seeded: incoming.length, merged: 0, reset: true, baseSeq: 0, items: [] };
    }
    return this._appendFrom(room, incoming, appendFrom);
  },

  /** A mirror replacement is one generation, not a sequence of appends.
   * Finish writing it before retiring the old branch. A connected host can
   * continue serving the in-memory branch during a temporary I/O failure.
   * Direct callers receive a failure and retain the previous view. */
  _replaceBranch(room, messages, truncated, keepLive) {
    const next = this._newRoom(room.id, room.file);
    next.dir = room.dir;
    next.rev = newRev();
    next.metaExtra = room.metaExtra;
    next._staging = true;
    this._seedAll(next, messages, truncated);
    next._staging = false;
    const tooLarge = this.maxRoomFileBytes > 0 && next.bufBytes > this.maxRoomFileBytes;
    let conflict = false;
    let saved = false;
    if (!tooLarge) {
      try {
        this._commitBranch(next);
        saved = true;
      } catch (error) {
        conflict = error.code === "TRANSCRIPT_CHANGED";
        console.warn("[store] could not save replacement, keeping previous files:", room.id, error.message);
      }
    }
    if (!saved && !keepLive) {
      room.resetFailed = true;
      return { seeded: 0, merged: 0, reset: false, resetFailed: true, baseSeq: 0, items: [] };
    }
    this._clearRetry(room);
    next._isolated = !saved;
    this.rooms.set(room.id, next);
    this._encProbeCache.delete(room.id);
    if (tooLarge) this._markFileCapped(next);
    else if (!saved) {
      next._pendingPublish = true;
      this._retryLater(next, conflict);
    } else {
      this._noteCapWarn(next);
      if (room.fileCapped || room.capWarned || room.dropped) this._notifyCapState(next);
    }
    return { seeded: messages.length, merged: 0, reset: true, baseSeq: 0, items: [] };
  },

  _commitBranch(room) {
    const data = Buffer.from(room.buf.join("\n") + "\n", "utf8");
    this._publishMigration(room, data);
    rememberBytes(room, 0, data);
    room._pendingPublish = false;
    room._isolated = false;
    room._fileStamp = fileStamp(room.file);
    this._noteAppended(room, room.buf);
    room.buf = [];
    room.bufBytes = 0;
    room.metaLine = null;
    this._captureDiskState(room);
  },

  _appendFrom(room, incoming, from) {
    if (!encMetaOf(room.metaExtra) && incoming.some((message) => isEnvelope(message))) this._markEncUnknown(room);
    const baseSeq = room.seq;
    const items = [];
    // Append by position without hash deduplication -- consecutive identical messages are real additions.
    for (let messageIndex = from; messageIndex < incoming.length; messageIndex++) items.push(this._pushItem(room, incoming[messageIndex]).json);
    if (items.length) this._flush(room, { sync: true });
    return { seeded: 0, merged: items.length, reset: false, baseSeq, items };
  },

  /** Extension append mode: base = {count, hash} known at query time; messages = entries following base.
   *  Accounts for k live messages that may have landed between query and upload by matching the full k-message prefix.
   *  Returns ok:false on anchor mismatch so the extension falls back to a full snapshot. */
  appendMessages(roomId, base, messages) {
    const room = this._room(roomId, { create: true });
    if (!room) return { ok: false, reason: "bad_room" };
    if (room._indexFailed && !room._isolated) return { ok: false, reason: "history_incomplete" };
    // Refuse appends after a failed reset so the extension switches to a full seed (which retries reset first).
    if (room.resetFailed) return { ok: false, reason: "reset_failed" };
    // Revision checks must run against the real indexed record, including
    // when this operation is replayed out of the indexing journal.
    if (this._journalIfIndexing(room, { op: "append", base, messages })) {
      return { ok: true, seeded: 0, merged: 0, reset: false, baseSeq: 0, items: [] };
    }
    if (!base?.rev || base.rev !== room.rev) return { ok: false, reason: "history_conflict" };
    const count = base.count;
    const hash = typeof base.hash === "string" ? base.hash : null;
    const incoming = (Array.isArray(messages) ? messages : []).filter((message) => message && typeof message.role === "string" && message.role !== "system");
    const fail = () => ({ ok: false, reason: "anchor_mismatch" });
    if (!Number.isSafeInteger(count) || count <= 0 || count > room.msgCount ||
        !hash || !Array.isArray(messages) || incoming.length !== messages.length) return fail();
    if (count === room.msgCount) {
      if (hash !== room.lastMsgHash) return fail();
      return { ok: true, ...this._appendFrom(room, incoming, 0) };
    }
    const landedSinceAsk = room.msgCount - count;
    if (incoming.length < landedSinceAsk) return fail();
    // Live events may have advanced the tail after the query. Check the
    // original boundary as well as every event that landed after it.
    const tail = this._tailHashes(room, landedSinceAsk + 1);
    if (tail.length !== landedSinceAsk + 1 || tail[0] !== hash) return fail();
    for (let i = 0; i < landedSinceAsk; i++) if (anchorOf(incoming[i]) !== tail[i + 1]) return fail();
    return { ok: true, ...this._appendFrom(room, incoming, landedSinceAsk) };
  },

  /** Pending remote bookkeeping. Plaintext entries carry {seq, text, cid};
   *  enc entries carry {seq, enc:1, h, ct, cid} (ct is kept so checkpoint state
   *  can carry the envelope, per design section 4.1 pending rule). */
  _rememberRemote(room, entry) {
    const pendingRemote = { seq: entry.seq, cid: entry.cid || null };
    if (entry.h) {
      pendingRemote.enc = 1;
      pendingRemote.h = entry.h;
      if (entry.ct) pendingRemote.ct = entry.ct;
    } else {
      pendingRemote.text = entry.text || "";
    }
    room.pendingRemotes.push(pendingRemote);
    if (room.pendingRemotes.length > INDEX_REMOTE_WINDOW) room.pendingRemotes.shift();
  },

  /** Drop the i-th pending remote echo from replay and persist a drop line (survives restarts). */
  _dropRemote(room, pendingIndex, persist = true) {
    const sequenceNumber = room.pendingRemotes[pendingIndex].seq;
    room.pendingRemotes.splice(pendingIndex, 1);
    if (room.superseded.has(sequenceNumber)) return true;
    room.superseded.add(sequenceNumber);
    this._trimSuperseded(room);
    if (persist) this._writeLine(room, JSON.stringify({ k: "drop", seq: 0, ref: sequenceNumber }));
    return true;
  },

  // A receipt can survive a crash that loses its buffered drop line.
  // Restore the batch in one pass, in order with writes arriving during
  // indexing. Do not mutate a different owner or a partial index.
  settleRestored(roomId, ids, current) {
    if (!ids.size || !current()) return;
    const room = this._room(roomId);
    if (!room || room._indexFailed || room.indexPartial) return;
    if (this._journalIfIndexing(room, { op: "settleRestored", ids, current })) return;
    for (let i = room.pendingRemotes.length - 1; i >= 0; i--) {
      const candidate = room.pendingRemotes[i];
      if (candidate.cid && ids.has(candidate.cid)) this._dropRemote(room, i);
    }
  },

  settleRemote(roomId, cid) {
    const id = cleanCid(cid);
    return id ? this.markRemoteFailed(roomId, null, id) : false;
  },

  // The unkeyed forms remain available for old local store records only.
  // Network handlers must use settleRemote with a validated cid.
  markRemoteFailed(roomId, text, cid, h) {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    if (this._journalIfIndexing(room, { op: "remoteFailed", text, cid, h })) return false;
    const id = cleanCid(cid);
    const cleanH = typeof h === "string" && HMAC_HEX_RE.test(h) ? h : null;
    let pendingIndex = -1;
    if (id) pendingIndex = room.pendingRemotes.findIndex((pendingRemote) => pendingRemote.cid === id);
    else if (cleanH) {
      for (pendingIndex = room.pendingRemotes.length - 1; pendingIndex >= 0; pendingIndex--) {
        if (room.pendingRemotes[pendingIndex].enc === 1 && room.pendingRemotes[pendingIndex].h === cleanH) break;
      }
    } else if (typeof text === "string") {
      for (pendingIndex = room.pendingRemotes.length - 1; pendingIndex >= 0; pendingIndex--) {
        if (typeof room.pendingRemotes[pendingIndex].text === "string" && remoteEchoMatches(room.pendingRemotes[pendingIndex].text, text)) break;
      }
    }
    return pendingIndex >= 0 ? this._dropRemote(room, pendingIndex) : false;
  },

  // ---------- Cleanup / eviction / shutdown flush ----------

  /** @param {string} roomId @param {import("./removal").Scope} [options] */
  drop(roomId, options) {
    return this.dropMany([roomId], options).has(roomId);
  },

  /** @param {Iterable<string>} roomIds @param {import("./removal").Scope} [options] */
  dropMany(roomIds, options) {
    return removal.dropMany(this, roomIds, options);
  },

  /** Any data, checkpoint, manifest or unfinished replacement in scope.
   * @param {string} roomId @param {import("./removal").Scope} [options] */
  roomFileExists(roomId, { deviceId } = {}) {
    if (!safeRoomId(roomId)) return false;
    return removal.discover(this, new Set([roomId]), deviceId).has(roomId);
  },

  /** @param {string} roomId */
  hasPendingWrites(roomId) {
    const room = this.rooms.get(roomId);
    return !!(room && (room.buf.length || room._syncPending || room._unsynced || room._pendingPublish ||
      room._indexing || room._journal?.length || room._writeFailures));
  },

  flushAll({ sync = true } = {}) {
    for (const room of this.rooms.values()) this._flush(room, { sync, force: true });
  },

  /**
   * Flush and drop idle rooms from memory. Their files remain on disk.
   * @param {number} maxIdleMs
   * @param {(id: string) => boolean} [keep]
   * @returns {number}
   */
  evictIdle(maxIdleMs, keep = () => false) {
    const cutoff = Date.now() - maxIdleMs;
    let evicted = 0;
    for (const [roomId, room] of this.rooms) {
      if (room.lastActivity > cutoff || keep(roomId)) continue;
      if (room._indexing) continue; // Keep placeholder alive while async indexing is in flight
      this._flush(room, { sync: true });
      if (room.buf.length || room._writeFailures) continue; // Never evict rooms with unflushed buffers (sole remaining copy)
      if (this.persist && room.recentBytes && (room._syncPending || room._unsynced || !recoverable(room))) continue;
      if (room.timer) { clearTimeout(room.timer); room.timer = null; }
      this.rooms.delete(roomId);
      this._roomDirs.delete(roomId);
      this._encProbeCache.delete(roomId);
      evicted++;
    }
    return evicted;
  },

  // ---------- Snapshots and reads ----------

  _deliverable(room, entry) {
    return entry.k === "msg" || (entry.k === "remote" && !room.superseded.has(entry.seq));
  },

  /** Snapshot enc header fields (design section 7): present only for enc rooms.
   *  snapshotBodyFrom renders them as the frame's enc/keyInfo header; the relay
   *  only ever forwards ackFp + the opaque rckWrap, never key material. */
  _snapEncFields(room) {
    const encMeta = room ? encMetaOf(room.metaExtra) : null;
    if (!encMeta) return null;
    return { enc: 1, keyInfo: { ackFp: encMeta.ackFp || null, rckWrap: encMeta.rckWrap || null } };
  },

  /**
   * Assemble a snapshot. Returns {rev, seq, truncated, delta, baseSeq, items} where items are oldest->newest JSON strings.
   *  - Matching since={rev, seq} -> incremental delta (delta:true, baseSeq=since.seq)
   *  - Otherwise full snapshot: hot cache + disk backfill, bounded by limit and maxBytes (sets truncated:true when hit)
   *  - Incomplete indexes always return truncated:true
   *  Never throws: on I/O errors, returns an empty truncated snapshot carrying real anchors so subscribers never hang.
   */
  snapshot(roomId, opts = {}) {
    try {
      return this._snapshot(roomId, opts);
    } catch (snapshotError) {
      console.error("[store] snapshot assembly failed (returning truncated empty snapshot):", roomId, snapshotError && snapshotError.message);
      const room = this.rooms.get(roomId);
      return {
        rev: room ? room.rev : null,
        seq: room ? room.seq : 0,
        truncated: true,
        delta: false,
        baseSeq: 0,
        items: [],
        ...(room ? this._snapEncFields(room) || {} : {}),
      };
    }
  },

  _snapshot(roomId, { limit = 10000, maxBytes = 24 * 1024 * 1024, since = null } = {}) {
    const room = this._room(roomId);
    if (!room) return null;
    this._budget.touch(room);
    this._flush(room);
    // Never trust incremental baseSeq while indexing is partial or in flight (R-4); always deliver full + truncated.
    const indexPartial = !!(room._indexFailed || room.indexPartial);
    const indexing = !!room._indexing;
    const encFields = this._snapEncFields(room);
    const capFields = this._snapCapFields(room);
    let full;
    if (!indexPartial && !indexing && since && since.rev === room.rev && Number.isInteger(since.seq) && since.seq >= 0 && since.seq <= room.seq) {
      const delta = this._collect(room, { after: since.seq, limit, maxBytes });
      if (!delta.truncated) return { rev: room.rev, seq: room.seq, truncated: false, delta: true, baseSeq: since.seq, items: delta.items, ...(encFields || {}), ...(capFields || {}) };
      // Both scans start at the newest record. A limit stops them at the
      // same item, but a gap can still have readable history before since.
      if (delta.limited) full = delta;
    }
    full ??= this._collect(room, { after: 0, limit, maxBytes });
    const truncated = full.truncated || room.headTruncated || indexPartial || indexing;
    if (full.truncated) {
      console.warn(`[store] room ${room.id} snapshot truncated: delivered ${full.items.length} items (hit ${limit} items / ${Math.round(maxBytes / 1048576)}MB cap)`);
    }
    return { rev: room.rev, seq: room.seq, truncated, delta: false, baseSeq: 0, items: full.items, ...(encFields || {}), ...(capFields || {}) };
  },

  /** Cap fields for snapshot results: sparse, present only when there is
   *  something to report (fileCapped / fileWarned latched, or records were
   *  dropped). snapshotBodyFrom serializes them next to truncated so the UI
   *  can tell "history stops being saved at the cap" apart from a generic
   *  truncated snapshot. */
  _snapCapFields(room) {
    if (!this.persist) return null;
    const out = {};
    if (room._indexFailed) out.historyIncomplete = true;
    if (room._writeFailures) out.writePending = true;
    if (room._writeFailures && room._writeConflict) out.writeConflict = true;
    if (room.fileCapped) out.fileCapped = true;
    if (room.capWarned) out.fileWarned = true;
    if (room.dropped > 0) out.dropped = room.dropped;
    return Object.keys(out).length ? out : null;
  },

  /** Collect deliverable records with seq > after (oldest -> newest): hot cache first, then reverse disk scan. */
  _collect(room, { after, limit, maxBytes }) {
    const picked = []; // newest -> oldest
    let bytes = 0;
    const pick = (entry) => {
      if (picked.length >= limit) return false;
      const total = bytes + entryBytes(entry) + (picked.length ? 1 : 0); // comma between message JSONs
      if (total > maxBytes) return false;
      picked.push(entryJson(entry));
      bytes = total;
      return true;
    };
    let limited = false;
    // A normal snapshot is one descending range. After the first gap,
    // count distinct IDs outside that range so duplicates cannot mask it.
    let contiguous = 0;
    let sparse;
    const cover = seq => {
      if (!sparse && seq === room.seq - contiguous) {
        contiguous++;
        return true;
      }
      if (seq <= room.seq && seq > room.seq - contiguous) return false;
      sparse ??= new Set();
      if (sparse.has(seq)) return false;
      sparse.add(seq);
      return true;
    };
    const incomplete = () => contiguous + (sparse?.size || 0) < room.seq - after;
    const cache = room.recent;
    let cacheIndex = cache.length - 1;
    for (; cacheIndex >= 0; cacheIndex--) {
      const cacheEntry = cache[cacheIndex];
      if (cacheEntry.seq <= after) break;
      cover(cacheEntry.seq);
      if (!this._deliverable(room, cacheEntry)) continue;
      if (!pick(cacheEntry)) { limited = true; break; }
    }
    const needDisk = this.persist && !room._isolated && !limited && cacheIndex < 0 && (cache.length ? cache[0].seq : room.seq + 1) > after + 1;
    if (needDisk) {
      const before = cache.length ? cache[0].seq : Number.MAX_SAFE_INTEGER;
      // Only deliverable messages consume the item and byte budgets.
      // Stop before reading older segments once every seq is accounted for.
      const cached = picked.length;
      const budget = snapshotReadLimit(maxBytes, room.recentBytes);
      try {
        visitReverse(this._segRanges(room), before, after, budget, record => {
          if (!cover(record.seq)) return true;
          const ignored = record.k === "remote" ? room.superseded.has(record.seq) : systemMessage(record);
          if (!ignored && !pick(this._entryFromRecord(record, record._line))) {
            limited = true;
            return false;
          }
          return incomplete();
        });
      } catch (error) {
        picked.length = cached;
        console.warn("[store] could not read earlier history, preserving recent messages:", room.id, error.message);
        return { items: picked.reverse(), truncated: true, limited: false };
      }
    }
    // Fallback: fewer distinct seqs than the span length indicates a gap; report truncated so the UI knows.
    return { items: picked.reverse(), truncated: limited || incomplete(), limited };
  },

  /** Legacy helper: returns parsed messages (for tests/debug; relay hot path uses snapshot()). */
  recent(roomId, limit = 10000) {
    const snapshot = this.snapshot(roomId, { limit });
    if (!snapshot) return { messages: [], truncated: false };
    return { messages: JSON.parse("[" + snapshot.items.join(",") + "]"), truncated: snapshot.truncated };
  },
});

module.exports = writeMethods;
