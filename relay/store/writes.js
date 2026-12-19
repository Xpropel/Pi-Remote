"use strict";
/**
 * relay/store/writes.js — Live event recording, tool-end metadata, remote
 * echo supersede/failure, write batching & fsync durability, segment sealing,
 * cap enforcement, reset/reseed/migration, lifecycle cleanup, and snapshot reads.
 *
 * Methods exported here are installed onto `RoomStore.prototype` by `relay/store.js`.
 */
const fs = require("node:fs");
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
  contentText,
  hashOf,
  hashPinsTimestamp,
  isEnvelope,
  cleanEchoH,
  envelopeFrameJson,
  remoteEnvelopeJson,
  remoteEnvelopeOf,
  cleanEncMeta,
  encMetaOf,
  anchorOf,
  newRev,
  remoteJson,
  remoteEchoMatches,
} = require("./codec");

const writeMethods = {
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

  /** One user message supersedes only the earliest unsuperseded matching remote echo (index path; no drop line). */
  _supersedePending(room, text) {
    const pendingIndex = room.pendingRemotes.findIndex((pendingRemote) => !room.superseded.has(pendingRemote.seq) && typeof pendingRemote.text === "string" && remoteEchoMatches(pendingRemote.text, text));
    if (pendingIndex < 0) return false;
    room.superseded.add(room.pendingRemotes[pendingIndex].seq);
    room.pendingRemotes.splice(pendingIndex, 1);
    this._trimSuperseded(room);
    return true;
  },

  /** Enc rooms (index path): a user envelope supersedes the earliest pending
   *  remote envelope with the same keyed h (design section 4.1 — the HMAC
   *  equality check replaces the text comparison; same FIFO order). */
  _supersedePendingByH(room, contentHash) {
    const pendingIndex = room.pendingRemotes.findIndex((pendingRemote) => !room.superseded.has(pendingRemote.seq) && pendingRemote.enc === 1 && pendingRemote.h === contentHash);
    if (pendingIndex < 0) return false;
    room.superseded.add(room.pendingRemotes[pendingIndex].seq);
    room.pendingRemotes.splice(pendingIndex, 1);
    this._trimSuperseded(room);
    return true;
  },

  // ---------- Buffering, flush, fsync, sealing, and cap enforcement ----------

  /** Append one line to the room buffer. flush=true flushes immediately with fsync (for low-frequency durable records
   *  such as toolmeta) instead of waiting for the 200ms timer. Once fileCapped is latched, drop new records instead
   *  of buffering writes that can never succeed. */
  _writeLine(room, line, { flush = false } = {}) {
    if (!this.persist) return;
    if (room.fileCapped) {
      room.dropped = (room.dropped || 0) + 1;
      return;
    }
    if (!room.metaWritten) {
      room.metaWritten = true;
      // When metaExtra is empty, output matches the legacy format byte-for-byte; extra fields (such as enc metadata) follow standard fields.
      // reset() preserves metaExtra so subsequent generations keep carrying them (design section 5: reset must not strip enc).
      const metadataRecord = { k: "meta", seq: 0, rev: room.rev, headTruncated: room.headTruncated || undefined };
      if (room.metaExtra) Object.assign(metadataRecord, room.metaExtra);
      const metaLine = JSON.stringify(metadataRecord);
      room.metaLine = metaLine;
      room.buf.push(metaLine);
    }
    room.buf.push(line);
    if (flush) this._flush(room, { sync: true });
    else this._scheduleFlush(room);
  },

  /** Store one encrypted message record (design section 4.1): the envelope is
   *  written verbatim — nonce/ct are never re-generated relay-side — the room
   *  anchors track its keyed h, and a user envelope supersedes the earliest
   *  pending remote with the same h. */
  _pushEnvelope(room, envelope) {
    room.seq += 1;
    const entry = { k: "msg", seq: room.seq, h: envelope.h, json: envelopeFrameJson(envelope) };
    this._cachePush(room, entry);
    room.lastMsgHash = envelope.h;
    if (!room.firstMsgHash) room.firstMsgHash = envelope.h;
    room.msgCount += 1;
    const echoH = cleanEchoH(envelope.echoH);
    const record = { k: "msg", seq: room.seq, enc: 1, role: envelope.role, h: envelope.h, ct: envelope.ct };
    if (echoH) record.echoH = echoH;
    this._writeLine(room, JSON.stringify(record));
    if (envelope.role === "user") this._supersedeRemoteByH(room, echoH || envelope.h);
    return entry;
  },

  /** Seed/append dispatch: snapshot items are envelopes for enc rooms and
   *  plaintext messages otherwise; each keeps its own storage form. */
  _pushItem(room, item) {
    return isEnvelope(item) ? this._pushEnvelope(room, item) : this._pushMsg(room, item);
  },

  _pushMsg(room, message, json) {
    room.seq += 1;
    const serializedJson = json || JSON.stringify(message);
    const entry = { k: "msg", seq: room.seq, json: serializedJson };
    this._cachePush(room, entry);
    const messageHash = hashOf(message);
    room.lastMsgHash = messageHash;
    if (!room.firstMsgHash) room.firstMsgHash = messageHash;
    room.msgCount += 1;
    this._writeLine(room, `{"k":"msg","seq":${room.seq},"m":${serializedJson}}`);
    // User messages appended from snapshots must also supersede remote echoes when message_end was lost
    if (message && message.role === "user") this._supersedeRemote(room, contentText(message));
    return entry;
  },

  _scheduleFlush(room) {
    // Flush immediately with fsync at 200 buffered lines, otherwise schedule a 200ms batch flush (never per delta).
    if (room.buf.length >= FLUSH_BATCH) this._flush(room, { sync: true });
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
  _fsyncFile(file) {
    let fd;
    try {
      fd = fs.openSync(file, "r+");
      fs.fsyncSync(fd);
      return true;
    } catch (fsyncError) {
      console.warn("[store] fsync failed (written to page cache; survives crash, may be lost on power loss):", file, fsyncError.message);
      return false;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** fsync the data directory for entry durability: file fsync covers data blocks only, not new/renamed/deleted entries.
   *  Best effort: Windows and some filesystems disallow directory fsync, so warn once and degrade without blocking writes
   *  (checkpoint pointers have sha1/rev checks and fall back to full scan if lost). */
  _fsyncDir(dir = this.dir) {
    let fd;
    try {
      fd = fs.openSync(dir, "r");
      fs.fsyncSync(fd);
      return true;
    } catch (dirFsyncError) {
      if (!this._dirFsyncWarned) {
        this._dirFsyncWarned = true;
        console.warn("[store] directory fsync failed (degrading directory durability to best-effort):", dir, dirFsyncError.message);
      }
      return false;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** Retry entry for directory entry durability: marks dirSynced on success and backs off on failure (never gives up permanently).
   *  force=true is used after pointer renames so the new directory entry is synced even if synced previously. */
  _syncRoomDir(room, { force = false } = {}) {
    const now = this._now();
    if (!force && room.dirSynced) return true;
    if (!force && room._dirSyncRetryAt && now < room._dirSyncRetryAt) return false;
    if (this._fsyncDir(room.dir || path.dirname(room.file))) {
      room.dirSynced = true;
      room._dirSyncRetryAt = 0;
      room._dirSyncTries = 0;
      return true;
    }
    room.dirSynced = false;
    room._dirSyncTries = (room._dirSyncTries || 0) + 1;
    const delay = Math.min(
      DIR_FSYNC_RETRY_MAX_MS,
      DIR_FSYNC_RETRY_MIN_MS * 2 ** Math.min(room._dirSyncTries - 1, 6),
    );
    room._dirSyncRetryAt = now + delay;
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
    // Never capture state from partially indexed rooms (missing tail would masquerade as complete disk state on seal).
    if (!this.persist || this.segmentMaxBytes <= 0 || room.fileCapped || room._indexFailed || room.indexPartial) return;
    room._diskState = this._statePayload(room);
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

  /** Seal the active segment: rename to <room>.<NNNN>.jsonl, append manifest entry, and persist atomically.
   *  Order: fsync active -> rename -> fsync dir -> write manifest (tmp+rename). A crash before the manifest update
   *  simply leaves that segment without cached state so cold open rescans it without losing data. */
  _sealSegment(room) {
    let size = 0;
    try { size = fs.statSync(room.file).size; } catch { return false; }
    if (size <= 0) return false;
    const prevSeg = room.segs[room.segs.length - 1];
    const prevNum = prevSeg ? (typeof prevSeg.segmentNumber === "number" ? prevSeg.segmentNumber : prevSeg.n) : 0;
    const nextSegmentNumber = (Number.isInteger(prevNum) && prevNum >= 0 ? prevNum : room.segs.length) + 1;
    const name = `${room.id}.${String(nextSegmentNumber).padStart(4, "0")}.jsonl`;
    const dest = path.join(room.dir, name);
    const state = !room._diskStateStale && room._diskState ? room._diskState : this._rebuildSegState(room);
    const entry = {
      file: name,
      bytes: size,
      events: room._segLines >= 0 ? room._segLines : this._countLines(room.file),
      firstSeq: room._segFirstSeq || 0,
      lastSeq: room._segLastSeq || state.maxSeq || 0,
      state,
    };
    this._fsyncFile(room.file);
    fs.renameSync(room.file, dest);
    this._fsyncDir(room.dir);
    room.segs.push({ segmentNumber: nextSegmentNumber, n: nextSegmentNumber, name, file: dest, bytes: size });
    room.sealedBytes += size;
    room._manifestEntries[room.segs.length - 1] = entry;
    room._segLines = 0;
    room._segFirstSeq = 0;
    room._segLastSeq = 0;
    this._writeManifest(room);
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
    if (fs.existsSync(room.file) && !this._repairTail(room)) {
      return { ok: false, off: 0, error: new Error("File tail lacks a trailing newline; refusing append to avoid line gluing"), writtenLines: 0, partial: false };
    }
    let fd;
    let off = 0;
    let haveOff = false;
    let written = 0;
    try {
      fd = fs.openSync(room.file, "a+");
      off = fs.fstatSync(fd).size;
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
        let sealed = false;
        try { sealed = this._sealSegment(room); } catch {}
        // If sealing fails (e.g. rename error), prioritize durability by continuing on the active segment.
        fd = fs.openSync(room.file, "a+");
        off = sealed ? 0 : fs.fstatSync(fd).size;
        haveOff = true;
      }
      while (written < data.length) {
        const bytesWritten = fs.writeSync(fd, data, written, data.length - written);
        if (!(bytesWritten > 0)) throw new Error("writeSync wrote 0 bytes");
        written += bytesWritten;
      }
      return { ok: true, off, size: off + data.length, writtenLines: lineCount, partial: false };
    } catch (writeError) {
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
              fd = undefined;
              try { fs.closeSync(curFd); } catch {}
              const rfd = fs.openSync(room.file, "r+");
              try {
                fs.ftruncateSync(rfd, cut);
              } finally {
                fs.closeSync(rfd);
              }
            }
          }
        } catch {
          partial = true;
        }
      }
      return { ok: false, off, error: writeError, writtenLines: complete, partial };
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** Enforce buffer hard cap after write failures: drop oldest entries while never dropping the pinned meta line
   *  (losing meta leaves metaWritten=true and mismatches rev on restart). */
  _trimBuffer(room, drop) {
    let removed = 0;
    while (removed < drop && room.buf.length > 1) {
      const dropIndex = room.buf[0] === room.metaLine ? 1 : 0;
      if (dropIndex >= room.buf.length) break;
      room.buf.splice(dropIndex, 1);
      removed++;
    }
    if (removed) {
      room.dropped = (room.dropped || 0) + removed;
      console.error(`[store] room ${room.id} persistence keeps failing; dropped ${removed} oldest buffered entries (total ${room.dropped})`);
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
    room.metaLine = null;
    room.fileCapped = true;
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
   * process crashes do not lose flushed batches (already in kernel page cache). sync=false is for tests/debug only.
   */
  _flush(room, { sync = true, allowCheckpoint = true } = {}) {
    if (!room.buf.length) return;
    const batchLines = room.buf;
    const data = Buffer.from(batchLines.join("\n") + "\n", "utf8");
    const appendResult = this._appendBatch(room, data, batchLines.length);
    if (appendResult.ok) {
      room.buf = [];
      room.metaLine = null;
      // Record manifest counts and capture disk state (memory now matches disk verbatim).
      this._noteAppended(room, batchLines);
      this._captureDiskState(room);
      // 80% soft warning: check the new on-disk total against the cap.
      this._noteCapWarn(room);
      const fsyncSucceeded = !sync || this._fsyncFile(room.file);
      // Sync directory entry after first successful write to a new file so filename survives power loss.
      // _syncRoomDir keeps dirSynced=false on failure and retries with backoff on later flushes.
      if (fsyncSucceeded && sync && !room.dirSynced) this._syncRoomDir(room);
      if (allowCheckpoint && fsyncSucceeded) this._maybeCheckpoint(room);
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
      const done = room.buf.splice(0, appendResult.writtenLines);
      this._noteAppended(room, done);
      if (room.metaLine && done.includes(room.metaLine)) room.metaLine = null;
    }
    // Enforce buffer hard caps (count + bytes) so sustained disk failures cannot OOM the relay.
    let keep = room.buf.length;
    if (keep > FLUSH_BUF_MAX_COUNT) keep = FLUSH_BUF_MAX_COUNT;
    let bytes = 0;
    for (let bufferIndex = room.buf.length - 1, keptFromTail = 0; bufferIndex >= 0; bufferIndex--, keptFromTail++) {
      bytes += room.buf[bufferIndex].length + 1;
      if (bytes > FLUSH_BUF_MAX_BYTES || keptFromTail + 1 > FLUSH_BUF_MAX_COUNT) { keep = Math.min(keep, keptFromTail); break; }
    }
    if (keep < room.buf.length) this._trimBuffer(room, room.buf.length - keep);
    if (!room.timer) {
      room.timer = setTimeout(() => {
        room.timer = null;
        this._flush(room);
      }, 1000);
      if (room.timer.unref) room.timer.unref();
    }
  },

  // ---------- Generation reset / writes / enc declaration / migration ----------

  /** Reset room storage (called on session switch / branch jump): clear memory and disk, mint new rev, await seed.
   *  Returns false without mutating memory if truncating the old file fails so callers refuse to mix two generations. */
  reset(roomId) {
    // Discard any unopened prewarmed index and cancel in-flight async indexing so stale history cannot return.
    this._dropPrewarmed(roomId);
    this._cancelIndexJob(roomId);
    const room = this.rooms.get(roomId);
    // Remove checkpoint pointer first so an old pointer cannot resurrect this generation even if truncate fails.
    this._removeCheckpointPointer(roomId);
    const dir = this._roomDir(roomId);
    const layout = this._layoutIn(roomId, dir);
    const file = layout.active.file;
    // Clear disk before clearing memory so failures leave both on the same old generation.
    try {
      if (this.persist) {
        // Remove all sealed segments and manifest, and truncate (do not unlink) the active file so a failed removal
        // never lets new seed lines append onto an old branch.
        for (const segment of layout.sealed) fs.unlinkSync(segment.file);
        try { fs.unlinkSync(this._manifestFile(roomId, dir)); } catch {}
        fs.closeSync(fs.openSync(file, "w"));
        // fsync the generation change so power loss cannot restore the previous branch.
        this._fsyncFile(file);
        this._fsyncDir(dir);
      } else if (fs.existsSync(file)) {
        // Non-persistent mode: do not create empty files, but truncate/clean any leftover files on disk.
        fs.truncateSync(file, 0);
        for (const segment of layout.sealed) { try { fs.unlinkSync(segment.file); } catch {} }
        try { fs.unlinkSync(this._manifestFile(roomId, dir)); } catch {}
      }
    } catch (resetError) {
      console.error("[store] room reset failed (old file may remain; refusing seed):", roomId, resetError.message);
      if (room) room.resetFailed = true;
      return false;
    }
    if (room) {
      if (room.timer) { clearTimeout(room.timer); room.timer = null; }
      room.buf = [];
      room.metaLine = null;
      room.dropped = 0;
      room.seq = 0;
      room.recent = [];
      room.recentBytes = 0;
      room.superseded = new Set();
      room.pendingRemotes = [];
      room.toolMetas = new Map();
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
      room.resetFailed = false;
      // New (or freshly truncated) file: re-sync directory entry (retries with backoff on failure).
      room.dirSynced = false;
      room._dirSyncRetryAt = 0;
      room._dirSyncTries = 0;
      room.fileCapped = false;
      room._capWarned = false;
      room.capWarned = false;
      room.indexPartial = false;
      room._indexFailed = false;
      room._indexing = false;
      room._indexJob = null;
      room._journal = null; // Queued operations belong to the previous generation; discard on reset
      // Clear segmentation state: sealed segments were removed, so the new generation grows fresh.
      room.segs = [];
      room.sealedBytes = 0;
      room._manifestEntries = [];
      room._segLines = 0;
      room._segFirstSeq = 0;
      room._segLastSeq = 0;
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
        this._pushEnvelope(room, event.message);
      } else {
        this._pushMsg(room, event.message);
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
    if (event.type === "remote_message_failed") {
      this.markRemoteFailed(roomId, typeof event.text === "string" ? event.text : null, event.cid, event.enc === 1 ? event.h : null);
    }
    return 0;
  },

  /** Declare (or replace) a room's enc meta (design section 5: the meta record
   *  gains enc/ackFp/rckWrap). Takes effect in memory immediately; on disk it
   *  rides the generation's next meta line — appended right away when the
   *  current generation already has one (the scanner honors the latest meta
   *  line), otherwise the first write of the generation carries it. rckWrap is
   *  stored verbatim and never parsed or logged (opaque to the relay).
   *  Phase 4 gate B (ACK-rotation design section 1.2): an ackFp TRANSITION
   *  through this declaration path is refused — the stored wrap is the
   *  room's only key pointer, and re-pointing it at another ACK orphans
   *  the room's whole encrypted history. Legitimate transitions never come
   *  through here: migration assigns metaExtra itself inside migrateRoom,
   *  and the future room_key_rewrap channel must land its own store entry
   *  point rather than weaken this guard. A stored meta without an ackFp
   *  (the _markEncUnknown safety net) may still be completed by a
   *  declaration, and same-ackFp re-declarations keep working as before. */
  setEncMeta(roomId, declaration) {
    const cleaned = cleanEncMeta(declaration);
    if (!cleaned) return false;
    const room = this._room(roomId, { create: true });
    if (!room) return false;
    const stored = encMetaOf(room.metaExtra);
    if (stored && stored.ackFp && stored.ackFp !== cleaned.ackFp) {
      console.warn(`[store] refused enc meta ackFp transition (gate B): room=${roomId} ${stored.ackFp} -> ${cleaned.ackFp}`);
      return false;
    }
    room.metaExtra = { ...(room.metaExtra || {}), ...cleaned };
    this._encProbeCache.delete(roomId);
    if (stored && stored.ackFp === cleaned.ackFp && stored.rckWrap === cleaned.rckWrap) return true;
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
   *  is verified BEFORE anything on disk changes: it is counted and anchored in
   *  memory and compared with the declared trailer {msgCount, lastHash} (the
   *  last record's h). Only on a match — and only with no other live writer —
   *  is the plaintext generation destroyed (reset: active file truncated,
   *  sealed segments, manifest and checkpoint removed) and replaced by the
   *  encrypted generation carrying the enc meta. On any mismatch both
   *  generations survive untouched and the device may retry. */
  migrateRoom(roomId, messages, trailer, meta, { hasLiveWriter = false } = {}) {
    const fail = (reason, extra) => ({ ok: false, reason, ...(extra || {}) });
    const room = this._room(roomId, { create: true });
    if (!room) return fail("bad_room");
    if (room._indexing) return fail("indexing");
    if (hasLiveWriter) return fail("live_writer");
    const cleaned = cleanEncMeta(meta);
    if (!cleaned) return fail("bad_enc_meta");
    if (!trailer || !Number.isInteger(trailer.msgCount) || trailer.msgCount < 0 ||
        typeof trailer.lastHash !== "string" || !trailer.lastHash) {
      return fail("bad_trailer");
    }
    const raw = Array.isArray(messages) ? messages : [];
    const candidates = raw.filter((message) => message && typeof message.role === "string" && message.role !== "system");
    if (!candidates.length || candidates.some((message) => !isEnvelope(message))) return fail("not_envelopes");
    const lastHash = candidates[candidates.length - 1].h;
    if (candidates.length !== trailer.msgCount || lastHash !== trailer.lastHash) {
      return fail("trailer_mismatch", { landed: { msgCount: candidates.length, lastHash } });
    }
    if (!this.reset(roomId)) return fail("reset_failed");
    // reset() deliberately keeps metaExtra (the enc inheritance rule); replace
    // it wholesale with the migration's declared meta before seeding, so the
    // new generation's meta line carries exactly this declaration.
    room.metaExtra = { ...cleaned };
    this._encProbeCache.delete(roomId);
    this._seedAll(room, candidates, false);
    return { ok: true, msgCount: candidates.length, lastHash };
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
      dropped: room.dropped || 0,
      // Cap state (persist + cap enabled only; both latches live on the room).
      fileCapped: !!room.fileCapped,
      fileWarned: !!room.capWarned,
      indexFailed: !!(room._indexFailed || room.indexPartial),
      // Async indexing in flight (R-4): anchor fields are placeholders until indexing settles.
      indexing: !!room._indexing,
    };
  },

  /** Hashes of the latest max messages (oldest -> newest) for extension alignment.
   *  Falls back to reverse disk scan when checkpoint hot cache holds fewer than max items. */
  _tailHashes(room, max = 8) {
    const wanted = Math.max(0, max);
    const newestFirst = [];
    for (let entryIndex = room.recent.length - 1; entryIndex >= 0 && newestFirst.length < wanted; entryIndex--) {
      const cacheEntry = room.recent[entryIndex];
      if (!cacheEntry || cacheEntry.k !== "msg") continue;
      if (typeof cacheEntry.h === "string") {
        newestFirst.push(cacheEntry.h);
        continue;
      }
      try {
        newestFirst.push(hashOf(JSON.parse(cacheEntry.json)));
      } catch {
        return [];
      }
    }
    if (newestFirst.length < wanted && this.persist) {
      let before = room.recent.length ? room.recent[0].seq : Number.MAX_SAFE_INTEGER;
      let budget = 8 * 1024 * 1024; // Cap fallback reverse reads at 8MB even if appendMessages asks for a large tail
      while (newestFirst.length < wanted && budget > 0) {
        const want = Math.max((wanted - newestFirst.length) * 8, 64);
        const disk = this._scanBackSegs(room, before, want, budget, 0);
        if (!disk.records.length) break;
        for (const record of disk.records) {
          if (record.k !== "msg") continue;
          newestFirst.push(record.enc === 1 && typeof record.h === "string" ? record.h : hashOf(record.m));
          if (newestFirst.length >= wanted) break;
        }
        budget -= disk.scanned || 0;
        if (budget <= 0) break; // 8MB budget exhausted
        const oldest = disk.records[disk.records.length - 1].seq;
        if (oldest >= before) break;
        before = oldest;
      }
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
    this._flush(room, { sync: true });
  },

  /** Synchronize the mirror with an extension snapshot (full mirror of local current branch):
   *   - Empty store -> seed
   *   - Continuation (head/tail anchors match) -> append only new messages after index N
   *   - Head-truncated snapshot -> locate hot-cache tail window in snapshot and append following items;
   *     if full tail misses, accept memory-suffix == snapshot-prefix (subject to minimum overlap + timestamp anchor)
   *   - Otherwise (branch jump / switched session) -> reset and reseed (never merge!)
   *  Returns {seeded, merged, reset, baseSeq, items} where items are appended JSON strings for incremental broadcast. */
  seedOrMerge(roomId, messages, { truncated = false } = {}) {
    const none = { seeded: 0, merged: 0, reset: false, baseSeq: 0, items: [] };
    if (!Array.isArray(messages) || !messages.length) return none;
    const room = this._room(roomId, { create: true });
    if (!room) return none;
    // Indexing in flight: anchors do not exist yet, so queue the full seed for replay once indexing completes.
    if (this._journalIfIndexing(room, { op: "seed", messages, truncated })) return none;
    const incoming = messages.filter((message) => message && typeof message.role === "string" && message.role !== "system");
    if (!incoming.length) return none;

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
      // Snapshot is head-truncated, so positions shifted; align via hot-cache msg tail window (skip remote entries).
      // Never match on the last hash alone because custom/summary hashes omit timestamps and collide easily.
      const tail = [];
      for (const cacheEntry of room.recent) {
        if (cacheEntry.k !== "msg") continue;
        if (typeof cacheEntry.h === "string") { tail.push(cacheEntry.h); continue; }
        try { tail.push(hashOf(JSON.parse(cacheEntry.json))); } catch { tail.length = 0; break; }
      }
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
            } else {
              console.warn(
                `[store] room ${roomId} truncated snapshot fallback overlap insufficient (${overlap} item(s), ` +
                  `timestampAnchor=${pinned ? "yes" : "no"}): resetting and reseeding`,
              );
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
      if (truncated) console.warn(`[store] room ${roomId} truncated snapshot could not align tail anchor: resetting and reseeding`);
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
    // Refuse appends after a failed reset so the extension switches to a full seed (which retries reset first).
    if (room.resetFailed) return { ok: false, reason: "reset_failed" };
    // Indexing in flight: queue for replay against real anchors without triggering a spurious full snapshot.
    if (this._journalIfIndexing(room, { op: "append", base, messages })) {
      return { ok: true, seeded: 0, merged: 0, reset: false, baseSeq: 0, items: [] };
    }
    const count = Number(base && base.count);
    const hash = base && base.hash ? String(base.hash) : null;
    const incoming = (Array.isArray(messages) ? messages : []).filter((message) => message && typeof message.role === "string" && message.role !== "system");
    const fail = () => ({ ok: false, reason: `anchor mismatch (relay ${room.msgCount}/${room.lastMsgHash}, extension ${count}/${hash})` });
    if (!Number.isInteger(count) || count < 0 || count > room.msgCount) return fail();
    if (count === room.msgCount) {
      if (count > 0 && hash !== room.lastMsgHash) return fail();
      return { ok: true, ...this._appendFrom(room, incoming, 0) };
    }
    const landedSinceAsk = room.msgCount - count;
    if (incoming.length < landedSinceAsk) return fail();
    // Verify the entire k-message overlap, not just the last hash (avoids colliding custom entries).
    const tail = this._tailHashes(room, landedSinceAsk);
    if (tail.length !== landedSinceAsk) return fail();
    for (let tailIndex = 0; tailIndex < landedSinceAsk; tailIndex++) if (anchorOf(incoming[tailIndex]) !== tail[tailIndex]) return fail();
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
  _dropRemote(room, pendingIndex) {
    const sequenceNumber = room.pendingRemotes[pendingIndex].seq;
    room.pendingRemotes.splice(pendingIndex, 1);
    if (room.superseded.has(sequenceNumber)) return true;
    room.superseded.add(sequenceNumber);
    this._trimSuperseded(room);
    this._writeLine(room, JSON.stringify({ k: "drop", seq: 0, ref: sequenceNumber }));
    return true;
  },

  /** Supersede a remote echo with pi's user message (FIFO on duplicate text so queued copies remain). */
  _supersedeRemote(room, text) {
    const pendingIndex = room.pendingRemotes.findIndex((pendingRemote) => typeof pendingRemote.text === "string" && remoteEchoMatches(pendingRemote.text, text));
    return pendingIndex >= 0 ? this._dropRemote(room, pendingIndex) : false;
  },

  /** Enc rooms (live path): same FIFO supersede as _supersedeRemote, keyed on h. */
  _supersedeRemoteByH(room, contentHash) {
    const pendingIndex = room.pendingRemotes.findIndex((pendingRemote) => pendingRemote.enc === 1 && pendingRemote.h === contentHash);
    return pendingIndex >= 0 ? this._dropRemote(room, pendingIndex) : false;
  },

  /**
   * Remote injection failed: remove its echo from replay so resubscribing does not make it look delivered.
   * When cid is provided, match strictly by cid; legacy extensions without cid fall back to latest matching text.
   */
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

  drop(roomId) {
    const room = this.rooms.get(roomId);
    if (room) {
      if (room.timer) { clearTimeout(room.timer); room.timer = null; }
      this.rooms.delete(roomId);
    }
    this._dropPrewarmed(roomId);
    this._cancelIndexJob(roomId); // Cancel in-flight indexing so completion never re-registers a dropped room in _prewarmed
    this._removeCheckpointPointer(roomId);
    // Delete the entire room: active segment + all sealed segments + manifest (for purge / retention sweep).
    const dir = this._roomDir(roomId);
    const layout = this._layoutIn(roomId, dir);
    let removed = false;
    try { fs.unlinkSync(layout.active.file); removed = true; } catch {}
    for (const segment of layout.sealed) {
      try { fs.unlinkSync(segment.file); removed = true; } catch {}
    }
    try { fs.unlinkSync(this._manifestFile(roomId, dir)); removed = true; } catch {}
    this._roomDirs.delete(roomId);
    this._encProbeCache.delete(roomId);
    this._capProbeCache.delete(roomId);
    // Sync directory entry after deletion so dropped files do not resurrect on power loss.
    if (removed) this._fsyncDir(dir);
  },

  /** Whether any room file (segment or manifest) still exists on disk (used by purge to verify drop()). */
  roomFileExists(roomId) {
    if (!safeRoomId(roomId)) return false;
    const layout = this._layoutIn(roomId, this._roomDir(roomId));
    return layout.exists || layout.hasMeta;
  },

  flushAll({ sync = true } = {}) {
    for (const room of this.rooms.values()) this._flush(room, { sync });
  },

  /** Memory eviction: flush and drop rooms idle beyond maxIdleMs when keep(id) is false (files remain on disk). */
  evictIdle(maxIdleMs, keep = () => false) {
    const cutoff = Date.now() - maxIdleMs;
    let evicted = 0;
    for (const [roomId, room] of this.rooms) {
      if (room.lastActivity > cutoff || keep(roomId)) continue;
      if (room._indexing) continue; // Keep placeholder alive while async indexing is in flight
      this._flush(room, { sync: true });
      if (room.buf.length) continue; // Never evict rooms with unflushed buffers (sole remaining copy)
      if (room.timer) { clearTimeout(room.timer); room.timer = null; }
      this.rooms.delete(roomId);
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
    this._flush(room);
    // Never trust incremental baseSeq while indexing is partial or in flight (R-4); always deliver full + truncated.
    const indexPartial = !!(room._indexFailed || room.indexPartial);
    const indexing = !!room._indexing;
    const encFields = this._snapEncFields(room);
    const capFields = this._snapCapFields(room);
    if (!indexPartial && !indexing && since && since.rev === room.rev && Number.isInteger(since.seq) && since.seq >= 0 && since.seq <= room.seq) {
      const delta = this._collect(room, { after: since.seq, limit, maxBytes });
      if (!delta.truncated) return { rev: room.rev, seq: room.seq, truncated: false, delta: true, baseSeq: since.seq, items: delta.items, ...(encFields || {}), ...(capFields || {}) };
      // Delta exceeded safety caps (offline too long): fall back to full snapshot.
    }
    const full = this._collect(room, { after: 0, limit, maxBytes });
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
    if (!this.persist || this.maxRoomFileBytes <= 0) return null;
    const out = {};
    if (room.fileCapped) out.fileCapped = true;
    if (room.capWarned) out.fileWarned = true;
    if (room.dropped > 0) out.dropped = room.dropped;
    return Object.keys(out).length ? out : null;
  },

  /** Collect deliverable records with seq > after (oldest -> newest): hot cache first, then reverse disk scan. */
  _collect(room, { after, limit, maxBytes }) {
    const picked = []; // newest -> oldest
    let bytes = 0;
    let truncated = false;
    // Track distinct seq numbers for gap detection so duplicate records never mask a missing seq.
    const covered = new Set();
    const cache = room.recent;
    let cacheIndex = cache.length - 1;
    for (; cacheIndex >= 0; cacheIndex--) {
      const cacheEntry = cache[cacheIndex];
      if (cacheEntry.seq <= after) break;
      covered.add(cacheEntry.seq);
      if (!this._deliverable(room, cacheEntry)) continue;
      if (picked.length >= limit || bytes + cacheEntry.json.length > maxBytes) { truncated = true; break; }
      picked.push(cacheEntry.json);
      bytes += cacheEntry.json.length + 1;
    }
    const needDisk = this.persist && !truncated && cacheIndex < 0 && (cache.length ? cache[0].seq : room.seq + 1) > after + 1;
    if (needDisk) {
      const before = cache.length ? cache[0].seq : Number.MAX_SAFE_INTEGER;
      const disk = this._scanBackSegs(room, before, Math.max(limit - picked.length, 0), Math.max(maxBytes - bytes, 0), after);
      for (const record of disk.records) {
        covered.add(record.seq);
        if (record.k === "remote" && room.superseded.has(record.seq)) continue;
        if (record.k !== "msg" && record.k !== "remote") continue;
        if (record.k === "msg" && record.m && record.m.role === "system") continue;
        const json = this._entryFromRecord(record, record._line).json;
        if (picked.length >= limit || bytes + json.length > maxBytes) { truncated = true; break; }
        picked.push(json);
        bytes += json.length + 1;
      }
      if (disk.hasMore || disk.more) truncated = true;
    }
    // Fallback: fewer distinct seqs than the span length indicates a gap; report truncated so the UI knows.
    if (!truncated && covered.size < room.seq - after) truncated = true;
    picked.reverse();
    return { items: picked, truncated };
  },

  /** Legacy helper: returns parsed messages (for tests/debug; relay hot path uses snapshot()). */
  recent(roomId, limit = 10000) {
    const snapshot = this.snapshot(roomId, { limit });
    if (!snapshot) return { messages: [], truncated: false };
    return { messages: JSON.parse("[" + snapshot.items.join(",") + "]"), truncated: snapshot.truncated };
  },
};

module.exports = writeMethods;
