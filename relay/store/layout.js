"use strict";
/**
 * relay/store/layout.js — Room directory layout, locator, grouped-dir migration,
 * manifest persistence, base probing, and cold-room metadata probes.
 *
 * Methods exported here are installed onto `RoomStore.prototype` by `relay/store.js`.
 */
const { replacementTarget, verifyTarget } = require("./active-file");
const { stamp, sameVersion, fileStamp } = require("./pressure");
const { reserved } = require("./migration");
const { boundManifest, MAX_MANIFEST_READ } = require("./recovery");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");
const {
  UNCLASSIFIED_SEG,
  FIRST_BATCH_FILE,
  MIGRATION_PAGE_FILE,
  MIGRATION_ARTIFACT,
  MANIFEST_VERSION,
  CKPT_TMP_RE,
  CKPT_TMP_MAX_AGE_MS,
  ROOM_FILE_WARN_RATIO,
  safeRoomId,
  encodeCwdSegment,
  deviceSegment,
  escapeRegExp,
  encMetaOf,
} = require("./codec");

// A migration has one commit point: replacing <room>.jsonl with the staged
// file. Before that rename, the old active file is untouched and its sidecars
// can be restored. Afterwards, only the retired sidecars need cleanup.
// "!" cannot occur in a room id. No temporary name ends in .jsonl.

function roomFiles(dir, { strict = false, roomId } = {}) {
  let names;
  try { names = fs.readdirSync(dir); } catch (error) {
    if (strict) throw error; // Never publish over a directory we could not enumerate.
    return [];
  }
  // A blocked rollback in one room must not block all other rooms in the same directory.
  const prefix = roomId ? `.migrate!${roomId}!` : ".migrate!";
  // A first batch is committed only by its rename. A surviving staging
  // file was never visible to any reader. Do not replay those bytes.
  const artifacts = [];
  for (const name of names) {
    if (name.startsWith(prefix)) artifacts.push(name);
    if (name.startsWith(".incoming!")) {
      const id = MIGRATION_PAGE_FILE.exec(name)?.[1];
      const file = path.join(dir, name);
      if (id && (!roomId || id === roomId) && !reserved(file)) {
        try { if (fileStamp(file)) fs.unlinkSync(file); } catch {}
      }
      continue;
    }
    if (!name.startsWith(".append!")) continue;
    const id = FIRST_BATCH_FILE.exec(name)?.[1];
    if (id && (!roomId || roomId === id)) {
      try { fs.unlinkSync(path.join(dir, name)); } catch {}
    }
  }
  if (!artifacts.length) return names;
  const pending = new Set(names);
  for (const name of artifacts) {
    const match = MIGRATION_ARTIFACT.exec(name);
    if (!match || match[3] === "new") continue;
    const [, id, rev, suffix] = match;
    const backup = path.join(dir, name);
    if (pending.has(`.migrate!${id}!${rev}!new.tmp`)) {
      const original = `${id}.${suffix}`;
      if (pending.has(original)) throw new Error(`Conflicting migration backup for ${original}`);
      fs.renameSync(backup, path.join(dir, original));
      pending.add(original);
    } else {
      try { fs.unlinkSync(backup); } catch (error) {
        console.warn("[store] retired migration file cleanup deferred:", id, error.message);
      }
    }
  }
  // Keep the staged file until every sidecar is back, even during recovery.
  for (const name of artifacts) {
    if (MIGRATION_ARTIFACT.exec(name)?.[3] === "new") fs.unlinkSync(path.join(dir, name));
  }
  return fs.readdirSync(dir);
}

// An external restore may introduce a segment even when every previously
// known inode is unchanged. Never retire such a file as part of a branch
// swap. Check once before staging and once at the commit boundary.
function checkSegments(names, sidecar, target, retired = false) {
  if (!target) return;
  const expected = new Set(retired ? [] : target.parts.map(part => path.basename(part.file)));
  const changed = () => {
    const error = new Error("The set of transcript segments changed.");
    error.code = "TRANSCRIPT_CHANGED";
    throw error;
  };
  for (const name of names) {
    if (!name.endsWith(".jsonl") || !sidecar.test(name)) continue;
    if (!expected.delete(name)) changed();
  }
  if (expected.size) changed();
}

const layoutMethods = {
  _file(roomId) {
    return path.join(this._roomDir(roomId), `${roomId}.jsonl`);
  },

  _ckptFile(roomId, dir) {
    return path.join(dir || this._roomDir(roomId), `${roomId}.ckpt.json`);
  },

  _manifestFile(roomId, dir) {
    return path.join(dir || this._roomDir(roomId), `${roomId}.index.json`);
  },

  /** Wire the room locator (called by Rooms.bindStore): id -> {deviceId, cwd} | null.
   *  Triggers one idempotent migration of legacy flat files (logs a warning on failure and keeps flat files readable). */
  setLocator(fn) {
    this._locator = typeof fn === "function" ? fn : null;
    if (this._locator) {
      try {
        this._migrateFlatRooms();
      } catch (migrationError) {
        console.warn("[store] legacy flat room migration failed (keeping flat layout, will retry on next bind):", migrationError.message);
      }
    }
  },

  _locate(roomId) {
    if (!this._locator) return null;
    try {
      const location = this._locator(roomId);
      return location && (location.deviceId || location.cwd) ? location : null;
    } catch {
      return null;
    }
  },

  /** Location -> grouped directory. Missing levels use UNCLASSIFIED_SEG so the two-level hierarchy stays uniform. */
  _groupedDir(location) {
    const deviceSegmentName = location && location.deviceId ? deviceSegment(location.deviceId) : UNCLASSIFIED_SEG;
    const workspaceSegmentName = location && location.cwd ? encodeCwdSegment(location.cwd) || UNCLASSIFIED_SEG : UNCLASSIFIED_SEG;
    return path.join(this.dir, deviceSegmentName, workspaceSegmentName);
  },

  // Human-readable Pi folder names are lossy (/a/b and /a-b collide).
  // A v5 transcript lives in a directory derived from the confirmed
  // account, device and exact native workspace. No new lookup table or
  // write before the first message is needed. Do not infer provenance
  // for a legacy file from a matching session id.
  _ownedDir(target) {
    const key = JSON.stringify([target.accountId, target.deviceId, target.platform, target.project]);
    const tag = crypto.createHash("sha256").update(key).digest("hex");
    return path.join(this.dir, deviceSegment(target.deviceId), "v5-" + tag);
  },

  /** Check a cold subscription without displacing or warming another copy. */
  hasTranscript(roomId, target) {
    if (!safeRoomId(roomId)) return false;
    const dir = this._ownedDir(target);
    if (this.rooms.get(roomId)?.dir === dir) return true;
    return this.persist && this._layoutIn(roomId, dir).exists;
  },

  // Call before exposing any anchor, message, encryption hint or room
  // subscription. A previous in-memory writer can never donate state to
  // the next owner. Finish pending writes before a caller can try again.
  bindTranscript(roomId, target, { allowLegacy = false, replace = false } = {}) {
    if (!safeRoomId(roomId)) return false;
    let dir = this._ownedDir(target);
    const previous = this.rooms.get(roomId);
    if (previous?.dir === dir) return true;
    if (allowLegacy && this.persist && !this._layoutIn(roomId, dir).exists) {
      const old = this._groupedDir(target);
      if (this._layoutIn(roomId, old).exists) dir = old;
    }
    if (previous?.dir === dir) return true;
    if (previous) {
      if (!replace || !this.persist || previous._indexing) return false;
      this._flush(previous, { sync: true });
      if (this.hasPendingWrites(roomId) || previous._unsynced ||
          (previous.recentBytes && !this._layoutIn(roomId, previous.dir).exists)) return false;
      if (previous.timer) clearTimeout(previous.timer);
      this.rooms.delete(roomId);
    }
    if (this._prewarmed.get(roomId)?.room.dir !== dir) this._dropPrewarmed(roomId);
    if (this._indexJobs.get(roomId)?.layout.dir !== dir) this._cancelIndexJob(roomId);
    this._encProbeCache.delete(roomId);
    this._capProbeCache.delete(roomId);
    this._roomDirs.set(roomId, dir);
    return true;
  },

  /** List all segment files for a room in dir (sealed segments sorted by number) plus metadata presence.
   *  Stats only, never reads contents; shared by cold open, prewarm, and migration. */
  _layoutIn(roomId, dir) {
    const layout = {
      dir,
      sealed: [],        // [{segmentNumber, name, file, bytes}], ascending segment number
      sealedBytes: 0,
      active: { file: path.join(dir, `${roomId}.jsonl`), size: 0, exists: false, ino: null, mtimeMs: null, stamp: null },
      total: 0,
      exists: false,     // has an active segment or at least one sealed segment
      hasMeta: false,    // has checkpoint pointer or manifest (still locates the room if data files were removed)
    };
    const names = roomFiles(dir, { roomId });
    const segmentNameRe = new RegExp(`^${escapeRegExp(roomId)}\\.(\\d{4})\\.jsonl$`);
    const found = [];
    for (const name of names) {
      const match = segmentNameRe.exec(name);
      if (match) found.push({ segmentNumber: Number(match[1]), name });
      else if (name === `${roomId}.ckpt.json` || name === `${roomId}.index.json`) layout.hasMeta = true;
    }
    found.sort((left, right) => left.segmentNumber - right.segmentNumber);
    for (const sealedSegment of found) {
      const file = path.join(dir, sealedSegment.name);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      const size = stat.size;
      layout.sealed.push({ segmentNumber: sealedSegment.segmentNumber, name: sealedSegment.name, file, bytes: size, stamp: stamp(stat) });
      layout.sealedBytes += size;
    }
    try {
      const activeStat = fs.statSync(layout.active.file);
      layout.active.size = activeStat.size;
      layout.active.exists = true;
      layout.active.stamp = stamp(activeStat);
      layout.active.ino = activeStat.ino;
      layout.active.mtimeMs = activeStat.mtimeMs;
    } catch {}
    layout.total = layout.sealedBytes + layout.active.size;
    layout.exists = layout.active.exists || layout.sealed.length > 0;
    return layout;
  },

  /** Find a room's current directory across the data dir: check two-level grouped dirs first, then flat root. Returns null if missing. */
  _findRoomDir(roomId) {
    let deviceSegmentEntries;
    try {
      deviceSegmentEntries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const deviceSegmentEntry of deviceSegmentEntries) {
      if (!deviceSegmentEntry.isDirectory()) continue;
      const deviceSegmentDir = path.join(this.dir, deviceSegmentEntry.name);
      let workspaceEntries;
      try {
        workspaceEntries = fs.readdirSync(deviceSegmentDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const workspaceEntry of workspaceEntries) {
        if (!workspaceEntry.isDirectory()) continue;
        const dir = path.join(deviceSegmentDir, workspaceEntry.name);
        const layout = this._layoutIn(roomId, dir);
        if (layout.exists || layout.hasMeta) return dir;
      }
    }
    const flat = this._layoutIn(roomId, this.dir);
    if (flat.exists || flat.hasMeta) return this.dir;
    return null;
  },

  /** Pinned room directory: prefer locator's grouped dir if files already exist there; otherwise search disk
   *  (legacy rooms stay stable in place); if absent and creating, use locator's grouped dir (or flat when unset).
   *  When absent and not creating, return this.dir without pinning so a future appearance resolves cleanly. */
  _roomDir(roomId, { create = false } = {}) {
    const cached = this._roomDirs.get(roomId);
    if (cached) return cached;
    let dir = null;
    const location = this._locate(roomId);
    if (location) {
      const grouped = this._groupedDir(location);
      if (this._layoutIn(roomId, grouped).exists) dir = grouped;
    }
    if (!dir) dir = this._findRoomDir(roomId);
    if (!dir && create) dir = this._locator ? this._groupedDir(location) : this.dir;
    if (!dir) return this.dir;
    this._roomDirs.set(roomId, dir);
    return dir;
  },

  _ensureRoomDir(dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {}
  },

  _restoreMigration(room) {
    roomFiles(room.dir, { strict: true, roomId: room.id });
    this._fsyncDir(room.dir);
    room._rollbackPending = false;
  },

  /** Publish a complete replacement in one atomic rename. A migration is
   *  one batch, so even an oversized segment seals on the next append.
   *  Reuse the same rollback procedure after I/O failure and on cold open. */
  _publishMigration(room, data, candidate = null) {
    const { id, rev, dir, file } = room;
    const prefix = path.join(dir, `.migrate!${id}!${rev}!`);
    const staged = prefix + "new.tmp";
    const sidecar = new RegExp(`^${escapeRegExp(id)}\\.(\\d{4}\\.jsonl|index\\.json|ckpt\\.json)$`);
    const names = roomFiles(dir, { strict: true, roomId: id });
    const previous = this.rooms.get(id) || this._prewarmed.get(id)?.room || room;
    previous._rollbackPending = false;
    room._replaceTarget = replacementTarget(previous, this._indexJobs.get(id)?.layout);
    verifyTarget(room._replaceTarget, true);
    checkSegments(names, sidecar, room._replaceTarget);
    if (names.includes(path.basename(file))) fs.accessSync(file, fs.constants.W_OK);
    // A prepared page stream already has the complete JSONL framing.
    // Transfer ownership to the existing rollback protocol without copying
    // the full history into memory a second time.
    if (candidate) {
      if (candidate.next !== room || !sameVersion(candidate.stamp, fileStamp(candidate.file)) ||
          candidate.stamp.size !== candidate.bytes || fs.existsSync(staged)) {
        throw new Error("The staged migration changed.");
      }
      fs.renameSync(candidate.file, staged);
    } else fs.closeSync(fs.openSync(staged, "wx", 0o600));
    try {
      if (candidate) {
        const current = fileStamp(staged);
        if (!current || current.dev !== candidate.stamp.dev || current.ino !== candidate.stamp.ino ||
            current.size !== candidate.bytes) throw new Error("The staged migration changed.");
      } else if (data.length) {
        const result = this._appendBatch({ ...room, file: staged, _fileStamp: null }, data, room.buf.length);
        if (!result.ok) throw result.error || new Error("Failed to stage transcript");
      }
      if (!this._fsyncFile(staged)) throw new Error("failed to sync staged transcript");
      this._fsyncDir(dir, { strict: true });
      verifyTarget(room._replaceTarget, true);
      const beforeCommit = room._replaceTarget ? fs.readdirSync(dir) : names;
      checkSegments(beforeCommit, sidecar, room._replaceTarget);
      for (const name of beforeCommit) {
        const match = sidecar.exec(name);
        if (match) fs.renameSync(path.join(dir, name), prefix + match[1] + ".tmp");
      }
      this._fsyncDir(dir, { strict: true });
      verifyTarget(room._replaceTarget);
      if (room._replaceTarget) checkSegments(fs.readdirSync(dir), sidecar, room._replaceTarget, true);
      fs.renameSync(staged, file);
      room._replaceTarget = null;
    } catch (error) {
      // Do not seal a new segment or publish a checkpoint over a partial
      // rollback. If restoration also fails, the next flush retries it first.
      previous._rollbackPending = true;
      this._restoreMigration(previous);
      throw error;
    }
    this._syncRoomDir(room, { force: true });
    // After commit, failure to remove a retired file cannot undo the rename.
    try { roomFiles(dir, { roomId: id }); } catch (error) {
      console.warn("[store] migration cleanup deferred until next open:", id, error.message);
    }
  },

  /** One-time migration from flat to grouped layout (runs when locator is bound): groups flat artifacts by room
   *  (active/sealed segments, checkpoint pointer, manifest) and renames each into the target directory (or UNCLASSIFIED_SEG).
   *  Idempotent and crash-reentrant: if destination exists, keep it, warn, and skip; skip rooms already in memory/indexing. */
  _migrateFlatRooms() {
    if (this._migrationDone) return;
    this._migrationDone = true;
    if (!this.persist) return;
    const names = roomFiles(this.dir);
    const byRoom = new Map();
    const sealedSegmentRe = /^(.+)\.(\d{4})\.jsonl$/;
    for (const name of names) {
      let roomId = null;
      if (name.endsWith(".jsonl")) {
        const match = sealedSegmentRe.exec(name);
        roomId = match ? match[1] : name.slice(0, -".jsonl".length);
      } else if (name.endsWith(".ckpt.json")) roomId = name.slice(0, -".ckpt.json".length);
      else if (name.endsWith(".index.json")) roomId = name.slice(0, -".index.json".length);
      if (!roomId || !safeRoomId(roomId)) continue;
      if (!byRoom.has(roomId)) byRoom.set(roomId, []);
      byRoom.get(roomId).push(name);
    }
    let moved = 0;
    for (const [roomId, files] of byRoom) {
      if (this.rooms.has(roomId) || this._indexJobs.has(roomId)) continue;
      const destDir = this._groupedDir(this._locate(roomId));
      this._ensureRoomDir(destDir);
      let roomMoved = false;
      for (const name of files) {
        const src = path.join(this.dir, name);
        const dst = path.join(destDir, name);
        try {
          if (fs.existsSync(dst)) {
            console.warn(`[store] migration skipped (destination already exists, keeping existing file): ${name}`);
            continue;
          }
          fs.renameSync(src, dst);
          roomMoved = true;
          moved++;
        } catch (renameError) {
          console.warn("[store] failed to migrate room file (leaving in place):", roomId, name, renameError.message);
        }
      }
      if (roomMoved) {
        this._roomDirs.set(roomId, destDir);
        this._fsyncDir(destDir);
      }
    }
    if (moved) {
      this._fsyncDir(this.dir);
      console.warn(`[store] legacy room migration complete: moved ${moved} file(s) into device/workspace directories`);
    }
  },

  /** Cheap candidate discovery. Looking up every individual room through
   * _roomDir would repeatedly enumerate all project directories, and
   * would pin paths for small sessions that are never actually opened. */
  async _prewarmCandidates() {
    const dirs = [{ dir: this.dir, level: 0 }];
    const rows = new Map();
    let work = 0;
    for (const { dir, level } of dirs) {
      if (this._closing) return [];
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch { continue; }
      for (const entry of entries) {
        if (++work >= 128) {
          work = 0;
          await new Promise(resolve => setImmediate(resolve));
          if (this._closing) return [];
        }
        if (level < 2 && entry.isDirectory()) {
          dirs.push({ dir: path.join(dir, entry.name), level: level + 1 });
          continue;
        }
        if (level === 1 || !entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        const id = entry.name.slice(0, -6).replace(/\.\d{4}$/, "");
        if (!safeRoomId(id)) continue;
        let stat;
        try { stat = fs.statSync(path.join(dir, entry.name)); } catch { continue; }
        let row = rows.get(id);
        if (!row) {
          row = { id, dir, size: 0, mtimeMs: 0 };
          rows.set(id, row);
        }
        // Preserve the regular locator's precedence for ambiguous layouts.
        if (row.dir !== dir) row.dir = null;
        row.size += stat.size;
        row.mtimeMs = Math.max(row.mtimeMs, stat.mtimeMs);
      }
    }
    return [...rows.values()].filter(row => row.size >= this.prewarmMinBytes)
      .sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
  },

  /** A prewarmed or in-flight scan belongs to one version of every segment.
   * Replacing a sealed file need not change the overall size or the active file. */
  _sameTranscript(layout, other) {
    return !!other && layout.dir === other.dir &&
      layout.active.exists === other.active.exists &&
      (!layout.active.exists || sameVersion(layout.active.stamp, other.active.stamp)) &&
      layout.sealed.length === other.sealed.length &&
      layout.sealed.every((part, i) => part.name === other.sealed[i].name &&
        sameVersion(part.stamp, other.sealed[i].stamp));
  },

  /** Segment sequence for a room (virtual byte stream): sealed segments first, active segment last.
   *  Callers in the async index loop may pass a freshly statted activeSize. */
  _segRanges(room, activeSize = null) {
    const out = room.segs.map((sealedSegment, segmentIndex) => ({ file: sealedSegment.file, bytes: sealedSegment.bytes, stamp: sealedSegment.stamp, sealed: true, idx: segmentIndex }));
    let size = activeSize;
    if (size == null) {
      size = 0;
      try { size = fs.statSync(room.file).size; } catch {}
    }
    out.push({ file: room.file, bytes: size, stamp: room._fileStamp, sealed: false, idx: -1 });
    return out;
  },

  /** Read manifest and verify each entry against layout.sealed (matching filename and byte size) and _stateRecValid.
   *  Returns {entries, base, encMeta}: base is the latest fully valid entry {state, end (virtual offset), upto}.
   *  Missing/corrupt/wrong-version manifests yield empty entries and null base (caller rescans and rebuilds). */
  _readManifest(roomId, layout) {
    const empty = { entries: layout.sealed.map(() => null), base: null, encMeta: null };
    let raw;
    try {
      const file = this._manifestFile(roomId, layout.dir);
      // Some older manifests repeated whole tool outputs in every
      // segment. Prefer a bounded rescan over parsing them synchronously.
      if (fs.statSync(file).size > MAX_MANIFEST_READ) return { ...empty, rebuild: true };
      raw = fs.readFileSync(file, "utf8");
    } catch {
      return empty;
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return empty;
    }
    if (!data || data.v !== MANIFEST_VERSION || data.room !== roomId || !Array.isArray(data.segments)) return empty;
    // Room-dimension enc fields (design section 4.1 manifest rule): a fallback
    // source for the enc meta when segment states are missing/invalid.
    const encMeta = encMetaOf(data);
    const entries = layout.sealed.map(() => null);
    let base = null;
    let covered = 0;
    for (let segmentIndex = 0; segmentIndex < layout.sealed.length; segmentIndex++) {
      const segment = layout.sealed[segmentIndex];
      covered += segment.bytes;
      const manifestSegment = data.segments[segmentIndex];
      // A later aggregate also covers this segment. Once the physical
      // prefix diverges we must scan from the last matching boundary.
      if (!manifestSegment || manifestSegment.file !== segment.name || manifestSegment.bytes !== segment.bytes) break;
      const entry = {
        file: segment.name,
        bytes: segment.bytes,
        events: Number.isInteger(manifestSegment.events) && manifestSegment.events >= 0 ? manifestSegment.events : 0,
        firstSeq: Number.isInteger(manifestSegment.firstSeq) && manifestSegment.firstSeq >= 0 ? manifestSegment.firstSeq : 0,
        lastSeq: Number.isInteger(manifestSegment.lastSeq) && manifestSegment.lastSeq >= 0 ? manifestSegment.lastSeq : 0,
        state: null,
      };
      if (manifestSegment.state?.rev === data.rev && !this._stateRecValid(manifestSegment.state)) {
        entry.state = manifestSegment.state;
        base = { state: manifestSegment.state, end: covered, upto: segmentIndex };
      }
      entries[segmentIndex] = entry;
    }
    return { entries, base, encMeta };
  },

  _manifestDocument(room) {
    if (!this.persist || !room.dir) return false;
    boundManifest(room._manifestEntries);
    const segments = [];
    for (let segmentIndex = 0; segmentIndex < room.segs.length; segmentIndex++) {
      const manifestEntry = room._manifestEntries[segmentIndex];
      if (!manifestEntry) return false; // entry misaligned with segment: skip rather than write a corrupt manifest
      segments.push({
        file: room.segs[segmentIndex].name,
        bytes: room.segs[segmentIndex].bytes,
        events: manifestEntry.events || 0,
        firstSeq: manifestEntry.firstSeq || 0,
        lastSeq: manifestEntry.lastSeq || 0,
        state: manifestEntry.state || null,
      });
    }
    const doc = { v: MANIFEST_VERSION, room: room.id, rev: room.rev, updatedAt: Date.now(), segments };
    // Room-dimension enc fields (design section 4.1): the manifest is the cold
    // open's first read, so the enc flag must be visible here even before any
    // segment state is consulted. rckWrap stays an opaque blob.
    const manifestEncMeta = encMetaOf(room.metaExtra);
    if (manifestEncMeta) {
      doc.enc = 1;
      if (manifestEncMeta.ackFp) doc.ackFp = manifestEncMeta.ackFp;
      if (manifestEncMeta.rckWrap) doc.rckWrap = manifestEncMeta.rckWrap;
    }
    return doc;
  },

  /** Atomically write the manifest (temp file + fsync + rename + dir fsync, matching checkpoint pointers).
   *  Writes only complete entries aligned with room.segs; failures only warn since it is purely a cold-open accelerator. */
  _writeManifest(room) {
    const doc = this._manifestDocument(room);
    if (!doc) return false;
    const file = this._manifestFile(room.id, room.dir);
    const temporaryFile = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temporaryFile, "w");
      fs.writeFileSync(fd, JSON.stringify(doc) + "\n", "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporaryFile, file);
      this._fsyncDir(room.dir);
      return true;
    } catch (writeError) {
      console.warn("[store] failed to write manifest (will rescan on next open):", room.id, writeError.message);
      try { fs.unlinkSync(temporaryFile); } catch {}
      return false;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** Choose the cold-open base offset: pick whichever valid checkpoint or manifest base covers more virtual bytes.
   *  Returns {kind:"ckpt"|"manifest"|"none", end, checkpoint?, state?, entries, encMeta}. */
  _probeBase(roomId, layout, { quiet = false } = {}) {
    if (layout.sealed.some((segment, i) => segment.segmentNumber !== i + 1)) {
      return { kind: "none", end: 0, checkpoint: null, entries: layout.sealed.map(() => null), encMeta: null };
    }
    const manifest = this._readManifest(roomId, layout);
    // Recover oversized legacy manifests with a single sequential scan.
    // Reusing a late checkpoint here would leave earlier segment states
    // unavailable and prevent all subsequent manifest replacements.
    if (manifest.rebuild) return { kind: "none", end: 0, checkpoint: null, entries: manifest.entries, encMeta: null };
    const checkpoint = this._readCheckpoint(roomId, layout, { quiet });
    const checkpointEnd = checkpoint ? checkpoint.end : -1;
    const manifestEnd = manifest.base ? manifest.base.end : -1;
    if (manifest.base && manifestEnd >= checkpointEnd) {
      return { kind: "manifest", end: manifestEnd, state: manifest.base.state, checkpoint, entries: manifest.entries, encMeta: manifest.encMeta || null };
    }
    if (checkpoint) return { kind: "ckpt", end: checkpointEnd, checkpoint, entries: manifest.entries, encMeta: manifest.encMeta || null };
    return { kind: "none", end: 0, checkpoint: null, entries: manifest.entries, encMeta: manifest.encMeta || null };
  },

  /** Clean up orphaned checkpoint/manifest temp files at startup (left behind by killed writers or power loss).
   *  Deletes only files older than 1 hour so active writes from another process are untouched.
   *  Scans flat root plus both grouped directory levels. */
  _cleanupOrphanTemps() {
    const dirs = [this.dir];
    try {
      for (const deviceSegmentEntry of fs.readdirSync(this.dir, { withFileTypes: true })) {
        if (!deviceSegmentEntry.isDirectory()) continue;
        const deviceSegmentDir = path.join(this.dir, deviceSegmentEntry.name);
        dirs.push(deviceSegmentDir);
        try {
          for (const workspaceEntry of fs.readdirSync(deviceSegmentDir, { withFileTypes: true })) {
            if (workspaceEntry.isDirectory()) dirs.push(path.join(deviceSegmentDir, workspaceEntry.name));
          }
        } catch {}
      }
    } catch {}
    const cutoff = Date.now() - CKPT_TMP_MAX_AGE_MS;
    let removed = 0;
    for (const dir of dirs) {
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const page = MIGRATION_PAGE_FILE.test(name);
        if (!page && !CKPT_TMP_RE.test(name)) continue;
        const file = path.join(dir, name);
        if (page && reserved(file)) continue;
        try {
          const st = fs.statSync(file);
          if (!st.isFile() || st.mtimeMs > cutoff) continue;
          fs.unlinkSync(file);
          removed++;
        } catch {}
      }
    }
    if (removed) {
      console.warn(`[store] removed ${removed} orphaned checkpoint temp file(s) from an abnormal exit`);
    }
    return removed;
  },

  /** Whether a room actually exists (in memory or on disk) -- used to verify viewer subscriptions and avoid ghost rooms. */
  exists(roomId) {
    if (!safeRoomId(roomId)) return false;
    if (this.rooms.has(roomId)) return true;
    return this.persist && this._layoutIn(roomId, this._roomDir(roomId)).exists;
  },

  /** Scan a segment/active file from startOffset for the latest valid enc meta
   *  line (bounded line buffer so giant message lines never inflate memory). */
  _scanFileForLastEncMeta(file, startOffset = 0) {
    let fd;
    let lastEnc = null;
    try {
      fd = fs.openSync(file, "r");
      const buf = Buffer.alloc(64 * 1024);
      const decoder = new StringDecoder("utf8");
      let pos = Math.max(0, Number(startOffset) || 0);
      let carry = "";
      let skipLine = false;
      const META_LINE_MAX = 256 * 1024;
      const inspectLine = (rawLine) => {
        if (!rawLine || !rawLine.includes('"k":"meta"')) return;
        try {
          const record = JSON.parse(rawLine.trim());
          if (record && record.k === "meta") {
            const extra = {};
            for (const key of Object.keys(record)) {
              if (key === "k" || key === "seq" || key === "rev" || key === "headTruncated") continue;
              extra[key] = record[key];
            }
            const parsed = encMetaOf(extra);
            if (parsed) lastEnc = parsed;
          }
        } catch {}
      };
      for (;;) {
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        const text = decoder.write(buf.subarray(0, bytesRead));
        let start = 0;
        let nl;
        while ((nl = text.indexOf("\n", start)) >= 0) {
          const piece = text.slice(start, nl);
          start = nl + 1;
          if (skipLine) {
            skipLine = false;
            carry = "";
            continue;
          }
          inspectLine(carry + piece);
          carry = "";
        }
        const tail = text.slice(start);
        if (!skipLine && tail) {
          if (carry.length + tail.length > META_LINE_MAX) {
            skipLine = true;
            carry = "";
          } else {
            carry += tail;
          }
        }
      }
      const flushTail = decoder.end();
      if (!skipLine && (carry || flushTail)) inspectLine(carry + flushTail);
    } catch {
      return lastEnc;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
    return lastEnc;
  },

  // Disk probes are hints for unopened rooms. Keep a bounded number
  // even when traversing a very large historical directory.
  _rememberProbe(cache, id, result) {
    cache.delete(id);
    cache.set(id, result);
    if (cache.size > 512) cache.delete(cache.keys().next().value);
  },

  /** A room's enc meta ({enc:1, ackFp?, rckWrap?}) or null when the room is
   *  plaintext / does not exist. Loaded rooms answer from memory; cold rooms
   *  check line 0, manifest, checkpoint, and any meta line appended later to
   *  the active segment (handling plaintext -> encrypted upgrades cleanly). */
  encInfo(roomId) {
    const loaded = this.rooms.get(roomId);
    if (loaded) return encMetaOf(loaded.metaExtra);
    if (!this.persist || !safeRoomId(roomId)) return null;
    const layout = this._layoutIn(roomId, this._roomDir(roomId));
    if (!layout.exists) return null;
    const first = layout.sealed.length ? layout.sealed[0] : null;
    const firstFile = first ? first.file : layout.active.file;
    const statSig = (file) => {
      try {
        const st = fs.statSync(file);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return "";
      }
    };
    const firstSig = statSig(firstFile);
    if (!firstSig) return null;
    const activeSig = layout.active.exists ? `${layout.active.mtimeMs}:${layout.active.size}` : "";
    const sig = `${firstSig}|${activeSig}|${layout.total}|${statSig(this._manifestFile(roomId, layout.dir))}|${statSig(this._ckptFile(roomId, layout.dir))}`;
    const hit = this._encProbeCache.get(roomId);
    if (hit && hit.sig === sig) return hit.meta;
    let meta = null;
    try {
      const fd = fs.openSync(firstFile, "r");
      try {
        const buf = Buffer.alloc(64 * 1024);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        const newlineOffset = buf.subarray(0, bytesRead).indexOf(0x0a);
        const line = (newlineOffset >= 0 ? buf.subarray(0, newlineOffset) : buf.subarray(0, bytesRead)).toString("utf8").trim();
        const record = JSON.parse(line);
        if (record && record.k === "meta") {
          const extra = {};
          for (const key of Object.keys(record)) {
            if (key === "k" || key === "seq" || key === "rev" || key === "headTruncated") continue;
            extra[key] = record[key];
          }
          meta = encMetaOf(extra);
        }
      } finally { fs.closeSync(fd); }
    } catch { meta = null; }
    const manifest = this._readManifest(roomId, layout);
    if (manifest && manifest.encMeta) meta = manifest.encMeta;
    const ckpt = this._readCheckpoint(roomId, layout, { quiet: true });
    if (ckpt && ckpt.record && ckpt.record.encMeta) {
      const ckptEnc = encMetaOf(ckpt.record.encMeta);
      if (ckptEnc) meta = ckptEnc;
    }
    if (layout.active.exists && layout.active.size > 0) {
      const ckptLocalStart = ckpt && ckpt.end >= layout.sealedBytes ? ckpt.end - layout.sealedBytes : 0;
      const tailEnc = this._scanFileForLastEncMeta(layout.active.file, ckptLocalStart);
      if (tailEnc) meta = tailEnc;
    }
    if (!meta && layout.sealed.length > 0 && !(manifest && manifest.base)) {
      for (let i = layout.sealed.length - 1; i >= 0; i--) {
        const segEnc = this._scanFileForLastEncMeta(layout.sealed[i].file, 0);
        if (segEnc) { meta = segEnc; break; }
      }
    }
    this._rememberProbe(this._encProbeCache, roomId, { sig, meta });
    return meta;
  },

  /** Cap state for one room, for the room_list projection: {capped, warned,
   *  dropped} or null when there is nothing to report (persistence off, cap
   *  disabled, room unknown, or an unloaded room still below the warning
   *  point). Loaded rooms answer from their live latches. Unloaded rooms are
   *  derived from the on-disk segment total: at/over the cap the next batch
   *  would be rejected, so the room is effectively capped; the warning point
   *  is the same ROOM_FILE_WARN_RATIO fraction. dropped is only known for
   *  loaded rooms (it is a runtime counter, never persisted). */
  capInfo(roomId) {
    if (!this.persist) return null;
    const loaded = this.rooms.get(roomId);
    if (loaded) {
      if (!loaded._indexFailed && !loaded._writeFailures && !loaded.fileCapped && !loaded.capWarned && !(loaded.dropped > 0)) return null;
      return {
        capped: !!loaded.fileCapped, warned: !!loaded.capWarned, dropped: loaded.dropped || 0,
        ...(loaded._indexFailed ? { historyIncomplete: true } : {}),
        ...(loaded._writeFailures && loaded._writeConflict ? { writeConflict: true } : {}),
        ...(loaded._writeFailures ? { writePending: true } : {}),
      };
    }
    if (this.maxRoomFileBytes <= 0) return null;
    if (!safeRoomId(roomId)) return null;
    const layout = this._layoutIn(roomId, this._roomDir(roomId));
    if (!layout.exists) return null;
    const activeFile = layout.active ? layout.active.file : null;
    if (!activeFile) return null;
    let sig = null;
    try {
      const st = fs.statSync(activeFile);
      sig = `${st.mtimeMs}:${st.size}:${layout.total}`;
    } catch { return null; }
    const hit = this._capProbeCache.get(roomId);
    if (hit && hit.sig === sig) return hit.cap;
    const total = layout.total || 0;
    const capped = total >= this.maxRoomFileBytes;
    const warned = total >= Math.floor(this.maxRoomFileBytes * ROOM_FILE_WARN_RATIO);
    const cap = capped || warned ? { capped, warned, dropped: 0 } : null;
    this._rememberProbe(this._capProbeCache, roomId, { sig, cap });
    return cap;
  },

  /** The store's own last-activity record for a room, without materializing or
   *  refreshing anything: the live entry's stamp when the room is in memory,
   *  otherwise the active segment's on-disk mtime (the last time the transcript
   *  file was written). Returns null when the store holds nothing for the id.
   *  Callers must not use info() for this: info() goes through _room(), which
   *  counts as activity and would pin every room it is asked about. */
  lastActivityOf(roomId, { memoryOnly = false } = {}) {
    const room = this.rooms.get(roomId);
    if (room) return room.lastActivity || null;
    if (memoryOnly || !this.persist || !safeRoomId(roomId)) return null;
    const layout = this._layoutIn(roomId, this._roomDir(roomId));
    return layout.active.mtimeMs || null;
  },
};

module.exports = layoutMethods;
