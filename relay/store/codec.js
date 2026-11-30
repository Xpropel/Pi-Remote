"use strict";
/**
 * relay/store/codec.js — RoomStore constants and pure codecs/helpers.
 *
 * Holds all storage constants (limits, thresholds, regexes, protocol versions)
 * and stateless helper functions shared across layout, indexing, write, and
 * external callers:
 *   - sequence range packing / validation / unpacking (superseded seq sets)
 *   - message/envelope anchors (hashOf, anchorOf, isEnvelope, cleanEchoH)
 *   - record & envelope serialization (envelopeFrameJson, remoteJson, remoteEnvelopeJson)
 *   - metadata sanitizers (cleanCid, cleanToolMeta, cleanEncMeta, encMetaOf)
 *   - directory/room naming helpers (safeRoomId, encodeCwdSegment, deviceSegment)
 */
const crypto = require("node:crypto");
const { safeKey } = require("../index");
const PROTOCOL = require("../protocol.json");

const WRAPPED_KEY_MAX_BYTES = PROTOCOL.limits.wrappedKeyMaxBytes;

const FLUSH_BUF_MAX_BYTES = 64 * 1024 * 1024; // 落盘失败时的缓冲硬顶（防 OOM）
const FLUSH_BUF_MAX_COUNT = 5000;             // 落盘失败时的缓冲条数硬顶（磁盘满时事件仍在灌入）
const FLUSH_BATCH = 200;
const INDEX_REMOTE_WINDOW = 2000;             // 索引时只为最近 2000 条 remote 维护取代关系
const MSG_PREFIX = /^\{"k":"msg","seq":(\d+),"m":/;
/** Encrypted msg line prefix (crypto Phase 3, design section 4.1): the envelope
 *  fields follow seq in pinned order (enc, role, h, ct), so the fast path can slice
 *  the frame-form envelope out of the stored line without a JSON round trip. */
const MSG_ENC_PREFIX = /^\{"k":"msg","seq":(\d+),"enc":1,/;
const HMAC_HEX_RE = /^[0-9a-f]{64}$/;         // envelope h: HMAC-SHA256 hex
const ACK_FP_RE = /^[0-9a-f]{16}$/;           // content-key fingerprint (protocol limit contentKeyFpChars)
const CID_RE = /^[A-Za-z0-9_-]{1,64}$/;       // 与协议 limits.cidMax 一致

// ended-tool 元数据：很小，但也不能让一条坏帧/异常会话无限占内存。
// 默认每房保留最近 2000 条（旧的 200 条上限会让长会话的终端胶囊历史持续滚出）：
//  - 内存：约 2000 个几字段小对象/房间，随房间空闲淘汰一起释放；
//  - 检查点：2000 条约几百 KB，远低于 ckptPayloadMaxBytes(16MB)，且受 TOOLMETA_CKPT_MAX 硬顶保护；
//  - 磁盘：仍按追加行记录，不占消息 seq，随房间文件保留期（默认 30 天）一起清理。
const TOOLMETA_MAX = 2000;
const TOOLMETA_CKPT_MAX = 10000; // 检查点里 toolMetas 的条数硬顶（防损坏检查点把内存撑爆）
const TOOLMETA_ID_MAX = 200;     // toolCallId 长度上限；超长不截断（截断会错位），直接不记
const TOOLMETA_FIELDS = ["isError", "exit_code", "wall_time_seconds", "termStatus", "endedAt"];

// 目录项 fsync 失败后的重试退避：一次失败不能把房间永久标成"目录已同步"（耐久就没下文了）。
// 失败后 1s 起按 2 倍退避重试（上限 60s）：不支持目录 fsync 的平台仍有重试，但不会每次 flush 都付 syscall。
const DIR_FSYNC_RETRY_MIN_MS = 1000;
const DIR_FSYNC_RETRY_MAX_MS = 60 * 1000;

// 房文件本体硬上限（单房）：正文只追加不限制会吃光磁盘（保留期清理要等 30 天才有机会）。
// 到顶后停止落盘，内存热缓存继续服务实时流；快照按 distinct seq 缺口标记 truncated。
// 0 = 关闭上限。上限按"整批不越过"判：宁可直接丢掉这一批（内存还在），也不写出半条记录。
const ROOM_FILE_MAX_BYTES = 256 * 1024 * 1024;
// Soft-warning point for the room file cap: when a room's persisted bytes
// first reach this fraction of maxRoomFileBytes, the store logs one warning
// per room (and reports fileWarned via info()/capInfo()) while it keeps
// writing. The hard cap itself stays at 100% (see _markFileCapped).
const ROOM_FILE_WARN_RATIO = 0.8;

// 检查点指针临时文件（<room>.ckpt.json.<pid>.<hex>.tmp）只在一次同步写路径内存活，
// 进程被强杀会留下孤儿；启动时只清理一小时以前的，避免误删另一个进程正在写的临时文件。
// 清单文件（<room>.index.json）用同一套临时文件纪律，一并覆盖。
const CKPT_TMP_RE = /\.(?:ckpt|index)\.json\.\d+\.[0-9a-f]+\.tmp$/;
const CKPT_TMP_MAX_AGE_MS = 60 * 60 * 1000;

// 现役段封存阈值：写满即封存为 <room>.NNNN.jsonl 再开新现役段（见 store.js 文件头第 8 条）。
// 8MB 的来历：与既有常量同锚——热缓存上限 16MB 的一半、构造器预热阈值同为 8MB；
// 按实测纯解析 ~210MB/s 估算，单段全扫约 40ms，是"尾段现扫"可接受的上界；
// 同时 256MB 总量上限下段数最多 32 个，目录枚举/清单体积都还克制。可经 opts.segmentMaxBytes 覆盖，0 = 关闭分段。
const SEGMENT_MAX_BYTES = 8 * 1024 * 1024;
const UNCLASSIFIED_SEG = "_未分类"; // 设备/cwd 无从考证时的分组段名
const MANIFEST_VERSION = 1;

// ---------- 检查点（长房间首次打开不再 O(file) 同步阻塞） ----------
// 房文件末尾追加 {k:"ckpt",...} 行，旁边 <room>.ckpt.json 存该行的偏移/长度/sha1。
// 指针有效时重启只从检查点行之后读到文件尾；指针缺失/损坏/文件截断/轮转则回退一次全量扫描并补检查点。
// 旧实现看到 ckpt 行：seq 是数字（0）不会计坏行，k 不是 msg/remote 不会交付，等价于忽略。
// v2 起检查点带 toolMetas；v1 指针一律判无效 → 旧文件首次升级会全量扫描一次（toolmeta 行同时被装载）。
const CKPT_VERSION = 2;
const CKPT_MIN_BYTES = 4 * 1024 * 1024;       // 文件小于此值不写检查点（长房间才有收益）
const CKPT_INTERVAL_BYTES = 4 * 1024 * 1024;  // 距上一个检查点再长这么多才写新的（限制重启尾读）
const PREWARM_MIN_BYTES = 8 * 1024 * 1024;    // 构造器只给"大且无有效检查点"的文件做异步预热
const PREWARM_CHUNK = 256 * 1024;             // 预热每块字节数：块间 setImmediate 让事件循环可调度
const CKPT_RECENT_MAX = 64;                   // 检查点内热缓存最多带多少条（重启后快照/尾 hash 用）
const CKPT_RECENT_MAX_BYTES = 512 * 1024;     // ...但至少保留最近 CKPT_RECENT_MIN_MSGS 条消息
const CKPT_RECENT_MIN_MSGS = 8;
const CKPT_PAYLOAD_MAX_BYTES = 16 * 1024 * 1024; // pending/superseded 太大就放弃写检查点（继续全量扫描）
const CKPT_REJECT_COOLDOWN_MS = 60 * 1000;    // 检查点过大被拒后 60s 内不再整包序列化重试（忙房间防刷日志/CPU）
const PREWARM_MAX_ROOMS = 8;                  // 预热索引最多保留几个房间：每个最长 cacheMaxBytes，防大量超大房间占内存
const PREWARM_TTL_MS = 10 * 60 * 1000;        // 未被打开的预热结果最多保留这么久，过期丢弃（首次打开按大小重新索引）；已被打开接管的索引不受此 TTL 支配
// 首次打开（含检查点尾巴）的同步扫描上限：≤1MB 的 JSON.parse 只有数毫秒，异步分块的调度开销
// 反而更大；超过这个量级就走异步分块索引（256KB/块 + setImmediate 让出），事件循环不再被整本
// 账冻住数秒（R-4）。阈值可经 opts.syncScanMaxBytes 覆盖（测试/特殊部署用）。
const SYNC_SCAN_MAX_BYTES = 1 * 1024 * 1024;
const SEQ_RANGE_MAX = 1000000;                // pack/unpack 共用：单个 [start,end] 最多覆盖多少个 seq
const SEQ_UNPACK_MAX = 5000000;               // 单个检查点展开后的 superseded 总数上限（防损坏检查点把内存撑爆）
// superseded 是无界长集合：每条被取代的回显都留一个 seq，长命房会线性膨胀，最终检查点超过
// ckptPayloadMaxBytes 被永久拒绝。这里按“最近多少个 seq”保留：默认 20000 覆盖默认快照窗口
// (maxSnapshotRecords=10000) 的两倍；超出后按 seq 从旧到新裁掉多余的（有容差，避免全量索引时
// 每条 drop 都排序）。注意：若部署把 maxSnapshotRecords 调到 20000 以上，被裁掉标志的旧回显
// 可能重新出现在全量快照里——这是“有界内存/检查点”换来的固定边界，默认配置不受影响。
const SUPERSEDED_MAX = 20000;
const SUPERSEDED_TRIM_SLACK = 500;
// 截断快照的兜底对齐门槛：只重叠 1~2 条时摘要/工具结果的 hash（不含时间戳）极易撞车，
// 会把异分支历史误判成“已对齐”。低于门槛一律 reset 重新种入（不合并）。
const TRUNC_FALLBACK_MIN_OVERLAP = 3;

/** 只有这些角色的 timestamp 在实时 message_end 与会话条目里是同一个值（custom/摘要条目落盘时另取时间） */
const STAMPED_ROLES = new Set(["user", "assistant", "toolResult", "bashExecution"]);

function sha1(buf) {
  return crypto.createHash("sha1").update(buf).digest("hex");
}

/** superseded 的 seq 集合压成 [start,end] 区间数组：连续 seq 很常见，落盘体积远小于逐个数字。
 *  单个区间不超过 SEQ_RANGE_MAX 就强制切段，保证 pack 的输出一定能通过 unpack 的上限校验。 */
function packSeqs(supersededSet) {
  const sequenceNumbers = [];
  for (const sequenceNumber of supersededSet) if (Number.isInteger(sequenceNumber) && sequenceNumber > 0) sequenceNumbers.push(sequenceNumber);
  sequenceNumbers.sort((left, right) => left - right);
  const packed = [];
  for (const sequenceNumber of sequenceNumbers) {
    const lastRange = packed[packed.length - 1];
    if (lastRange && sequenceNumber === lastRange[1] + 1 && lastRange[1] - lastRange[0] + 1 < SEQ_RANGE_MAX) lastRange[1] = sequenceNumber;
    else packed.push([sequenceNumber, sequenceNumber]);
  }
  return packed;
}

/** 校验 packed superseded 的结构与规模；不分配 Set。maxSeq 用于拦越界 seq。
 *  与 packSeqs 的切段规则对称：本版本写出的检查点一定合法；旧版本/损坏的过大区间回退全量扫描。 */
function packedSeqsValid(packed, maxSeq = Infinity) {
  if (!Array.isArray(packed)) return false;
  let total = 0;
  for (const range of packed) {
    if (!Array.isArray(range) || range.length !== 2) return false;
    const [rangeStart, rangeEnd] = range;
    if (!Number.isInteger(rangeStart) || !Number.isInteger(rangeEnd) || rangeStart <= 0 || rangeEnd < rangeStart || rangeEnd > maxSeq) return false;
    const rangeLength = rangeEnd - rangeStart + 1;
    if (rangeLength > SEQ_RANGE_MAX) return false;
    total += rangeLength;
    if (total > SEQ_UNPACK_MAX) return false;
  }
  return true;
}

/** 展开 packed superseded；非法/超限返回 null（由调用方回退全量扫描，绝不静默丢一部分）。 */
function unpackSeqs(packed, maxSeq = Infinity) {
  if (!packedSeqsValid(packed, maxSeq)) return null;
  const expanded = new Set();
  for (const [rangeStart, rangeEnd] of packed) for (let sequenceNumber = rangeStart; sequenceNumber <= rangeEnd; sequenceNumber++) expanded.add(sequenceNumber);
  return expanded;
}

/** 远程消息的客户端 id；不合法的当没带 */
function cleanCid(value) {
  return typeof value === "string" && CID_RE.test(value) ? value : null;
}

/**
 * ended-tool 元数据字段白名单（落盘记录与补发共用的规范形态）。
 * 只收扩展 end 帧里真实存在的结构化字段，不解析文本、不补默认值；非法/缺失字段直接不带。
 * 字段名沿用扩展帧：exit_code / wall_time_seconds（relay 发 `tool_end_meta` 时再转 camelCase）。
 */
function cleanToolMeta(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = raw.toolCallId;
  if (typeof id !== "string" || !id || id.length > TOOLMETA_ID_MAX) return null;
  const meta = { toolCallId: id };
  if (typeof raw.isError === "boolean") meta.isError = raw.isError;
  if (typeof raw.exit_code === "number" && Number.isFinite(raw.exit_code)) meta.exit_code = raw.exit_code;
  if (typeof raw.wall_time_seconds === "number" && Number.isFinite(raw.wall_time_seconds)) {
    meta.wall_time_seconds = raw.wall_time_seconds;
  }
  if (raw.termStatus === "timeout" || raw.termStatus === "aborted") meta.termStatus = raw.termStatus;
  if (typeof raw.endedAt === "number" && Number.isFinite(raw.endedAt) && raw.endedAt > 0) meta.endedAt = raw.endedAt;
  return meta;
}

/** 两条元数据的业务字段完全相同（toolCallId 由调用方保证相同）。 */
function toolMetaSame(left, right) {
  return TOOLMETA_FIELDS.every((field) => left[field] === right[field]);
}

/** room id 只允许安全字符（防路径穿越/怪文件名）；调用方（server）已校验，这里双保险 */
function safeRoomId(id) {
  return typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(id) && id !== "." && id !== "..";
}

/** cwd → 工作区目录段：与 attach.encodeCwdDir 同一条编码规则（去首尾斜杠、[/\\:] 换 -、包 --），
 *  但只做纯字符串变换——relay 拿不到远端设备的真实路径，做不了 realpath/符号链接解析。
 *  编码撞车（/a/b 与 /a-b 同为 --a-b--）与 pi 本身一致：只是同组，房文件按 roomId 区分，不冲突。
 *  超长路径截断加 hash 后缀，防单段目录名越过文件系统 255 字节上限。空/非法返回 null（归未分类）。 */
function encodeCwdSegment(cwd) {
  if (typeof cwd !== "string") return null;
  const raw = cwd.trim().replace(/[\\/]+$/, "");
  if (!raw) return null;
  const body = raw.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-");
  if (!body) return null;
  if (body.length + 4 <= 200) return `--${body}--`;
  return `--${body.slice(0, 160)}-${sha1(Buffer.from(raw, "utf8")).slice(0, 8)}--`;
}

/** deviceId → 设备目录段：本身就是安全字符集时原样用（目录可读性优先），
 *  否则退回 index.js 给设备文件命名用的 safeKey（同项目既有口径）。 */
function deviceSegment(deviceId) {
  const raw = String(deviceId == null ? "" : deviceId);
  if (/^[A-Za-z0-9._-]+$/.test(raw) && raw !== "." && raw !== "..") return raw;
  return safeKey(raw);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function contentText(message) {
  const content = message && message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && block.type === "text" ? block.text || "" : block && block.type === "toolCall" ? `[tool:${block.name}]` : ""))
      .join("");
  }
  if (message && typeof message.summary === "string") return message.summary;
  if (message && typeof message.output === "string") return `${message.command || ""}\n${message.output}`;
  return "";
}

/** 内容指纹：sha1 前 12 位。扩展侧有逐字相同的实现（append 模式对齐用），改这里必须同步改扩展。
 *  只取文本前 2048 字符：超大消息过线时被截断（保留头部），指纹不能跟着变 */
function hashOf(message) {
  if (!message || typeof message !== "object") return "";
  const timestamp = STAMPED_ROLES.has(message.role) ? message.timestamp || "" : "";
  const raw = `${message.role}|${timestamp}|${contentText(message).slice(0, 2048)}`;
  return crypto.createHash("sha1").update(raw).digest("hex").slice(0, 12);
}

/** hash 是否真的把时间戳算进去了：只有 STAMPED_ROLES 且 timestamp 非空才满足。
 *  截断快照兜底对齐要求重叠窗口里至少有一条这样的消息，否则同内容摘要/工具结果会撞 hash。 */
function hashPinsTimestamp(message) {
  return !!message && STAMPED_ROLES.has(message.role) && !!message.timestamp;
}

/** Frame/record envelope shape (crypto Phase 3, design section 4.1): {enc:1, role, h, ct}.
 *  The relay never decrypts: it only checks the shape, stores the envelope verbatim,
 *  and compares h values for anchoring and remote supersede. */
function isEnvelope(value) {
  return !!value && typeof value === "object" && value.enc === 1 &&
    typeof value.role === "string" && !!value.role &&
    typeof value.h === "string" && HMAC_HEX_RE.test(value.h) &&
    typeof value.ct === "string" && value.ct.length > 0;
}

/** Optional remote-echo supersede HMAC on encrypted user envelopes (M-8). */
function cleanEchoH(value) {
  return typeof value === "string" && HMAC_HEX_RE.test(value) ? value : null;
}

/** The envelope as delivered inside frames / snapshot items: {enc:1, role, h, ct}. */
function envelopeFrameJson(envelope) {
  return JSON.stringify({ enc: 1, role: envelope.role, h: envelope.h, ct: envelope.ct });
}

/** Snapshot item for an encrypted remote record: the envelope plus the remote
 *  marker fields the plaintext form carries (role/timestamp/cid stay readable). */
function remoteEnvelopeJson(record) {
  const envelopeObject = { enc: 1, role: "user", remote: true };
  if (typeof record.at === "number" && Number.isFinite(record.at)) envelopeObject.timestamp = record.at;
  envelopeObject.h = record.h;
  envelopeObject.ct = record.ct;
  const cid = cleanCid(record.cid);
  if (cid) envelopeObject.cid = cid;
  return JSON.stringify(envelopeObject);
}

/** The envelope fields of a remote_message event ({enc:1, h, ct} flattened onto
 *  the event by the extension), or null when the event is a plaintext remote. */
function remoteEnvelopeOf(event) {
  if (!event || event.enc !== 1) return null;
  if (typeof event.h !== "string" || !HMAC_HEX_RE.test(event.h)) return null;
  if (typeof event.ct !== "string" || !event.ct) return null;
  return { h: event.h, ct: event.ct };
}

/** Validate an enc-room declaration {ackFp, rckWrap} (design section 5 room meta).
 *  rckWrap is an opaque base64 blob for the relay: only its length is checked
 *  (protocol limit wrappedKeyMaxBytes); it is never parsed or logged. */
function cleanEncMeta(raw) {
  if (!raw || typeof raw !== "object") return null;
  const ackFp = typeof raw.ackFp === "string" ? raw.ackFp : "";
  const rckWrap = typeof raw.rckWrap === "string" ? raw.rckWrap : "";
  if (!ACK_FP_RE.test(ackFp)) return null;
  if (!rckWrap || rckWrap.length > WRAPPED_KEY_MAX_BYTES) return null;
  return { enc: 1, ackFp, rckWrap };
}

/** The enc subset of a room's metaExtra ({enc:1, ackFp?, rckWrap?}), or null for
 *  plaintext rooms. Fields that fail validation are dropped, never trusted. */
function encMetaOf(metaExtra) {
  if (!metaExtra || metaExtra.enc !== 1) return null;
  const encMeta = { enc: 1 };
  if (typeof metaExtra.ackFp === "string" && ACK_FP_RE.test(metaExtra.ackFp)) encMeta.ackFp = metaExtra.ackFp;
  if (typeof metaExtra.rckWrap === "string" && metaExtra.rckWrap.length <= WRAPPED_KEY_MAX_BYTES) {
    encMeta.rckWrap = metaExtra.rckWrap;
  }
  return encMeta;
}

/** Alignment anchor for a snapshot item: envelopes anchor on their keyed h,
 *  plaintext messages on hashOf (design section 4.1 — the relay compares the
 *  extension-supplied h for enc rooms, it can never recompute it). */
function anchorOf(item) {
  return isEnvelope(item) ? item.h : hashOf(item);
}

function newRev() {
  return crypto.randomBytes(6).toString("hex");
}

function remoteJson(text, at, cid) {
  const message = { role: "user", remote: true, content: [{ type: "text", text }], timestamp: at };
  if (cid) message.cid = cid;
  return JSON.stringify(message);
}

/** user 消息是否就是这条 remote 回显。精确相等，或只在末尾多了 pi 的图片提示。
 *  不能用裸 startsWith：短文本 "ok" 会把 "ok, 我来处理" 误判成已送达。 */
function remoteEchoMatches(remoteText, userText) {
  if (typeof remoteText !== "string" || typeof userText !== "string") return false;
  if (userText === remoteText) return true;
  if (!remoteText || !userText.startsWith(remoteText)) return false;
  const rest = userText.slice(remoteText.length);
  if (!rest.startsWith("\n\n")) return false;
  const lines = rest.slice(2).split("\n");
  return lines.length > 0 && lines.every((line) => line.startsWith("[Image"));
}

module.exports = {
  WRAPPED_KEY_MAX_BYTES,
  FLUSH_BUF_MAX_BYTES,
  FLUSH_BUF_MAX_COUNT,
  FLUSH_BATCH,
  INDEX_REMOTE_WINDOW,
  MSG_PREFIX,
  MSG_ENC_PREFIX,
  HMAC_HEX_RE,
  ACK_FP_RE,
  CID_RE,
  TOOLMETA_MAX,
  TOOLMETA_CKPT_MAX,
  TOOLMETA_ID_MAX,
  TOOLMETA_FIELDS,
  DIR_FSYNC_RETRY_MIN_MS,
  DIR_FSYNC_RETRY_MAX_MS,
  ROOM_FILE_MAX_BYTES,
  ROOM_FILE_WARN_RATIO,
  CKPT_TMP_RE,
  CKPT_TMP_MAX_AGE_MS,
  SEGMENT_MAX_BYTES,
  UNCLASSIFIED_SEG,
  MANIFEST_VERSION,
  CKPT_VERSION,
  CKPT_MIN_BYTES,
  CKPT_INTERVAL_BYTES,
  PREWARM_MIN_BYTES,
  PREWARM_CHUNK,
  CKPT_RECENT_MAX,
  CKPT_RECENT_MAX_BYTES,
  CKPT_RECENT_MIN_MSGS,
  CKPT_PAYLOAD_MAX_BYTES,
  CKPT_REJECT_COOLDOWN_MS,
  PREWARM_MAX_ROOMS,
  PREWARM_TTL_MS,
  SYNC_SCAN_MAX_BYTES,
  SEQ_RANGE_MAX,
  SEQ_UNPACK_MAX,
  SUPERSEDED_MAX,
  SUPERSEDED_TRIM_SLACK,
  TRUNC_FALLBACK_MIN_OVERLAP,
  STAMPED_ROLES,
  sha1,
  packSeqs,
  packedSeqsValid,
  unpackSeqs,
  cleanCid,
  cleanToolMeta,
  toolMetaSame,
  safeRoomId,
  encodeCwdSegment,
  deviceSegment,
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
  encMetaOf,
  anchorOf,
  newRev,
  remoteJson,
  remoteEchoMatches,
};
