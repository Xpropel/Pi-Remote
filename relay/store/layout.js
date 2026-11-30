"use strict";
/**
 * relay/store/layout.js — Room directory layout, locator, grouped-dir migration,
 * manifest persistence, base probing, and cold-room metadata probes.
 *
 * Methods exported here are installed onto `RoomStore.prototype` by `relay/store.js`.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");
const {
  UNCLASSIFIED_SEG,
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

const layoutMethods = {
  _file(roomId) {
    return path.join(this._roomDir(roomId), `${roomId}.jsonl`);
  },

  _ckptFile(roomId) {
    return path.join(this._roomDir(roomId), `${roomId}.ckpt.json`);
  },

  _manifestFile(roomId, dir) {
    return path.join(dir || this._roomDir(roomId), `${roomId}.index.json`);
  },

  /** 接入房间定位器（Rooms.bindStore 调用）：id -> {deviceId, cwd} | null。
   *  接入即触发一次存量平铺文件迁移（幂等；失败只告警，文件保留平铺、读路径仍能找到）。 */
  setLocator(fn) {
    this._locator = typeof fn === "function" ? fn : null;
    if (this._locator) {
      try {
        this._migrateFlatRooms();
      } catch (migrationError) {
        console.warn("[store] 存量房文件迁移失败（保留平铺，下次接入重试）:", migrationError.message);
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

  /** 定位结果 → 分组目录。缺哪级用 _未分类 占位（两级结构恒定，枚举/迁移口径统一）。 */
  _groupedDir(location) {
    const deviceSegmentName = location && location.deviceId ? deviceSegment(location.deviceId) : UNCLASSIFIED_SEG;
    const workspaceSegmentName = location && location.cwd ? encodeCwdSegment(location.cwd) || UNCLASSIFIED_SEG : UNCLASSIFIED_SEG;
    return path.join(this.dir, deviceSegmentName, workspaceSegmentName);
  },

  /** 枚举一个目录里某房间的全部段文件（封存段按序号排序）与指针/清单存在性。
   *  只 stat 不读内容；冷打开/预热/迁移共用。 */
  _layoutIn(roomId, dir) {
    const layout = {
      dir,
      sealed: [],        // [{segmentNumber, name, file, bytes}]，序号小→大
      sealedBytes: 0,
      active: { file: path.join(dir, `${roomId}.jsonl`), size: 0, exists: false, ino: null, mtimeMs: null },
      total: 0,
      exists: false,     // 有现役段或任一封存段
      hasMeta: false,    // 有检查点指针或清单（房已删净数据但元文件还在时定位仍认这里）
    };
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return layout;
    }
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
      let size;
      try {
        size = fs.statSync(file).size;
      } catch {
        continue;
      }
      layout.sealed.push({ segmentNumber: sealedSegment.segmentNumber, name: sealedSegment.name, file, bytes: size });
      layout.sealedBytes += size;
    }
    try {
      const activeStat = fs.statSync(layout.active.file);
      layout.active.size = activeStat.size;
      layout.active.exists = true;
      layout.active.ino = activeStat.ino;
      layout.active.mtimeMs = activeStat.mtimeMs;
    } catch {}
    layout.total = layout.sealedBytes + layout.active.size;
    layout.exists = layout.active.exists || layout.sealed.length > 0;
    return layout;
  },

  /** 在整个数据目录里找某房间现在的家：分组两级逐层看，最后看平铺。找不到返回 null。 */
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

  /** 房间的家（定格缓存）：定位器算出的分组目录已有该房文件 → 用它；否则磁盘搜索
   *  （存量房可能在别的分组或平铺处，稳定性优先于新定位）；都没有且要新建 → 定位分组
   *  （无定位器时平铺 = 旧形态；有定位器但查不到 → _未分类 组）。查无此房且不新建时
   *  返回 this.dir 但不定格——之后房间真出现了还能按真定位归位。 */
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

  /** 存量平铺 → 分组的一次性迁移（定位器接入时跑）：按房间收集平铺工件
   *  （现役段/封存段/检查点指针/清单），逐个同盘 rename 到定位目录，查不到定位的归 _未分类。
   *  幂等且崩溃可重入：rename 一次只挪一个文件，崩在中间时每个文件恰好只在一处，
   *  下次接入把剩下的接着挪；目标已存在同名文件说明上次已挪过（或外部干预），保留目标、告警跳过。
   *  已在内存/索引中的房间跳过（启动时接入，正常不存在）。 */
  _migrateFlatRooms() {
    if (this._migrationDone) return;
    this._migrationDone = true;
    if (!this.persist) return;
    let names;
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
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
            console.warn(`[store] 迁移跳过（目标已存在同名文件，保留目标）: ${name}`);
            continue;
          }
          fs.renameSync(src, dst);
          roomMoved = true;
          moved++;
        } catch (renameError) {
          console.warn("[store] 迁移房文件失败（保留原地）:", roomId, name, renameError.message);
        }
      }
      if (roomMoved) {
        this._roomDirs.set(roomId, destDir);
        this._fsyncDir(destDir);
      }
    }
    if (moved) {
      this._fsyncDir(this.dir);
      console.warn(`[store] 存量房文件迁移完成：${moved} 个文件已按设备/工作区分组归位`);
    }
  },

  /** 枚举数据目录里全部房间的布局（平铺 + 分组两级），预热/运维用。同一 id 出现多处时
   *  以 _roomDir 的解析结果为准（分组优先、平铺兜底，与读路径一致）。 */
  _enumerateLayouts() {
    const ids = new Set();
    const collect = (dir) => {
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const base = name.slice(0, -".jsonl".length);
        const match = /^(.+)\.\d{4}$/.exec(base);
        const roomId = match ? match[1] : base;
        if (safeRoomId(roomId)) ids.add(roomId);
      }
    };
    collect(this.dir);
    let deviceSegmentEntries;
    try {
      deviceSegmentEntries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      deviceSegmentEntries = [];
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
      for (const workspaceEntry of workspaceEntries) if (workspaceEntry.isDirectory()) collect(path.join(deviceSegmentDir, workspaceEntry.name));
    }
    const out = [];
    for (const roomId of ids) out.push({ id: roomId, layout: this._layoutIn(roomId, this._roomDir(roomId)) });
    return out;
  },

  /** 预热指纹对账：总量/封存规模/现役段指纹全对得上才许接管预热索引。 */
  _layoutMatchesFp(layout, fingerprint) {
    if (!fingerprint) return false;
    return layout.total === fingerprint.total &&
      layout.sealedBytes === fingerprint.sealedBytes &&
      layout.sealed.length === fingerprint.segCount &&
      layout.active.size === fingerprint.activeSize &&
      (fingerprint.ino == null || layout.active.ino === fingerprint.ino) &&
      (fingerprint.mtimeMs == null || layout.active.mtimeMs === fingerprint.mtimeMs);
  },

  /** 房间的段序列（虚拟字节流）：封存段在前、现役段殿后。activeSize 可由调用方
   *  传入刚 stat 的值（异步索引主循环），缺省现 stat。 */
  _segRanges(room, activeSize = null) {
    const out = room.segs.map((sealedSegment, segmentIndex) => ({ file: sealedSegment.file, bytes: sealedSegment.bytes, sealed: true, idx: segmentIndex }));
    let size = activeSize;
    if (size == null) {
      size = 0;
      try { size = fs.statSync(room.file).size; } catch {}
    }
    out.push({ file: room.file, bytes: size, sealed: false, idx: -1 });
    return out;
  },

  /** 读清单并逐段核对：条目与布局里的封存段一一对位（文件名/字节数必须一致），
   *  state 过 _stateRecValid 才算数。返回 {entries, base, encMeta}：entries 与 layout.sealed 对位
   *  （state 缺失/作废处为 null），base = 最后一个完全有效的条目 {state, end（虚拟偏移）, upto}。
   *  清单缺失/损坏/版本不对 → entries 全空、base 为 null（调用方走扫描降级并重建）。 */
  _readManifest(roomId, layout) {
    const empty = { entries: layout.sealed.map(() => null), base: null, encMeta: null };
    let raw;
    try {
      raw = fs.readFileSync(this._manifestFile(roomId, layout.dir), "utf8");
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
      if (!manifestSegment || manifestSegment.file !== segment.name || manifestSegment.bytes !== segment.bytes) continue;
      const entry = {
        file: segment.name,
        bytes: segment.bytes,
        events: Number.isInteger(manifestSegment.events) && manifestSegment.events >= 0 ? manifestSegment.events : 0,
        firstSeq: Number.isInteger(manifestSegment.firstSeq) && manifestSegment.firstSeq >= 0 ? manifestSegment.firstSeq : 0,
        lastSeq: Number.isInteger(manifestSegment.lastSeq) && manifestSegment.lastSeq >= 0 ? manifestSegment.lastSeq : 0,
        state: null,
      };
      if (!this._stateRecValid(manifestSegment.state)) {
        entry.state = manifestSegment.state;
        base = { state: manifestSegment.state, end: covered, upto: segmentIndex };
      }
      entries[segmentIndex] = entry;
    }
    return { entries, base, encMeta };
  },

  /** 原子写清单（临时文件 + fsync + rename + 目录 fsync，与检查点指针同一套耐久纪律）。
   *  只收 room._manifestEntries 里已成形的条目（与 room.segs 对位）；清单写失败只告警——它只是
   *  冷打开的加速器，丢了下次重扫重建，绝不能反过来阻断写路径。 */
  _writeManifest(room) {
    if (!this.persist || !room.dir) return false;
    const segments = [];
    for (let segmentIndex = 0; segmentIndex < room.segs.length; segmentIndex++) {
      const manifestEntry = room._manifestEntries[segmentIndex];
      if (!manifestEntry) return false; // 条目与段不对位：宁可不写，也不写一份错位的清单
      segments.push({
        file: room.segs[segmentIndex].name,
        bytes: room.segs[segmentIndex].bytes,
        events: manifestEntry.events || 0,
        firstSeq: manifestEntry.firstSeq || 0,
        lastSeq: manifestEntry.lastSeq || 0,
        state: manifestEntry.state || null,
      });
    }
    const file = this._manifestFile(room.id, room.dir);
    const temporaryFile = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temporaryFile, "w");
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
      fs.writeFileSync(fd, JSON.stringify(doc) + "\n", "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporaryFile, file);
      this._fsyncDir(room.dir);
      return true;
    } catch (writeError) {
      console.warn("[store] 写清单失败（下次打开重扫重建）:", room.id, writeError.message);
      try { fs.unlinkSync(temporaryFile); } catch {}
      return false;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** 冷打开的起点裁决：检查点与清单 base 谁覆盖的虚拟偏移大用谁（两者都按各自校验独立成立）。
   *  返回 {kind:"ckpt"|"manifest"|"none", end, checkpoint?, state?, entries, encMeta}；entries 恒为与 layout.sealed
   *  对位的清单条目（无清单则全 null），顺路指出哪些封存段的 state 缺失/作废（_captureNeed）。 */
  _probeBase(roomId, layout, { quiet = false } = {}) {
    const checkpoint = this._readCheckpoint(roomId, layout, { quiet });
    const manifest = this._readManifest(roomId, layout);
    const checkpointEnd = checkpoint ? checkpoint.end : -1;
    const manifestEnd = manifest.base ? manifest.base.end : -1;
    if (manifest.base && manifestEnd >= checkpointEnd) {
      return { kind: "manifest", end: manifestEnd, state: manifest.base.state, checkpoint, entries: manifest.entries, encMeta: manifest.encMeta || null };
    }
    if (checkpoint) return { kind: "ckpt", end: checkpointEnd, checkpoint, entries: manifest.entries, encMeta: manifest.encMeta || null };
    return { kind: "none", end: 0, checkpoint: null, entries: manifest.entries, encMeta: manifest.encMeta || null };
  },

  /** 启动时清理检查点指针/清单的临时文件孤儿：_writeCheckpointPointer/_writeManifest
   *  只在自己的同步写路径里兜底删除，进程被强杀（或宿主机掉电）留下的
   *  <room>.ckpt.json.<pid>.<hex>.tmp / <room>.index.json.<pid>.<hex>.tmp 没人清理，
   *  会永久占着目录。只删一小时以前的：另一个进程可能正在写同名临时文件，不能误删。
   *  房文件分组后临时文件落在房间目录里，平铺根目录与分组两级子目录一并扫。 */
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
        if (!CKPT_TMP_RE.test(name)) continue;
        const file = path.join(dir, name);
        try {
          const st = fs.statSync(file);
          if (!st.isFile() || st.mtimeMs > cutoff) continue;
          fs.unlinkSync(file);
          removed++;
        } catch {}
      }
    }
    if (removed) {
      console.warn(`[store] 清理检查点临时文件孤儿 ${removed} 个（上次写入进程异常退出）`);
    }
    return removed;
  },

  /** 房间是否真实存在（在内存注册表，或磁盘有文件）——供 viewer 订阅前验真，防幻影房 */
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
    const sig = `${firstSig}|${activeSig}|${layout.total}|${statSig(this._manifestFile(roomId, layout.dir))}|${statSig(this._ckptFile(roomId))}`;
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
    this._encProbeCache.set(roomId, { sig, meta });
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
    if (!this.persist || this.maxRoomFileBytes <= 0) return null;
    const loaded = this.rooms.get(roomId);
    if (loaded) {
      if (!loaded.fileCapped && !loaded.capWarned && !(loaded.dropped > 0)) return null;
      return { capped: !!loaded.fileCapped, warned: !!loaded.capWarned, dropped: loaded.dropped || 0 };
    }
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
    this._capProbeCache.set(roomId, { sig, cap });
    return cap;
  },

  /** The store's own last-activity record for a room, without materializing or
   *  refreshing anything: the live entry's stamp when the room is in memory,
   *  otherwise the active segment's on-disk mtime (the last time the transcript
   *  file was written). Returns null when the store holds nothing for the id.
   *  Callers must not use info() for this: info() goes through _room(), which
   *  counts as activity and would pin every room it is asked about. */
  lastActivityOf(roomId) {
    const room = this.rooms.get(roomId);
    if (room) return room.lastActivity || null;
    if (!this.persist || !safeRoomId(roomId)) return null;
    const layout = this._layoutIn(roomId, this._roomDir(roomId));
    return layout.active.mtimeMs || null;
  },
};

module.exports = layoutMethods;
