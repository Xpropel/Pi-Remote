"use strict";
/**
 * RoomStore -- relay session storage layer (facade module).
 *
 * Addresses eight core concerns:
 *   1. Server-side persistence: appends message records to disk (data/rooms/.../<roomId>.jsonl) so history survives offline/restart
 *   2. Tiered caching: keeps the latest cacheSize entries (and <= cacheMaxBytes) in the hot cache and fills snapshots from disk;
 *      the hot cache stores pre-serialized message JSON so snapshot assembly is string concatenation
 *   3. Incremental sync: monotonic seq + persistent generation rev for delta resubscribe and tail append from extensions
 *   4. Low pressure and durability: 200ms/200-entry batch flush + fsync + directory fsync + tail repair and partial-write retry
 *   5. Long-room checkpoints: {k:"ckpt"} aggregate lines + <room>.ckpt.json virtual-offset pointers so restarts only scan the tail
 *   6. Async chunked indexing and prewarm (R-4): files over SYNC_SCAN_MAX_BYTES use 256KB chunks + setImmediate,
 *      queuing concurrent writes in a journal for replay without blocking the event loop
 *   7. Directory grouping and log segmentation: two-level <device>/<cwd> grouping, 8MB sealed segments <room>.NNNN.jsonl,
 *      <room>.index.json manifest, 256MB per-room hard cap + 80% soft warning
 *   8. Encrypted room support (phases 0-4): opaque envelope storage, keyed HMAC anchors and echoH supersede,
 *      cold enc metadata probing with gate B protection, and atomic migration verification
 *
 * Module layout (relay/store/):
 *   - `./store/codec.js`    constants and pure codec/validation/naming helpers
 *   - `./store/layout.js`   directory grouping, locator, flat migration, manifest I/O, base & cold probes
 *   - `./store/indexing.js` room opening, sync/async chunked indexing, checkpoints, prewarm queue, hot cache & reverse scan
 *   - `./store/writes.js`   event writes, toolmeta, sealing/flush/fsync, reset/seed/migration, cleanup, and snapshot reads
 */
const fs = require("node:fs");
const path = require("node:path");
const {
  TOOLMETA_MAX,
  ROOM_FILE_MAX_BYTES,
  SEGMENT_MAX_BYTES,
  UNCLASSIFIED_SEG,
  CKPT_MIN_BYTES,
  CKPT_INTERVAL_BYTES,
  CKPT_PAYLOAD_MAX_BYTES,
  CKPT_REJECT_COOLDOWN_MS,
  PREWARM_MIN_BYTES,
  PREWARM_MAX_ROOMS,
  PREWARM_TTL_MS,
  SYNC_SCAN_MAX_BYTES,
  SUPERSEDED_MAX,
  hashOf,
  contentText,
  remoteEchoMatches,
  cleanCid,
  encodeCwdSegment,
  deviceSegment,
} = require("./store/codec");
const { installMethods } = require("./store/methods");
const layoutMethods = require("./store/layout");
const directories = require("./store/roomDirectory");
const indexingMethods = require("./store/indexing");
const { StoreRooms, TranscriptBudget } = require("./store/pressure");
const writeMethods = require("./store/writes");
const { MigrationPages } = require("./store/migration");
const { SourceChecks } = require("./store/sourceChecks");

class RoomStore {
  /**
   * @param {string} dataDir data directory
   * @param {{accountsDir?:string, cacheSize?:number, cacheMaxBytes?:number, cacheTotalMaxBytes?:number, cacheInUse?:(roomId:string)=>boolean, flushIntervalMs?:number,
   *          toolMetaMax?:number, supersededMax?:number, persist?:boolean,
   *          ckptMinBytes?:number, ckptIntervalBytes?:number, ckptPayloadMaxBytes?:number,
   *          ckptRejectCooldownMs?:number, prewarmMinBytes?:number, prewarmMaxRooms?:number,
   *          prewarmTtlMs?:number, syncScanMaxBytes?:number, maxRoomFileBytes?:number,
   *          segmentMaxBytes?:number, retryMaxBytes?:number, prewarm?:boolean, onCapState?:(roomId:string) => void,
   *          now?:() => number}} opts
   */
  constructor(dataDir, opts = {}) {
    this._accountsDir = path.resolve(opts.accountsDir || path.join(dataDir, "accounts"));
    this.dir = dataDir;
    this.cacheSize = opts.cacheSize || 500;
    this.cacheMaxBytes = opts.cacheMaxBytes || 16 * 1024 * 1024;
    this.flushIntervalMs = opts.flushIntervalMs || 200;
    this.toolMetaMax = opts.toolMetaMax != null ? Math.max(1, Math.floor(opts.toolMetaMax)) : TOOLMETA_MAX;
    // Floor must cover the hot-cache window: trimming flags for remote entries still in recent would make them reappear in snapshots.
    this.supersededMax = opts.supersededMax != null
      ? Math.max(1, Math.floor(opts.supersededMax))
      : Math.max(SUPERSEDED_MAX, this.cacheSize * 2);
    // By default transcripts are not written to data/rooms; active sessions stay in the hot cache.
    // persist=true (PI_REMOTE_PERSIST_TRANSCRIPTS) enables append persistence like legacy behavior.
    this.persist = !!opts.persist;
    this.ckptMinBytes = opts.ckptMinBytes != null ? opts.ckptMinBytes : CKPT_MIN_BYTES;
    this.ckptIntervalBytes = opts.ckptIntervalBytes != null ? opts.ckptIntervalBytes : CKPT_INTERVAL_BYTES;
    this.ckptPayloadMaxBytes = opts.ckptPayloadMaxBytes != null ? opts.ckptPayloadMaxBytes : CKPT_PAYLOAD_MAX_BYTES;
    this.ckptRejectCooldownMs = opts.ckptRejectCooldownMs != null ? opts.ckptRejectCooldownMs : CKPT_REJECT_COOLDOWN_MS;
    this.prewarmMinBytes = opts.prewarmMinBytes != null ? opts.prewarmMinBytes : PREWARM_MIN_BYTES;
    this.prewarmMaxRooms = opts.prewarmMaxRooms != null ? Math.max(1, opts.prewarmMaxRooms) : PREWARM_MAX_ROOMS;
    this.prewarmTtlMs = opts.prewarmTtlMs != null ? opts.prewarmTtlMs : PREWARM_TTL_MS;
    // Sync-scan threshold on first open (see SYNC_SCAN_MAX_BYTES); larger files use async chunked indexing.
    this.syncScanMaxBytes = opts.syncScanMaxBytes != null
      ? Math.max(0, Math.floor(opts.syncScanMaxBytes))
      : SYNC_SCAN_MAX_BYTES;
    // Room file size cap: default 256MB; 0 disables it (for tests/special deployments). With segments, checks the total across all segments.
    this.maxRoomFileBytes = opts.maxRoomFileBytes != null
      ? Math.max(0, Math.floor(opts.maxRoomFileBytes))
      : ROOM_FILE_MAX_BYTES;
    // Active segment sealing threshold (see SEGMENT_MAX_BYTES); 0 disables segmentation (keeps a single file per room).
    this.segmentMaxBytes = opts.segmentMaxBytes != null
      ? Math.max(0, Math.floor(opts.segmentMaxBytes))
      : SEGMENT_MAX_BYTES;
    // Room locator: id -> {deviceId, cwd} | null, wired by Rooms.bindStore via setLocator;
    // when unset (unit tests / direct tool use), no grouping or migration occurs and files stay flat in this.dir.
    /** @type {((id: string) => {deviceId?: string | null, cwd?: string | null} | null) | null} */
    this._locator = null;
    // room id -> pinned room directory (grouped dir or this.dir). Pinned for the process lifetime:
    // once a room's directory is chosen, a later cwd change does not move an active file (resolved fresh on restart).
    /** @type {Map<string, Set<string>>} */
    this._pendingDropDirs = new Map();
    this._roomDirs = new Map();
    this._migrationDone = false;
    // Injectable clock for checkpoint cooldown and prewarm TTL tests; production uses Date.now.
    this._now = typeof opts.now === "function" ? opts.now : Date.now;
    this.prewarm = this.persist && opts.prewarm !== false;
    this._budget = new TranscriptBudget(this, opts.cacheTotalMaxBytes, opts.cacheInUse);
    this.rooms = new StoreRooms(this._budget);
    // Warn once on directory fsync failure: unsupported on Windows/some filesystems, so do not spam every flush.
    this._dirFsyncWarned = false;
    // Prewarmed indexes not yet claimed by _room(); _room() adopts them directly to skip the first sync full scan.
    this._prewarmed = new Map();
    this._returnChecks = 0; // Bound metadata reads even if an entire volume disappears.
    // Constructor prewarm and first open share one index job per room.
    this._retiringIndexes = new Set();
    this._indexJobs = new Map();
    this.migrations = new MigrationPages(this);
    this.sources = new SourceChecks(this);
    // Disk-probe cache for encInfo() on rooms that are not loaded yet:
    // Entries bind every segment and both optional sidecars.
    this._encProbeCache = new Map();
    // Optional observer for cap-state transitions (soft warning latched /
    // hard cap latched): Rooms.bindStore hooks it to rebroadcast room_list so
    // viewers learn the new fileWarned/fileCapped flags without reconnecting.
    this.onCapState = typeof opts.onCapState === "function" ? opts.onCapState : null;
    // Shared budget for retry batches on a failed volume. A room's
    // pinned metadata is always retained so its generation remains valid.
    this._retryMaxBytes = opts.retryMaxBytes !== undefined && Number.isSafeInteger(opts.retryMaxBytes) && opts.retryMaxBytes > 0
      ? opts.retryMaxBytes : 128 * 1024 * 1024;
    this._retryBytes = 0;
    // A failed fsync can require a retry with zero bytes in memory.
    /** @type {Set<string>} */
    this._retrying = new Set();
    this._closing = false;
    this._closed = false;
    /** @type {Promise<void> | null} */
    this._closePromise = null;
    this._prewarmScheduled = false;
    this._prewarmPending = 0;
    /** @type {Array<() => void>} */
    this._prewarmWaiters = [];
    fs.mkdirSync(this.dir, { recursive: true });
    // Persisted stores perform one asynchronous startup walk for both
    // orphan cleanup and optional prewarming. Shutdown drains that walk.
    if (this.persist) {
      this._prewarmScheduled = true;
      // Keep the constructor free of O(file) work: defer directory listing and chunked scanning to the event loop.
      setImmediate(async () => {
        const store = mounted(this);
        store._prewarmScheduled = false;
        if (store._closing) return store._notifyPrewarm();
        try {
          await store._prewarmAll();
        } catch (prewarmError) {
          console.warn("[store] failed to start constructor prewarm:", prewarmError instanceof Error ? prewarmError.message : "unknown error");
          store._notifyPrewarm();
        }
      });
    }
  }

  get retryingRooms() { return this._retrying.size; }

  // Only report sustained pressure once the current collection pass
  // completes. The personal diagnostics command needs a boolean only.
  cachePressure() {
    return !this._budget.work && this._budget.stats().overTarget;
  }

  cacheStats() {
    return this._budget.stats();
  }

  settleCache() {
    return this._budget.settle();
  }

  /** Reconsider an unsaved or active room when the writer or viewer leaves. @param {string} id */
  releaseCache(id) {
    const room = this.rooms.get(id);
    if (room) this._budget.update(room);
  }

  /** @param {string} id */
  releaseHints(id) {
    if (this.rooms.has(id) || this._prewarmed.has(id) || this._indexJobs.has(id)) return;
    this._roomDirs.delete(id);
    this._encProbeCache.delete(id);
  }

  /** Stop background work before returning directory ownership. Live index
   * jobs must replay their pending writes. Speculative prewarming can stop. */
  close() {
    if (!this._closePromise) {
      this._closing = true;
      this.migrations.close();
      this._closePromise = this._drain();
    }
    return this._closePromise;
  }

  async _drain() {
    const store = mounted(this);
    const jobs = [...this._retiringIndexes];
    for (const [id, job] of this._indexJobs) {
      if (this.rooms.get(id)?._indexJob !== job) job.cancelled = true;
      jobs.push(job.promise);
    }
    await Promise.all([...jobs, store.prewarmReady(), this.settleCache(), this.sources.close()]);
    for (const id of this._prewarmed.keys()) store._dropPrewarmed(id);
    let failed = 0;
    for (const room of this.rooms.values()) {
      if (room.timer) clearTimeout(room.timer);
      room.timer = null;
      try {
        store._flush(room, { sync: true, allowCheckpoint: false, force: true });
        if (store.hasPendingWrites(room.id)) failed++;
      } catch { failed++; }
    }
    this._closed = true;
    if (failed) {
      throw Object.assign(
        new Error("Could not flush pending transcript data for " + failed + " room(s) before shutdown"),
        { code: "STORE_UNFLUSHED" },
      );
    }
    // Release heavy in-memory copies even when the caller keeps the
    // closed server object for metrics. Preserve failed writes on error.
    this.rooms.clear();
    this._pendingDropDirs.clear();
    this._roomDirs.clear();
    directories.release(this);
    this._encProbeCache.clear();
    this._locator = null;
    this.onCapState = null;
  }
}

installMethods(RoomStore.prototype, layoutMethods, indexingMethods, writeMethods);

// installMethods binds all three disjoint maps to each instance. Keep the
// public constructor type in sync with those exact method definitions.
/** @typedef {RoomStore} StoreState */
/** @typedef {RoomStore & typeof layoutMethods & typeof indexingMethods & typeof writeMethods} Store */

/** @param {RoomStore} instance */
function mounted(instance) {
  return /** @type {Store} */ (instance);
}

const BoundRoomStore = /** @type {new (...args: ConstructorParameters<typeof RoomStore>) => Store} */ (RoomStore);

module.exports = {
  RoomStore: BoundRoomStore,
  hashOf,
  contentText,
  remoteEchoMatches,
  cleanCid,
  encodeCwdSegment,
  deviceSegment,
  SEGMENT_MAX_BYTES,
  UNCLASSIFIED_SEG,
};
