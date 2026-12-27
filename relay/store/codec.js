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

const FLUSH_BUF_MAX_BYTES = 64 * 1024 * 1024; // Buffer byte hard cap on write failures (prevents OOM)
const FLUSH_BUF_MAX_COUNT = 5000;             // Buffer entry hard cap on write failures (events keep arriving when disk is full)
const FLUSH_BATCH = 200;
const INDEX_REMOTE_WINDOW = 2000;             // Track supersede state only for the latest 2000 remotes during indexing
const MSG_PREFIX = /^\{"k":"msg","seq":(\d+),(?:"echoRef":\d+,)?"m":/;
/** Encrypted msg line prefix (crypto Phase 3, design section 4.1): the envelope
 *  fields follow seq and any private echoRef in pinned order (enc, role, h, ct), so the fast path can slice
 *  the frame-form envelope out of the stored line without a JSON round trip. */
const MSG_ENC_PREFIX = /^\{"k":"msg","seq":(\d+),(?:"echoRef":\d+,)?"enc":1,/;
const HMAC_HEX_RE = /^[0-9a-f]{64}$/;         // envelope h: HMAC-SHA256 hex
const ACK_FP_RE = /^[0-9a-f]{16}$/;           // content-key fingerprint (protocol limit contentKeyFpChars)
const CID_RE = /^[A-Za-z0-9_-]{1,64}$/;       // matches protocol limits.cidMax

// Ended-tool metadata: tiny, but a bad frame or runaway session must not grow memory unboundedly.
// Keep the latest 2000 entries per room by default (200 rolled terminal pills out of long sessions):
//  - Memory: ~2000 small objects per room, freed with idle eviction;
//  - Checkpoint: ~a few hundred KB, well below ckptPayloadMaxBytes (16MB) and bounded by TOOLMETA_CKPT_MAX;
//  - Disk: append-only lines consuming no message seq, cleaned up with room retention (default 30 days).
const TOOLMETA_MAX = 2000;
const TOOLMETA_CKPT_MAX = 10000; // Hard cap on toolMetas in a checkpoint (guards memory against corrupt checkpoints)
const TOOLMETA_ID_MAX = 200;     // Max toolCallId length; longer ids are dropped rather than truncated (truncation collides)
const TOOLMETA_FIELDS = ["isError", "exit_code", "wall_time_seconds", "termStatus", "endedAt"];

// Retry backoff after directory fsync failures: one failure must not mark a room permanently synced.
// Back off exponentially from 1s up to 60s so unsupported platforms avoid a syscall on every flush.
const DIR_FSYNC_RETRY_MIN_MS = 1000;
const DIR_FSYNC_RETRY_MAX_MS = 60 * 1000;

// Hard size cap per room file: unbounded appends could fill disk (retention sweep waits 30 days).
// Once reached, persistence stops while the in-memory hot cache keeps serving live streams; snapshots mark
// truncated based on distinct seq gaps. 0 disables the cap. Enforced per batch so half records are never written.
const ROOM_FILE_MAX_BYTES = 256 * 1024 * 1024;
// Soft-warning point for the room file cap: when a room's persisted bytes
// first reach this fraction of maxRoomFileBytes, the store logs one warning
// per room (and reports fileWarned via info()/capInfo()) while it keeps
// writing. The hard cap itself stays at 100% (see _markFileCapped).
const ROOM_FILE_WARN_RATIO = 0.8;

// Temp files for checkpoint pointers (<room>.ckpt.json.<pid>.<hex>.tmp) live only during one sync write;
// a hard kill leaves orphans, so startup removes files older than an hour to avoid touching active writers.
// Manifest files (<room>.index.json) use the same temp-file naming discipline.
const MIGRATION_PAGE_FILE = /^\.incoming!([\w.-]{1,128})![a-f0-9]{12}\.tmp$/;
const FIRST_BATCH_FILE = /^\.append!([\w.-]{1,128})![a-f0-9]{12}\.tmp$/;
const MIGRATION_ARTIFACT = /^\.migrate!([\w.-]{1,128})!([a-f0-9]{12})!(new|\d{4}\.jsonl|index\.json|ckpt\.json)\.tmp$/;
const CKPT_TMP_RE = /\.(?:ckpt|index)\.json\.\d+\.[0-9a-f]+\.tmp$/;
const CKPT_TMP_MAX_AGE_MS = 60 * 60 * 1000;

// Active segment sealing threshold: seal as <room>.NNNN.jsonl and start a fresh active file (see store.js header item 7).
// 8MB matches half the 16MB hot cache and the prewarm threshold: at ~210MB/s parse speed, one segment scans in ~40ms,
// and a 256MB room produces at most 32 segments. Override via opts.segmentMaxBytes (0 disables segmentation).
const SEGMENT_MAX_BYTES = 8 * 1024 * 1024;
const UNCLASSIFIED_SEG = "_\u672a\u5206\u7c7b"; // Fallback group name when device/cwd is unknown (escaped to preserve existing disk paths and test/store-segments.test.js)
const MANIFEST_VERSION = 1;

// ---------- Checkpoints (avoid O(file) sync blocking when opening long rooms) ----------
// Append a {k:"ckpt",...} line and store its offset/length/sha1 in <room>.ckpt.json.
// When valid, restart scans only after the checkpoint; if missing/corrupt/truncated/rotated, fall back to full scan.
// Older readers treat ckpt lines as seq 0 with an unknown k and ignore them.
// v2 checkpoints include toolMetas; v1 pointers are rejected so upgraded files scan once to load toolmeta lines.
const CKPT_VERSION = 2;
const CKPT_MIN_BYTES = 4 * 1024 * 1024;       // Skip checkpoints below this file size
const CKPT_INTERVAL_BYTES = 4 * 1024 * 1024;  // Write a new checkpoint after this much growth (bounds restart tail scan)
const PREWARM_MIN_BYTES = 8 * 1024 * 1024;    // Async prewarm only for large files lacking a valid checkpoint
const PREWARM_CHUNK = 256 * 1024;             // Prewarm chunk size: yields via setImmediate between chunks
const CKPT_RECENT_MAX = 64;                   // Max hot-cache items embedded in a checkpoint (for snapshots/tail hashes)
const CKPT_RECENT_MAX_BYTES = 512 * 1024;     // Contiguous recent payloads, without a minimum count
const CKPT_TAIL_HASHES = 8;                   // Independent of recent message sizes
const CKPT_PAYLOAD_MAX_BYTES = 16 * 1024 * 1024; // Skip checkpointing if pending/superseded grows too large (fall back to full scan)
const CKPT_REJECT_COOLDOWN_MS = 60 * 1000;    // Cooldown after an oversize rejection to avoid repeated full serialization
const PREWARM_MAX_ROOMS = 8;                  // Max prewarmed indexes kept in memory (each up to cacheMaxBytes)
const PREWARM_TTL_MS = 10 * 60 * 1000;        // Drop unopened prewarmed entries after this TTL; adopted entries follow room idle eviction
// Sync scan cap on first open (including checkpoint tail): <=1MB parses in a few ms, where async scheduling adds overhead.
// Larger scans use async chunked indexing (256KB chunks + setImmediate yield) so the event loop never stalls (R-4).
// Override via opts.syncScanMaxBytes (for tests / special deployments).
const SYNC_SCAN_MAX_BYTES = 1 * 1024 * 1024;
const SEQ_RANGE_MAX = 1000000;                // Shared pack/unpack cap: max seq span per [start,end] range
const SEQ_UNPACK_MAX = 5000000;               // Max total expanded superseded seqs per checkpoint (guards against corrupt files)
// superseded grows unboundedly on long-lived rooms (one seq per replaced echo), eventually exceeding ckptPayloadMaxBytes.
// Keep the most recent N seqs (default 20000 = 2x default maxSnapshotRecords=10000), trimming oldest with slack to avoid
// sorting on every drop during full indexing. Raising maxSnapshotRecords above 20000 may let trimmed echoes reappear.
const SUPERSEDED_MAX = 20000;
const SUPERSEDED_TRIM_SLACK = 500;
// Minimum overlap for truncated-snapshot fallback alignment: 1-2 overlapping summaries/tool results without timestamps
// collide easily and misalign unrelated branches. Below this threshold, reset and reseed instead of merging.
const TRUNC_FALLBACK_MIN_OVERLAP = 3;

/** Only these roles share the exact timestamp between live message_end and session entries (custom/summary entries stamp separately). */
const STAMPED_ROLES = new Set(["user", "assistant", "toolResult", "bashExecution"]);

function sha1(buf) {
  return crypto.createHash("sha1").update(buf).digest("hex");
}

/** Compress superseded seq numbers into [start,end] intervals to save space on disk.
 *  Splits ranges at SEQ_RANGE_MAX so pack output always passes unpack validation. */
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

/** Validate packed superseded ranges before allocating a Set. A smaller
 *  maxCount lets a reader select its recovery window. The format's hard
 *  limits still apply to the complete checkpoint. */
function packedSeqsValid(packed, maxSeq = Infinity, maxCount = SEQ_UNPACK_MAX) {
  if (!Array.isArray(packed)) return false;
  let total = 0;
  for (const range of packed) {
    if (!Array.isArray(range) || range.length !== 2) return false;
    const [rangeStart, rangeEnd] = range;
    if (!Number.isSafeInteger(rangeStart) || !Number.isSafeInteger(rangeEnd) || rangeStart <= 0 || rangeEnd < rangeStart || rangeEnd > maxSeq) return false;
    const rangeLength = rangeEnd - rangeStart + 1;
    if (rangeLength > SEQ_RANGE_MAX) return false;
    total += rangeLength;
    if (total > SEQ_UNPACK_MAX || total > maxCount) return false;
  }
  return true;
}

/** Expand packed superseded ranges; returns null if invalid or oversize (caller falls back to full scan). */
function unpackSeqs(packed, maxSeq = Infinity, maxCount = SEQ_UNPACK_MAX) {
  if (!packedSeqsValid(packed, maxSeq, maxCount)) return null;
  const expanded = new Set();
  for (const [rangeStart, rangeEnd] of packed) for (let sequenceNumber = rangeStart; sequenceNumber <= rangeEnd; sequenceNumber++) expanded.add(sequenceNumber);
  return expanded;
}

/** Client id for remote messages; invalid values are treated as absent. */
function cleanCid(value) {
  return typeof value === "string" && CID_RE.test(value) ? value : null;
}

/**
 * Allowlist for ended-tool metadata fields (shared by disk logs and catch-up replay).
 * Keeps only structured fields actually present on extension end frames -- never parses text or invents defaults.
 * Preserves extension field names exit_code / wall_time_seconds (converted to camelCase when emitting `tool_end_meta`).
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

/** True when two metadata objects have identical payload fields (caller ensures matching toolCallId). */
function toolMetaSame(left, right) {
  return TOOLMETA_FIELDS.every((field) => left[field] === right[field]);
}

/** Allow only safe characters in room id (prevents path traversal / odd filenames); double-checks server validation. */
function safeRoomId(id) {
  return typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(id) && id !== "." && id !== "..";
}

/** cwd -> workspace directory segment: matches attach.encodeCwdDir (trim slashes, replace [/\\:] with -, wrap with --),
 *  pure string transform only since the relay cannot realpath remote paths.
 *  Collisions (/a/b vs /a-b -> --a-b--) match pi itself; rooms are still separated by roomId.
 *  Long paths truncate with a hash suffix to stay within 255 bytes; empty/invalid returns null (unclassified). */
function encodeCwdSegment(cwd) {
  if (typeof cwd !== "string") return null;
  const raw = cwd.trim().replace(/[\\/]+$/, "");
  if (!raw) return null;
  const body = raw.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-");
  if (!body) return null;
  if (body.length + 4 <= 200) return `--${body}--`;
  return `--${body.slice(0, 160)}-${sha1(Buffer.from(raw, "utf8")).slice(0, 8)}--`;
}

/** deviceId -> device directory segment: keep verbatim if already safe (readability first),
 *  otherwise fall back to index.js safeKey. */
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

/** Content fingerprint: first 12 hex chars of sha1. Extension holds an identical copy (for append alignment); keep them in sync.
 *  Uses only the first 2048 chars of text so wire truncation of huge messages does not alter the fingerprint. */
function hashOf(message) {
  if (!message || typeof message !== "object") return "";
  const timestamp = STAMPED_ROLES.has(message.role) ? message.timestamp || "" : "";
  const raw = `${message.role}|${timestamp}|${contentText(message).slice(0, 2048)}`;
  return crypto.createHash("sha1").update(raw).digest("hex").slice(0, 12);
}

/** Whether hashOf actually includes a timestamp (true only for STAMPED_ROLES with a truthy timestamp).
 *  Truncated-snapshot fallback alignment requires at least one such message in the overlap window to avoid summary/tool collisions. */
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

/** A wrap is the only pointer to a room key. Two different room keys
 *  can be wrapped under the same account key. Never infer equality from
 *  the account fingerprint alone or fill a missing pointer by guessing. */
function sameEncMeta(stored, declaration) {
  return !!stored?.ackFp && !!stored.rckWrap &&
    stored.ackFp === declaration?.ackFp && stored.rckWrap === declaration.rckWrap;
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

/** An entry's serialized JSON never changes. Cache the UTF-8 size once for
 *  cache eviction, snapshots and checkpoints; don't persist derived sizes. */
function entryBytes(entry) {
  return entry.bytes ??= Buffer.byteLength(entry.json, "utf8");
}

function remoteJson(text, at, cid) {
  const message = { role: "user", remote: true, content: [{ type: "text", text }], timestamp: at };
  if (cid) message.cid = cid;
  return JSON.stringify(message);
}

/** True when a user message echoes this remote message (exact match, or trailing pi image hints only).
 *  Avoid bare startsWith so short text like "ok" does not falsely supersede "ok, I'm on it". */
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
  MIGRATION_PAGE_FILE,
  FIRST_BATCH_FILE,
  MIGRATION_ARTIFACT,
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
  CKPT_TAIL_HASHES,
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
  sameEncMeta,
  anchorOf,
  newRev,
  entryBytes,
  remoteJson,
  remoteEchoMatches,
};
