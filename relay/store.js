"use strict";
/**
 * RoomStore —— relay 的会话存储层（门面模块）。
 *
 * 解决八大核心问题：
 *   1. 服务器侧持久化：消息级记录追加落盘（data/rooms/.../<roomId>.jsonl），本机离线/重启后历史可读
 *   2. 缓存分级：落盘时热缓存保留最近 cacheSize 条且 ≤ cacheMaxBytes，快照从磁盘补齐；
 *      热缓存直接存已序列化的消息 JSON，快照 = 字符串拼接
 *   3. 增量同步：单调 seq + 持久化世代 rev，支持 viewer 增量重订阅与扩展尾部 append
 *   4. 低压力与耐久：200ms/200 条批量落盘 + fsync + 目录项 fsync + 残行修复与部分写重试
 *   5. 长房间检查点：{k:"ckpt"} 聚合行 + <room>.ckpt.json 虚拟偏移指针，重启只扫尾巴
 *   6. 异步分块索引与预热（R-4）：超过 SYNC_SCAN_MAX_BYTES 走 256KB/块 + setImmediate，
 *      并发写操作进 journal 排队重放，绝不阻塞事件循环
 *   7. 目录分组与日志分段：两级 <device>/<cwd> 分组、8MB 封存段 <room>.NNNN.jsonl、
 *      <room>.index.json 清单与 256MB 单房硬顶 + 80% 软告警
 *   8. 加密房间支持（阶段 0–4）：不透明信封存储、keyed HMAC 锚点与 echoH 取代、
 *      enc 元数据冷探针与 gate B 保护、原子迁移验证
 *
 * 模块划分（relay/store/）：
 *   - `./store/codec.js`    常量与纯编解码/校验/命名辅助函数
 *   - `./store/layout.js`   目录分组、定位器、平铺迁移、清单读写、起点探测与冷探针
 *   - `./store/indexing.js` 房间打开、同步/异步分块索引、检查点、预热队列与热缓存/倒扫
 *   - `./store/writes.js`   事件写入、toolmeta、封存/刷盘/fsync、重置/seed/迁移、清理与快照读取
 */
const fs = require("node:fs");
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
const layoutMethods = require("./store/layout");
const indexingMethods = require("./store/indexing");
const writeMethods = require("./store/writes");

/** Install method maps onto a class prototype with ES-class-equivalent descriptors. */
function installMethods(proto, ...methodMaps) {
  for (const methods of methodMaps) {
    for (const [name, fn] of Object.entries(methods)) {
      if (Object.prototype.hasOwnProperty.call(proto, name)) {
        throw new Error(`Duplicate RoomStore method: ${name}`);
      }
      Object.defineProperty(proto, name, {
        value: fn,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
  }
}

class RoomStore {
  /**
   * @param {string} dataDir 数据目录
   * @param {{cacheSize?:number, cacheMaxBytes?:number, flushIntervalMs?:number,
   *          toolMetaMax?:number, supersededMax?:number, persist?:boolean,
   *          ckptMinBytes?:number, ckptIntervalBytes?:number, ckptPayloadMaxBytes?:number,
   *          ckptRejectCooldownMs?:number, prewarmMinBytes?:number, prewarmMaxRooms?:number,
   *          prewarmTtlMs?:number, syncScanMaxBytes?:number, maxRoomFileBytes?:number,
   *          segmentMaxBytes?:number, prewarm?:boolean, onCapState?:(roomId:string) => void,
   *          now?:() => number}} opts
   */
  constructor(dataDir, opts = {}) {
    this.dir = dataDir;
    this.cacheSize = opts.cacheSize || 500;
    this.cacheMaxBytes = opts.cacheMaxBytes || 16 * 1024 * 1024;
    this.flushIntervalMs = opts.flushIntervalMs || 200;
    this.toolMetaMax = opts.toolMetaMax != null ? Math.max(1, Math.floor(opts.toolMetaMax)) : TOOLMETA_MAX;
    // 上限至少要盖住热缓存窗口：还留在 recent 里的 remote 被裁掉标志就会重新出现在快照里。
    this.supersededMax = opts.supersededMax != null
      ? Math.max(1, Math.floor(opts.supersededMax))
      : Math.max(SUPERSEDED_MAX, this.cacheSize * 2);
    // 默认不把对话正文写入 data/rooms。活跃会话仍在内存热缓存里转发；
    // persist=true（PI_REMOTE_PERSIST_TRANSCRIPTS）才追加落盘，行为与旧版一致。
    this.persist = !!opts.persist;
    this.ckptMinBytes = opts.ckptMinBytes != null ? opts.ckptMinBytes : CKPT_MIN_BYTES;
    this.ckptIntervalBytes = opts.ckptIntervalBytes != null ? opts.ckptIntervalBytes : CKPT_INTERVAL_BYTES;
    this.ckptPayloadMaxBytes = opts.ckptPayloadMaxBytes != null ? opts.ckptPayloadMaxBytes : CKPT_PAYLOAD_MAX_BYTES;
    this.ckptRejectCooldownMs = opts.ckptRejectCooldownMs != null ? opts.ckptRejectCooldownMs : CKPT_REJECT_COOLDOWN_MS;
    this.prewarmMinBytes = opts.prewarmMinBytes != null ? opts.prewarmMinBytes : PREWARM_MIN_BYTES;
    this.prewarmMaxRooms = opts.prewarmMaxRooms != null ? Math.max(1, opts.prewarmMaxRooms) : PREWARM_MAX_ROOMS;
    this.prewarmTtlMs = opts.prewarmTtlMs != null ? opts.prewarmTtlMs : PREWARM_TTL_MS;
    // 首次打开同步扫描上限（见 SYNC_SCAN_MAX_BYTES）：超过就走异步分块索引。
    this.syncScanMaxBytes = opts.syncScanMaxBytes != null
      ? Math.max(0, Math.floor(opts.syncScanMaxBytes))
      : SYNC_SCAN_MAX_BYTES;
    // 房文件本体上限：默认 256MB；0 关闭（测试/特殊部署可用）。分段后按全段总和判。
    this.maxRoomFileBytes = opts.maxRoomFileBytes != null
      ? Math.max(0, Math.floor(opts.maxRoomFileBytes))
      : ROOM_FILE_MAX_BYTES;
    // 现役段封存阈值（见 SEGMENT_MAX_BYTES）；0 = 不分段（房文件保持单文件形态）。
    this.segmentMaxBytes = opts.segmentMaxBytes != null
      ? Math.max(0, Math.floor(opts.segmentMaxBytes))
      : SEGMENT_MAX_BYTES;
    // 房间定位器：id -> {deviceId, cwd} | null，由 Rooms.bindStore 经 setLocator 接入；
    // 没接入（单元测试/工具直连）时不分组、不迁移，房文件平铺在 this.dir（旧形态）。
    this._locator = null;
    // 房间 id -> 已定格的房文件目录（分组目录或 this.dir）。进程内定格不漂移：
    // 房间的家一旦定下，cwd 后来变了也不搬正在用的文件（重启后按新定位重新解析）。
    this._roomDirs = new Map();
    this._migrationDone = false;
    // 可注入时钟：检查点冷却与预热 TTL 的测试用；生产走 Date.now。
    this._now = typeof opts.now === "function" ? opts.now : Date.now;
    this.prewarm = this.persist && opts.prewarm !== false;
    this.rooms = new Map();
    // 目录 fsync 失败只告警一次：Windows/个别文件系统不支持，不能每次 flush 都刷屏。
    this._dirFsyncWarned = false;
    // 预热完成但还没被 _room() 打开的索引；_room() 直接接管，省掉首次同步全量扫描。
    this._prewarmed = new Map();
    // 异步索引任务登记表（R-4）：构造器预热与首次打开共用同一引擎，一房最多一个在飞任务。
    this._indexJobs = new Map();
    // Disk-probe cache for encInfo() on rooms that are not loaded yet:
    // roomId -> {sig, meta}; sig pins the first segment's (mtime, size) + total size.
    this._encProbeCache = new Map();
    // Same style of probe cache for capInfo() on unloaded rooms:
    // roomId -> {sig, cap}; sig pins the active segment's (mtime, size) + total size.
    this._capProbeCache = new Map();
    // Optional observer for cap-state transitions (soft warning latched /
    // hard cap latched): Rooms.bindStore hooks it to rebroadcast room_list so
    // viewers learn the new fileWarned/fileCapped flags without reconnecting.
    this.onCapState = typeof opts.onCapState === "function" ? opts.onCapState : null;
    this._prewarmScheduled = false;
    this._prewarmPending = 0;
    this._prewarmWaiters = [];
    fs.mkdirSync(this.dir, { recursive: true });
    // 启动清理上次异常退出留下的检查点临时文件孤儿（异步、廉价：只枚举文件名，不读文件内容）。
    setImmediate(() => {
      try {
        this._cleanupOrphanTemps();
      } catch (cleanupError) {
        console.warn("[store] 清理检查点临时文件失败:", cleanupError.message);
      }
    });
    if (this.prewarm) {
      this._prewarmScheduled = true;
      // 构造器绝不做 O(file) 工作：把目录枚举与分块扫描都推迟到事件循环里。
      setImmediate(() => {
        this._prewarmScheduled = false;
        try {
          this._prewarmAll();
        } catch (prewarmError) {
          console.warn("[store] 构造器预热启动失败:", prewarmError.message);
          this._notifyPrewarm();
        }
      });
    }
  }
}

installMethods(RoomStore.prototype, layoutMethods, indexingMethods, writeMethods);

module.exports = {
  RoomStore,
  hashOf,
  contentText,
  remoteEchoMatches,
  cleanCid,
  encodeCwdSegment,
  deviceSegment,
  SEGMENT_MAX_BYTES,
  UNCLASSIFIED_SEG,
};
