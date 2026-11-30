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
  /** 等待构造器触发的异步预热全部结束（测试/运维观测用；读 API 仍是同步的） */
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

  /** 等某房间的异步索引落地（没有在飞任务时立即 resolved）。测试/运维观测用，
   *  与 prewarmReady() 同风格；读 API 本身仍是同步占位语义（见 _placeholderRoom）。 */
  whenIndexed(roomId) {
    const job = this._indexJobs.get(roomId);
    if (!job) return Promise.resolve();
    return job.promise;
  },

  /** 某房间是否正在异步建索引（此时它的读锚点不可信、快照必带 truncated）。 */
  indexing(roomId) {
    const room = this.rooms.get(roomId);
    return !!(room && room._indexing);
  },

  /** 丢弃一个还没被打开的预热索引（首次打开接管 / reset / drop / 超过上限 / TTL）。 */
  _dropPrewarmed(roomId) {
    const prewarmed = this._prewarmed.get(roomId);
    if (!prewarmed) return false;
    this._prewarmed.delete(roomId);
    if (prewarmed.timer) clearTimeout(prewarmed.timer);
    return true;
  },

  /** 保存预热结果，并执行上限 + TTL：_prewarmed 最多 prewarmMaxRooms 个（超出丢最旧的），
   *  每个最多保留 prewarmTtlMs（期间没被首次打开就丢弃，下次打开按大小重新索引）。
   *  TTL 只管"还没被打开"的条目：_room 接管时 _dropPrewarmed 已清掉计时器，
   *  接管后的索引跟随房间缓存自身的空闲淘汰纪律，不再被 TTL 单独过期（R-4 第 3 条）。 */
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
      metaExtra: null,   // meta 行标准字段（rev/headTruncated）之外的未知字段原样保留（见文件头注）
      headTruncated: false,
      seq: 0,
      // 热缓存条目：{k, seq, json}；json = 交付给 UI 的消息 JSON 串
      recent: [],
      recentBytes: 0,
      superseded: new Set(),
      // 还没被同文本 user 消息取代的 remote（旧→新）。不能只扫热缓存末尾：
      // 忙时 steer 要等整轮工具跑完才变成 user 消息，中间可能隔开几百条记录。
      pendingRemotes: [],
      // ended-tool 元数据：toolCallId → {toolCallId, isError?, exit_code?, wall_time_seconds?, termStatus?, endedAt}。
      // 不占 seq、不进消息列表；Map 的插入顺序就是补发顺序（最旧→最新）。
      toolMetas: new Map(),
      buf: [],
      metaLine: null,    // 钉在缓冲里的 meta 行：落盘失败削批时绝不能丢（丢了 rev 对不上）
      dropped: 0,        // 落盘持续失败时丢掉的缓冲条数（info() 暴露）
      resetFailed: false, // reset 截断旧文件失败：禁止在旧文件上 seed/继续写
      timer: null,
      lastActivity: Date.now(),
      msgCount: 0,       // 已存消息条数（位置对齐用）
      firstMsgHash: null,
      lastMsgHash: null,
      ckpt: null,        // {off, len, end, sum}：当前生效的检查点行在文件中的位置
      _ckptReject: null,     // {at, bytes}：上次因过大被拒的时间/大小（冷却用）
      _ckptRejectWarnAt: 0,  // 上次打印"检查点过大"日志的时间（日志限频）
      _indexFailed: false,
      indexPartial: false,   // 索引只装了一部分（扫描失败/病态文件）：快照必须报 truncated，不能当正常房交付
      _ckptWriting: false,
      dirSynced: false,  // 新文件首次落盘后是否已 fsync 过数据目录（目录项耐久）
      _dirSyncRetryAt: 0, // 目录 fsync 失败后的下次重试时刻（退避，不是"一次失败永久放弃"）
      _dirSyncTries: 0,
      fileCapped: false, // 房文件到达 maxRoomFileBytes：停止落盘，只在内存热缓存继续服务
      _capWarned: false,
      // Latched the first time persisted bytes reach ROOM_FILE_WARN_RATIO of
      // the cap (the 80% soft warning); info()/capInfo() expose it as
      // fileWarned. Reset with the room generation, like fileCapped.
      capWarned: false,
      _indexing: false,  // 异步索引在飞（占位房间）：读 API 不许信它的锚点，快照一律 truncated
      _indexJob: null,   // 在飞的索引任务（见 _startIndexJob；构造器预热与首次打开共用）
      _journal: null,    // 索引期间到达的写操作：按到达顺序排队，索引落地后重放（不丢不乱序）
      // ---- 分段/清单（文件头第 8 条）----
      dir: null,         // 房文件所在目录（分组目录或 this.dir）；file 恒为 <dir>/<id>.jsonl（现役段）
      segs: [],          // 封存段 [{n, name, file, bytes}]，序号小→大；不含现役段
      sealedBytes: 0,    // 封存段总字节 = 现役段的虚拟偏移基址（检查点指针用虚拟偏移）
      _manifestEntries: [], // 清单条目，与 segs 一一对位：{file, bytes, events, firstSeq, lastSeq, state|null}
      _segLines: 0,      // 现役段已落盘的行数 / 首尾 seq（封存时写进清单条目）
      _segFirstSeq: 0,
      _segLastSeq: 0,
      _diskState: null,  // 上一次 flush 完整落盘末尾的聚合状态快照（_statePayload 形态）：
                         // 封存时它恰好就是被封存前缀的状态，直接写进清单，不必重扫
      _diskStateStale: false, // 出现过部分落盘/缓冲残留：_diskState 不再与盘面对齐，封存改走重扫兜底
      _captureNeed: null, // 本次打开要顺路补清单 state 的封存段序号集合（扫描跨段时在段界捕获）
      _captureFilled: false,
    };
  },

  /** 清空索引态，回到"还没读盘"的空白房间（换 rev 等身份字段由调用方处理） */
  _resetRoomData(room) {
    room.rev = null;
    room.metaWritten = false;
    room.metaExtra = null; // 回到"还没读盘"的空白：随后扫描会从盘上的 meta 行重新装回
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
      // 构造器预热好的索引：文件指纹（全段总字节 + 现役段 stat + 封存规模）没变就直接接管。
      const prewarmed = this._prewarmed.get(roomId);
      if (prewarmed) {
        this._dropPrewarmed(roomId);
        if (this._layoutMatchesFp(layout, prewarmed.fingerprint)) {
          room = prewarmed.room;
          room.lastActivity = Date.now();
          room.buf = [];
          room.timer = null;
          room.dirSynced = true; // 预热只针对已存在的文件，目录项早就落过盘
          this.rooms.set(roomId, room);
          return room;
        }
      }
      // 索引任务已在飞（构造器预热或更早的首次触碰）：占位接管、等它落地，
      // 绝不另起一份重复扫描（R-4）。占位期间的读写语义见 _placeholderRoom。
      const flying = this._indexJobs.get(roomId);
      if (flying) return this._placeholderRoom(roomId, layout, flying);
      // 要扫的字节数（总量 − 起点覆盖：检查点/清单谁靠前用谁）超过同步阈值 →
      // 异步分块索引；阈值内仍走下面的同步路径（数毫秒，异步调度开销反而更大）。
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
    room.dirSynced = false; // 新建文件等首次 flush 后补目录项同步
    if (!room.rev) room.rev = newRev();
    this.rooms.set(roomId, room);
    return room;
  },

  /** 异步索引在飞时的占位房间：先注册进房间表，让并发触碰都汇到同一个任务上。
   *  索引落地前它不暴露任何锚点（rev 为 null、seq/msgCount 为 0），快照一律 truncated、
   *  info() 带 indexing:true；写操作不碰半份索引，一律进 _journal 按到达顺序排队，
   *  任务落地时先移植完整索引、再按序重放（见 _settleIndexJob），不丢不乱序。 */
  _placeholderRoom(roomId, layout, job) {
    const room = this._newRoom(roomId, layout.active.file);
    room.dir = layout.dir;
    room.segs = layout.sealed.map((sealedSegment) => ({ ...sealedSegment }));
    room.sealedBytes = layout.sealedBytes;
    room._segLines = -1; // 现役段是继承来的：行数未知，封存时按 \n 计数兜底（见 _sealSegment）
    room.dirSynced = true; // 文件已存在，目录项早就落过盘
    room._indexing = true;
    room._indexJob = job;
    room._journal = [];
    this.rooms.set(roomId, room);
    return room;
  },

  /** 同步打开：起点（检查点/清单 base）已由 _room 探好，只扫它之后的尾巴；
   *  base 为 none 时全量扫描。语义与旧实现一致，只是扫描对象从单文件变成段序列。 */
  _openRoomSync(roomId, layout, base) {
    const room = this._newRoom(roomId, layout.active.file);
    room.dir = layout.dir;
    room.segs = layout.sealed.map((sealedSegment) => ({ ...sealedSegment }));
    room.sealedBytes = layout.sealedBytes;
    room._manifestEntries = base.entries;
    room._segLines = -1; // 现役段是继承来的：行数未知，封存时按 \n 计数兜底（见 _sealSegment）
    room.dirSynced = true; // 已存在的文件不需要再同步目录项
    let fullScanned = false;
    let restored = false;
    if (base.kind !== "none") {
      try {
        // 只从起点末尾往回修残行，避免又摸一遍前缀；repair 在现役段内工作，
        // 已知换行边界 = 起点在现役段里的局部偏移（起点落在封存段时现役段整体都是尾巴）。
        const tailOk = this._repairTail(room, Math.max(0, base.end - layout.sealedBytes));
        // 清单 state 有洞且本次扫描会从段首经过 → 顺路捕获重建（降级路径的一部分）。
        room._captureNeed = this._captureNeedFor(layout, base.entries, base.end);
        restored = this._restoreFromBase(room, base);
        // 起点之后的尾巴整体没有换行边界：恢复只能丢掉这段残行，
        // 交付的就是"缺了尾巴"的历史，同样必须标 truncated 而不是当正常房交付。
        if (restored && !tailOk) this._markIndexFailed(room, "检查点之后的末行残缺且无法修复");
      } catch (restoreError) {
        console.warn("[store] 起点状态恢复失败，回退全量扫描:", roomId, restoreError.message);
        restored = false;
      }
    }
    if (!restored) {
      this._resetRoomData(room);
      room._captureNeed = this._captureNeedFor(layout, base.entries, 0);
      const tailOk = this._repairTail(room); // 上次异常退出可能留下半截行：先修再索引
      this._indexFile(room);
      // 病态文件（整段找不到换行边界）只能装出一部分/空索引：必须标记，快照据此报 truncated。
      if (!tailOk) this._markIndexFailed(room, "文件末行残缺且找不到完整换行边界");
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
    // 索引刚建完：内存聚合状态与盘面严格对齐，捕获为盘面状态（之后封存不必重扫）。
    this._captureDiskState(room);
    // 旧文件第一次全量扫完就补检查点（不论大小：下次重启只读尾巴）；
    // 运行时新增则由 _flush 里的阈值控制，避免小房间每 200ms 写检查点。
    this._maybeCheckpoint(room, fullScanned ? { minBytes: 0 } : undefined);
    return room;
  },

  /** 文件末行不是 \n 时，截掉残行（否则下次追加会与残行粘连，永久丢失一条）。
   *  minPos > 0 表示检查点恢复：已知 ckpt 行末尾是换行，只需检查它之后的尾巴。
   *  返回文件尾现在是否是完整换行（空文件/成功截断/本来就完整 → true）；
   *  病态文件（整段找不到换行）或修复失败 → false，调用方必须放弃追加而不是制造粘行。 */
  _repairTail(room, minPos = 0) {
    let fd;
    try {
      const size = fs.statSync(room.file).size;
      if (size <= minPos) return true;
      fd = fs.openSync(room.file, "r+");
      // 绝大多数 flush 尾字节就是换行：只读 1 字节，不做 64KB 回溯。
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] === 0x0a) return true;
      // 倒序分块回溯找最后一个完整换行。**不能只瞄一个 64KB 窗口**：
      // 单条记录可远超 64KB，窗口内没有换行就把整个房间历史清零，比坏一行坏上万倍。
      const cut = this._lastNewlinePos(fd, size, minPos);
      if (cut < 0) {
        if (minPos > 0) {
          // 检查点之后整段都没有换行：截到检查点行末尾（那里一定是换行），残行丢弃。
          fs.ftruncateSync(fd, minPos);
          console.warn(`[store] 房间 ${room.id} 检查点后的末行残缺，已截断到检查点末尾 ${minPos}（原 ${size}）`);
          return true;
        }
        console.error(`[store] 房间 ${room.id} 文件 ${size} 字节内没有完整换行，判为病态文件，不截断`);
        return false;
      }
      fs.ftruncateSync(fd, cut);
      console.warn(`[store] 房间 ${room.id} 末行残缺，已截断到 ${cut}（原 ${size}）`);
      return true;
    } catch (repairError) {
      console.warn("[store] 末行修复失败:", room.id, repairError.message);
      return false;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** 在 [minPos, size) 内倒序分块找最后一个换行的结束偏移；没有返回 -1。 */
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
      // 首/尾 hash 在扫描结束后各算一次即可：中间消息的 hash 不参与索引。
      firstMsg: null,
      lastMsg: null,
      // Enc records anchor on their keyed h instead of a parsed message (section 4.1).
      firstHash: null,
      lastHash: null,
      // 临时环：只为最后 cacheSize 条保留原始记录，结束时再物化 JSON。
      tail: [],
      skipped: 0,
      lines: 0,    // 已喂入的行数（清单重建时按段记 events 用）
      firstSeq: 0, // 本 indexContext 喂入的第一条 seq>0 记录（清单重建时按段记 firstSeq 用）
    };
  },

  /** 解析一行并更新房间索引。全量扫描与检查点尾扫描共用，保证两条路径语义一致。
   *  ckpt 行在这里被显式忽略：旧实现不认识它，新实现也不能把它当消息。 */
  _ingestLine(room, indexContext, raw) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (indexContext.firstLine === null) indexContext.firstLine = trimmed;
    let record;
    try { record = JSON.parse(trimmed); } catch { indexContext.skipped++; return; }
    if (!record || typeof record.seq !== "number") { indexContext.skipped++; return; }
    if (record.seq > 0 && !indexContext.firstSeq) indexContext.firstSeq = record.seq;
    try {
      // 旧实现看到它：seq 是数字不计坏行，k 不是 msg/remote 不交付 —— 等价于忽略。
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
        // 标准字段之外的未知字段（含将来的 enc/ackFp/rckWrap）整份收下，下次写 meta 行时原样带回。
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
    // 病态文件里 drop 行可能先于 remote 行：索引结束时统一过滤一次（正常文件是空操作）。
    if (room.pendingRemotes.length) {
      room.pendingRemotes = room.pendingRemotes.filter((pendingRemote) => !room.superseded.has(pendingRemote.seq));
    }
    // 旧版本文件没有 meta 行：rev 由首行内容派生，relay 重启前后保持一致（viewer 增量重连仍可命中）
    if (!room.rev && indexContext.firstLine) {
      room.rev = "l" + crypto.createHash("sha1").update(indexContext.firstLine).digest("hex").slice(0, 11);
      room.metaWritten = true;
    }
  },

  /** 索引只装了一部分（扫描失败/病态文件）：房间不能继续被当成正常房交付部分历史。
   *  标记后 snapshot() 一律带 truncated:true（info().indexFailed 也可见），让 UI 明确显示"历史不完整"。
   *  _indexFailed 沿用既有语义（禁止写检查点），indexPartial 是本条修复引入的对外可见标志。 */
  _markIndexFailed(room, reason) {
    if (!room) return;
    room._indexFailed = true;
    room.indexPartial = true;
    if (!room._indexWarned) {
      room._indexWarned = true;
      console.error(
        `[store] 房间 ${room.id} 索引不完整（${reason}）：快照将标记 truncated，重启后重新扫描`,
      );
    }
  },

  /** 行喂入器：把字节块按行喂给 _ingestLine。块边界可能切在多字节字符中间：
   *  StringDecoder 把残缺字节交给下一块补齐；末尾无换行的残行由 _repairTail 提前截掉，这里丢弃。
   *  扫描逻辑只认「文件 + 字节范围」，不假设整文件——将来日志分段（每 ~10MB 一段）时，
   *  每一段就是一次独立的范围扫描，封存段可凭落盘索引整段跳过，不必改这套骨架。 */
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

  /** 同步分块扫描 [start, EOF)。只许用在小文件/短尾巴（见 SYNC_SCAN_MAX_BYTES）。 */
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

  /** 异步分块扫描 [start, end)：每块 PREWARM_CHUNK（256KB），块间 setImmediate 让出，
   *  与构造器预热同一节奏，事件循环在块间一定可调度（R-4）。
   *  返回实际扫到的末尾偏移 {position}；shouldStop() 为真或文件提前到 EOF 时 position < end。
   *  I/O 异常 reject，由调用方（索引任务）按失败降级处理。 */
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
          if (bytesRead <= 0) { cleanup(); resolve({ position }); return; } // 文件被截短：按已扫到的位置收尾，调用方对指纹决定重扫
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

  /** 同步扫描虚拟偏移 [fromVirtual, 总量)：逐段调用既有分块扫描（每段以换行结尾，
   *  一条记录不跨段，逐段喂入与整流喂入等价）。room._captureNeed 命中的封存段在段尾
   *  捕获清单 state 并换新 indexContext——返回的 indexContext 才是调用方该 _finishIndex 的那一个。 */
  _scanVirtual(room, fromVirtual, indexContext) {
    let base = 0;
    for (const segment of this._segRanges(room)) {
      const segEnd = base + segment.bytes;
      if (segEnd > fromVirtual) {
        const localStart = Math.max(0, fromVirtual - base);
        const linesAtSegmentStart = indexContext.lines;
        const firstSeqBeforeSegment = indexContext.firstSeq;
        if (segment.bytes > localStart) this._scanChunksSync(room, segment.file, localStart, indexContext);
        // 现役段从段首扫过：顺手记下它的 firstSeq（清单条目元数据，封存时用）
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

  /** 全量扫描：seq 上限 + 头尾 hash + 热缓存 + remote/user 的取代关系 + meta(rev)。
   *  单条坏记录只跳过并计数，绝不让它中断整个索引（否则后半文件会被当新消息二次落盘）。
   *  只用于"没有有效检查点"的旧文件首次打开；长文件由构造器异步预热，或随后补检查点。 */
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
        console.warn(`[store] 房间 ${room.id} 索引完成：seq=${room.seq} 缓存=${room.recent.length} 跳过坏记录=${skipped} 耗时=${elapsedMs}ms`);
      }
    } catch (scanError) {
      // 扫描中断时 room 里只有半份索引：不能让它当"正常房的部分历史"交付（报告：索引损坏的房间不报错）。
      this._markIndexFailed(room, `索引建立失败：${scanError.message}`);
      console.warn("[store] 索引建立失败（该房间降级为热缓存读取）:", room.id, scanError.message);
    }
  },

  /** 聚合状态 record 的结构校验（检查点行与清单条目 state 同形态共用）。合法返回 null，否则返回判坏原因。
   *  superseded 区间超限/越界不是"旧格式可忽略"，必须判坏：否则展开时会静默丢一部分 seq，
   *  被丢掉的 remote 回显会在重启后复活。判坏后调用方回退扫描，与其它校验失败同一处理。
   *  toolMetas 同理：任何一条缺 toolCallId/字段类型不对都判坏（全量扫描会逐行跳过坏 toolmeta，
   *  不会静默丢一半有效元数据）。 */
  _stateRecValid(record) {
    if (!record || record.k !== "ckpt" || record.v !== CKPT_VERSION || typeof record.rev !== "string") return "状态头非法";
    if (!Number.isInteger(record.seq) || record.seq < 0 || !Number.isInteger(record.msgCount) || record.msgCount < 0) {
      return "检查点状态非法";
    }
    if (!Number.isInteger(record.maxSeq) || record.maxSeq < 0) return "maxSeq 非法";
    if (!Array.isArray(record.recent) || !Array.isArray(record.pending) || !Array.isArray(record.superseded)) {
      return "检查点数组非法";
    }
    if (!Array.isArray(record.toolMetas) || record.toolMetas.length > TOOLMETA_CKPT_MAX) {
      return "toolMetas 数组非法或超限";
    }
    if (record.firstHash != null && typeof record.firstHash !== "string") return "firstHash 非法";
    if (record.lastHash != null && typeof record.lastHash !== "string") return "lastHash 非法";
    if (!packedSeqsValid(record.superseded, record.maxSeq)) return "superseded 区间非法或超限";
    for (const cacheEntry of record.recent) {
      if (
        !cacheEntry || (cacheEntry.k !== "msg" && cacheEntry.k !== "remote") || !Number.isInteger(cacheEntry.seq) ||
        cacheEntry.seq <= 0 || cacheEntry.seq > record.maxSeq || typeof cacheEntry.j !== "string"
      ) {
        return "recent 条目非法";
      }
    }
    if (record.encMeta != null) {
      const encMeta = record.encMeta;
      if (!encMeta || encMeta.enc !== 1 ||
          (encMeta.ackFp != null && (typeof encMeta.ackFp !== "string" || !ACK_FP_RE.test(encMeta.ackFp))) ||
          (encMeta.rckWrap != null && (typeof encMeta.rckWrap !== "string" || !encMeta.rckWrap || encMeta.rckWrap.length > WRAPPED_KEY_MAX_BYTES))) {
        return "encMeta 非法";
      }
    }
    for (const pendingRemote of record.pending) {
      if (!pendingRemote || !Number.isInteger(pendingRemote.seq) || pendingRemote.seq <= 0 || pendingRemote.seq > record.maxSeq) {
        return "pending 条目非法";
      }
      // Enc pending entries carry the envelope (ct+h) instead of text (section 4.1).
      if (pendingRemote.enc === 1) {
        if (typeof pendingRemote.h !== "string" || !HMAC_HEX_RE.test(pendingRemote.h) || typeof pendingRemote.ct !== "string" || !pendingRemote.ct) {
          return "pending 条目非法";
        }
      } else if (typeof pendingRemote.text !== "string") {
        return "pending 条目非法";
      }
    }
    for (const storedToolMeta of record.toolMetas) {
      const toolMetadata = cleanToolMeta(storedToolMeta);
      if (!toolMetadata || toolMetadata.toolCallId !== storedToolMeta.toolCallId) return "toolMetas 条目非法";
    }
    return null;
  },

  /** 读取并校验 <room>.ckpt.json + 它指向的 ckpt 行。任何不一致都返回 null（回退全量扫描）。
   *  校验项：版本/房间/rev、偏移与长度、行 sha1、行内 k/value/rev、状态字段基本类型、superseded 区间规模。
   *  sha1 让"文件被轮转成另一份更长文件、偏移恰好落在别的行上"也能被发现。
   *  指针里的 off/len 是**虚拟偏移**（段序列拼成的连续字节流，见文件头第 8 条）：分段前写下的
   *  旧指针指向单文件，迁移/封存不改字节内容与相对次序，虚拟偏移与旧文件偏移恰好一致，继续有效。 */
  _readCheckpoint(roomId, layout, { quiet = false } = {}) {
    const pointerFile = this._ckptFile(roomId);
    let raw;
    try { raw = fs.readFileSync(pointerFile, "utf8"); } catch { return null; }
    const bad = (reason) => {
      if (!quiet) console.warn(`[store] 房间 ${roomId} 检查点无效（${reason}），回退全量扫描`);
      try { fs.unlinkSync(pointerFile); } catch {}
      return null;
    };
    if (raw.length > 64 * 1024) return bad("指针文件过大");
    let pointer;
    try { pointer = JSON.parse(raw); } catch { return bad("指针不是 JSON"); }
    if (
      !pointer || pointer.v !== CKPT_VERSION || pointer.room !== roomId || typeof pointer.rev !== "string" ||
      !Number.isInteger(pointer.off) || pointer.off < 0 ||
      !Number.isInteger(pointer.len) || pointer.len <= 0 || pointer.len > this.ckptPayloadMaxBytes ||
      typeof pointer.sum !== "string"
    ) return bad("指针字段非法");
    if (!layout || !layout.exists) return bad("房文件不存在");
    const size = layout.total;
    if (pointer.off + pointer.len > size) return bad(`文件被截断（${size} < ${pointer.off + pointer.len}）`);
    // 虚拟偏移 → (段文件, 段内偏移)：ckpt 行由一次 _appendBatch 写进现役段，永不跨段。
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
    if (!segFile) return bad("检查点行跨段或越界");
    let checkpointLine;
    try {
      checkpointLine = Buffer.alloc(pointer.len);
      const fd = fs.openSync(segFile, "r");
      try { fs.readSync(fd, checkpointLine, 0, pointer.len, segOff); } finally { fs.closeSync(fd); }
    } catch (readError) { return bad(`读取检查点行失败：${readError.message}`); }
    if (checkpointLine.length && checkpointLine[checkpointLine.length - 1] === 0x0a) checkpointLine = checkpointLine.subarray(0, checkpointLine.length - 1);
    if (sha1(checkpointLine) !== pointer.sum) return bad("校验和不匹配（文件被改写/轮转）");
    let record;
    try { record = JSON.parse(checkpointLine.toString("utf8")); } catch { return bad("检查点行不是 JSON"); }
    if (!record || record.k !== "ckpt" || record.v !== CKPT_VERSION || record.rev !== pointer.rev) return bad("检查点行与指针不一致");
    const recBad = this._stateRecValid(record);
    if (recBad) return bad(recBad);
    return { off: pointer.off, len: pointer.len, end: pointer.off + pointer.len, sum: pointer.sum, rev: pointer.rev, record };
  },

  /** 当前房间的聚合状态（检查点 payload / 清单 state 同一份形态，见 _writeCheckpoint 与 _sealSegment）。 */
  _statePayload(room) {
    return {
      k: "ckpt",
      v: CKPT_VERSION,
      seq: 0, // 旧实现要求 seq 是数字（0 不会抬高 room.seq），且 k 未知 => 被忽略
      maxSeq: room.seq, // 真正的 seq 上限单独存（上面的 seq 只为旧实现兼容）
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

  /** 由 base 在房间对象上装好起点状态（清单 base 不动 room.ckpt：它不是检查点，
   *  但若同时探到检查点则把指针位置一并装上——_maybeCheckpoint 的间隔判据要用）。 */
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

  /** 本次打开要顺路补 state 的封存段序号集合：扫描会从段首完整经过、且清单条目缺 state 的段。 */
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

  /** 扫描经过一个封存段段尾时的清单 state 捕获：先把 indexContext 物化（_finishIndex），
   *  此刻房间聚合状态恰好就是该段末尾的状态，写进对位条目。 */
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

  /** 把校验过的检查点状态装回房间（不含尾扫描）：同步恢复与异步恢复共用，保证两条路径语义一致。 */
  _applyCheckpointState(room, checkpoint) {
    this._applyStateRec(room, checkpoint.record);
    room.ckpt = { off: checkpoint.off, len: checkpoint.len, end: checkpoint.end, sum: checkpoint.sum };
  },

  /** 只装聚合状态本身（不碰 room.ckpt 指针）：清单条目的 state 与检查点 record 同形态，共用这一份装回逻辑。 */
  _applyStateRec(room, record) {
    const superseded = unpackSeqs(record.superseded, record.maxSeq);
    if (!superseded) throw new Error("superseded 区间非法或超限"); // 防御：_readCheckpoint 已拦截，调用方会回退全量扫描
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
    this._trimSuperseded(room, true); // 旧版本检查点可能带了超过当前上限的集合：装回后立即裁到上限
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

  /** 从起点（检查点/清单 base）恢复：装回起点状态，然后只扫起点之后的尾巴（跨段）。
   *  同步恢复与异步恢复共用同一套起点语义。 */
  _restoreFromBase(room, base) {
    this._applyBase(room, base);
    let indexContext = this._newIndexCtx();
    indexContext = this._scanVirtual(room, base.end, indexContext);
    this._finishIndex(room, indexContext);
    return true;
  },

  // ---------- 异步索引引擎（R-4：首次打开走慢读；构造器预热与首次打开共用） ----------

  /** 启动（或复用在飞的）异步索引任务：把 [起点, 总量) 按段分块扫进一个暂存房间。
   *  起点 = 0（全量）或 base.end（检查点/清单恢复，状态先装进暂存房间）。完成后按"有没有占位
   *  房间等它"二选一落地：有 → 索引状态移植进占位房间 + journal 按序重放；没有（构造器
   *  预热）→ 结果进 _prewarmed 等首次打开接管（与旧预热完全同义，含 TTL/上限纪律）。
   *  扫描以 (段文件, 字节范围) 组织：封存段是独立范围、现役段是会增长的尾巴。 */
  _startIndexJob(roomId, layout, base) {
    const existing = this._indexJobs.get(roomId);
    if (existing) return existing;
    const staging = this._newRoom(roomId, layout.active.file);
    staging.dir = layout.dir;
    staging.segs = layout.sealed.map((sealedSegment) => ({ ...sealedSegment }));
    staging.sealedBytes = layout.sealedBytes;
    staging._segLines = -1; // 现役段是继承来的：行数未知，封存时按 \n 计数兜底（见 _sealSegment）
    staging._manifestEntries = base ? base.entries : layout.sealed.map(() => null);
    staging.dirSynced = true; // 索引只针对已存在的文件，目录项早就落过盘
    let plan = base || { kind: "none", end: 0, checkpoint: null, entries: staging._manifestEntries };
    if (plan.kind !== "none") {
      try {
        this._applyBase(staging, plan);
      } catch {
        plan = { kind: "none", end: 0, checkpoint: null, entries: staging._manifestEntries }; // 起点已校验过，走到这里只剩防御：退回全量计划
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

  /** 异步扫描虚拟范围 [from, total)：逐段走 _scanRangeAsync（256KB/块 + setImmediate 让出）。
   *  返回实际扫到的虚拟末尾；中途文件变短/任务取消时 < total，调用方回主循环重新对账。
   *  _captureNeed 命中的封存段在段尾捕获清单 state 并换新 indexContext（与 _scanVirtual 同口径）。 */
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
      // 先修半截尾行（与旧预热同一步）：修完才知道真实文件尾；起点计划只修起点之后的尾巴
      // （换算成现役段内的局部偏移；起点落在封存段时现役段整体都是尾巴）。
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
          // 索引期间文件被截断/轮转/删除：已扫的暂存状态整体作废，最多重来一次；再变就报错降级。
          if (job.restarts >= 1) throw new Error("文件在索引期间反复变化，索引作废");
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
        // 本 store 自己的写在索引期间全部排队不落盘，能让文件变长的只有外部写入：
        // 扫完后回到循环顶部对一次大小，长出来的新增段接着扫，不漏行。
        from = await this._scanVirtualAsync(job, from, total);
      }
    } catch (scanError) {
      job.error = scanError;
    }
    this._settleIndexJob(job);
  },

  /** 索引任务落地：成功 → 移植/记预热；失败 → 暂存房间标 indexPartial 后同样移植
   *  （与同步路径同义：快照报 truncated，房间降级为热缓存读写）；被取消 → 整体丢弃。 */
  _settleIndexJob(job) {
    if (this._indexJobs.get(job.id) === job) this._indexJobs.delete(job.id);
    const { staging } = job;
    try {
      if (!job.cancelled) {
        if (job.error) {
          this._markIndexFailed(staging, `索引建立失败：${job.error.message}`);
          console.warn("[store] 索引建立失败（该房间降级为热缓存读取）:", job.id, job.error.message);
        } else {
          this._finishIndex(staging, job.indexContext);
          if (!staging.rev) staging.rev = newRev();
          // 索引刚建完：暂存状态与盘面严格对齐，捕获为盘面状态（落地后封存不必重扫）。
          this._captureDiskState(staging);
          // 病态文件（没有完整换行边界）：扫出来的只是半份/空索引，不能当正常房交付。
          if (!job.tailOk) this._markIndexFailed(staging, "文件末行残缺且找不到完整换行边界");
          const ms = Date.now() - job.startedAt;
          const skipped = (staging._scanSkipped || 0) + job.indexContext.skipped;
          if (skipped || ms > 1000) {
            console.warn(`[store] 房间 ${job.id} 异步索引完成：seq=${staging.seq} 跳过坏记录=${skipped} 耗时=${ms}ms`);
          }
          // 扫描顺路补好的清单 state 落盘（重建降级路径的收尾，与同步打开同口径）。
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
          // 与同步 _room 同口径：全量扫完补检查点（minBytes:0）；起点恢复来的走默认阈值。
          this._maybeCheckpoint(live, job.base.kind === "none" ? { minBytes: 0 } : undefined);
        } else if (!job.error) {
          // 没人等它（构造器预热）：先补检查点（可能追加一行、改变文件大小），再记接管指纹。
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
      console.warn("[store] 索引任务落地异常:", job.id, settleError.message);
    } finally {
      job._resolve();
    }
  },

  /** 把暂存房间的索引状态整体移进占位房间（对象身份不变：注册表与调用方握的都是占位房间）。
   *  只移索引域；写缓冲/定时器/目录同步等运行时域占位房间自己就是权威（索引期间没有真实写入）。 */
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

  /** 索引在飞时写操作不许碰半份索引：一律按到达顺序记进 journal，索引落地后重放。
   *  返回 true 表示已排队，调用方直接给中性返回值（实时广播由重放后的既有补发路径覆盖）。 */
  _journalIfIndexing(room, operation) {
    if (!room || !room._indexing) return false;
    (room._journal || (room._journal = [])).push(operation);
    return true;
  },

  /** 重放一条排队操作：此时 _indexing 已清除，走的就是平时的真实路径（含锚点校验）。 */
  _replayJournalOp(room, operation) {
    try {
      if (operation.op === "record") this.record(room.id, operation.event);
      else if (operation.op === "toolEnd") this.recordToolEnd(room.id, operation.event);
      else if (operation.op === "remoteFailed") this.markRemoteFailed(room.id, operation.text, operation.cid, operation.h);
      else if (operation.op === "seed") this.seedOrMerge(room.id, operation.messages, { truncated: operation.truncated });
      else if (operation.op === "append") this.appendMessages(room.id, operation.base, operation.messages);
    } catch (replayError) {
      console.warn("[store] 索引期间排队的操作重放失败（跳过）:", room.id, operation.op, replayError.message);
    }
  },

  /** 取消在飞索引（reset/drop 用）：任务在下一个分块边界自行收尾，暂存结果整体丢弃。 */
  _cancelIndexJob(roomId) {
    const job = this._indexJobs.get(roomId);
    if (!job) return false;
    job.cancelled = true;
    this._indexJobs.delete(roomId);
    return true;
  },

  /** 磁盘记录 → 热缓存条目。msg 行是本模块写出的固定前缀格式时直接切片，省一次 stringify */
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
    // 不落盘时条数上限会丢掉没有磁盘副本的头部。只按字节从最旧丢，至少留一条。
    // 落盘时条数和字节都裁热缓存，超出 cacheSize 的记录由 snapshot 从磁盘补回。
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
   * 反向扫描：取 after < seq < before 的记录（新→旧），最多 limit 条、最多读 maxBytes 字节。
   * hasMore = 因 limit 截断；more = 因 maxBytes 提前停止、磁盘上还有更早的历史。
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
    // carry 保存"下一块开头那一行的前缀字节"，停留在 Buffer 域：整段连续字节一次性解码，
    // 不存在跨块字符损坏。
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

  /** 跨段反向扫描：从现役段到最旧封存段逐段调 _scanBack，结果拼接即全局新→旧
   *  （段内 seq 区间互不重叠且按段序递增）。hasMore/more 的口径与 _scanBack 一致，
   *  拿不准时往 true 标（调用方据此报 truncated，是安全方向）。未分段房间退化为单段直调。 */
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

  // ---------- 检查点 ----------

  /** 检查点里带的热缓存：最多 CKPT_RECENT_MAX 条，但保证最近 8 条消息在（tailHashes 默认窗口）。
   *  字节上限只裁更旧的条目；极端大消息宁可让检查点大一点，也不破坏"重启后尾哈希一致"。 */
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

  /** 上次检查点因过大被拒后的冷却期内，直接跳过（不整包 stringify、不写盘、不打日志）。 */
  _ckptCooling(room) {
    if (!room._ckptReject) return false;
    return this._now() - room._ckptReject.at < this.ckptRejectCooldownMs;
  },

  /** 到点才写：文件够大、且距上一个检查点又长了 ckptIntervalBytes。
   *  全量扫描后的首次写入用 minBytes:0（旧文件无论大小都补一个）；运行时默认走 ckptMinBytes。 */
  _maybeCheckpoint(room, { minBytes = this.ckptMinBytes } = {}) {
    if (!this.persist || room._ckptWriting || room._indexFailed || room.fileCapped) return false;
    if (this._ckptCooling(room)) return false;
    if (!room.seq && !room.msgCount) return false;
    // 大小与间隔都按虚拟口径：全段总字节、上个检查点的虚拟 end（分段前后语义一致）。
    let size = room.sealedBytes || 0;
    try { size += fs.statSync(room.file).size; } catch { return false; }
    if (size <= 0 || size < minBytes) return false;
    if (room.ckpt && size - room.ckpt.end < this.ckptIntervalBytes) return false;
    return this._writeCheckpoint(room);
  },

  /** 房文件末尾追加一行 {k:"ckpt",...}（含完整聚合状态 + 有界热缓存 + pending + superseded），
   *  fsync 成功后才原子更新 <room>.ckpt.json 指针。顺序保证任何时刻崩溃：旧指针仍指向旧检查点，
   *  多出来的 ckpt 行会被后续扫描当未知记录忽略。 */
  _writeCheckpoint(room) {
    if (!this.persist || room._ckptWriting || room._indexFailed || room.fileCapped) return false;
    if (this._ckptCooling(room)) return false; // 直接调用（测试/内部）也遵守冷却，避免绕过限频
    if (!room.rev || (!room.seq && !room.msgCount)) return false;
    room._ckptWriting = true;
    try {
      // 先落缓冲：检查点聚合的是"文件里已存在的记录 + 热缓存状态"，不能指向缺尾巴的状态。
      this._flush(room, { sync: true, allowCheckpoint: false });
      if (room.buf.length) return false; // 落盘失败，别写指向不完整状态的检查点
      const payload = JSON.stringify(this._statePayload(room));
      const lineBuf = Buffer.from(payload + "\n", "utf8");
      if (lineBuf.length > this.ckptPayloadMaxBytes) {
        const now = this._now();
        room._ckptReject = { at: now, bytes: lineBuf.length };
        // 日志也限频：冷却期内不会重试，正常情况下每次拒绝最多一行；注入时钟/手动调用也不刷屏。
        if (now - room._ckptRejectWarnAt >= this.ckptRejectCooldownMs) {
          room._ckptRejectWarnAt = now;
          console.warn(
            `[store] 房间 ${room.id} 检查点过大（${lineBuf.length} 字节 > ${this.ckptPayloadMaxBytes}），` +
              `跳过并在 ${Math.ceil(this.ckptRejectCooldownMs / 1000)}s 内不再重试`,
          );
        }
        return false;
      }
      const started = Date.now();
      // 检查点行也是追加写：同样要防半截写入。失败时已写完整的行不会重复、残行会被截掉。
      const appended = this._appendBatch(room, lineBuf, 1);
      if (!appended.ok) {
        if (appended.tooLarge) this._markFileCapped(room);
        console.warn("[store] 写检查点行失败（继续按文件追加/全量扫描）:", room.id, appended.error && appended.error.message);
        return false;
      }
      // fsync 失败时不推进指针：旧指针仍然有效，绝不能让指针指向可能断电丢失的行。
      if (!this._fsyncFile(room.file)) return false;
      this._noteAppended(room, [payload]);
      // _appendBatch 可能先修掉了残行，偏移必须用它回报的起点；指针存虚拟偏移
      // （封存段总字节 + 段内偏移），分段前后同一口径（见 _readCheckpoint）。
      const off = room.sealedBytes + appended.off;
      const sum = sha1(Buffer.from(payload, "utf8"));
      const pointer = { v: CKPT_VERSION, room: room.id, rev: room.rev, off, len: lineBuf.length, sum, at: Date.now() };
      if (!this._writeCheckpointPointer(room, pointer)) return false;
      room.ckpt = { off, len: lineBuf.length, end: off + lineBuf.length, sum };
      room._ckptReject = null;
      room._ckptRejectWarnAt = 0;
      const elapsedMs = Date.now() - started;
      if (elapsedMs > 200) console.warn(`[store] 房间 ${room.id} 写检查点较慢：${lineBuf.length} 字节 ${elapsedMs}ms`);
      return true;
    } catch (checkpointError) {
      console.warn("[store] 写检查点失败（继续按文件追加/全量扫描）:", room.id, checkpointError.message);
      return false;
    } finally {
      room._ckptWriting = false;
    }
  },

  /** 指针文件先写临时文件 + fsync + rename，避免半截 JSON 被当成有效指针。 */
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
      // rename 的目录项也要持久化。force：即使这个房间此前目录项已同步过，这次 rename 的
      // 目录项也必须单独落盘；失败时 dirSynced 保持 false，后续 flush 会按退避重试。
      this._syncRoomDir(room, { force: true });
      return true;
    } catch (pointerError) {
      console.warn("[store] 写检查点指针失败（保留旧指针）:", room.id, pointerError.message);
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
    // 删除目录项也要同步：掉电后旧指针不能"复活"。旧指针有 rev/sha1 校验，最坏只多一次全量扫描。
    if (removed) this._fsyncDir(path.dirname(file));
  },

  // ---------- 构造器异步预热 ----------

  /** "大且起点覆盖不足"的房间才预热：有检查点/清单 base 时打开本来只读尾巴，
   *  待扫字节（总量 − 起点覆盖）不够 prewarmMinBytes 的不预热。 */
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
    // 构造器预热不是"把整个 data 目录搬进内存"：最多保留 prewarmMaxRooms 个索引。
    // 按 mtime 从新到旧排，优先预热最近活跃的房间（最可能被马上打开），其余首次打开按大小索引。
    jobs.sort((left, right) => right.mtimeMs - left.mtimeMs || left.id.localeCompare(right.id));
    if (jobs.length > this.prewarmMaxRooms) {
      console.warn(
        `[store] 待预热房间 ${jobs.length} 个，超过上限 ${this.prewarmMaxRooms}，只预热最近活跃的 ${this.prewarmMaxRooms} 个`,
      );
    }
    this._prewarmPending += 1;
    (async () => {
      try {
        for (const spec of jobs) {
          if (this._prewarmed.size >= this.prewarmMaxRooms) break;
          if (this.rooms.has(spec.id) || this._prewarmed.has(spec.id)) continue;
          // 与首次打开共用同一套异步索引引擎（R-4）：预热 = 没人等的首次打开，结果进 _prewarmed；
          // 若首次打开已抢先起了同一个任务，等它即可，不另起重复扫描。逐个房间串行跑，避免 IO 争抢。
          const flying = this._indexJobs.get(spec.id);
          if (flying) { await flying.promise; continue; }
          try {
            await this._startIndexJob(spec.id, spec.layout, spec.base).promise;
          } catch (prewarmError) {
            console.warn("[store] 房间预热异常（首次打开时重新索引）:", spec.id, prewarmError.message);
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
