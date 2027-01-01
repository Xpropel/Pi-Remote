"use strict";

// Optional offline inspection of the bytes already being verified. Keep
// only aggregate counts, never report paths, session IDs or message text.
const { safeRoomId, CKPT_PAYLOAD_MAX_BYTES } = require("./store/codec");
const { validRecordBody } = require("./store/recovery");
const { numberedActiveId, activeFileName } = require("./store/fileNames");
const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * @typedef {ReturnType<typeof historyReport>} Report
 * @typedef {{seq: number, messages: number, rev?: string, segment: number, flagged: boolean}} Transcript
 * @typedef {"sequenceBreaks" | "checkpointMismatches" | "invalidRecords" | "segmentBreaks" |
 *   "oversizedRecords" | "unfinishedLines"} Issue
 */
function historyReport() {
  return {
    transcripts: 0, files: 0, messages: 0, checkpoints: 0, needsReview: 0,
    sequenceBreaks: 0, checkpointMismatches: 0, invalidRecords: 0, segmentBreaks: 0,
    oversizedRecords: 0, unfinishedLines: 0,
  };
}

/** @param {Report} report @param {Transcript} room @param {Issue} kind */
function flag(report, room, kind) {
  if (!room.flagged) report.needsReview++;
  room.flagged = true;
  report[kind]++;
}

/** Match the store's physical ordering. Remote echoes use a sequence
 * number but never count toward the Pi message total. A checkpoint is
 * evidence to compare, never a starting position for this check.
 * @param {Report} report @param {Transcript} room @param {Buffer} bytes
 */
function record(report, room, bytes) {
  let row;
  try {
    const text = utf8.decode(bytes).trim();
    if (!text) return;
    row = JSON.parse(text);
  } catch { return flag(report, room, "invalidRecords"); }
  if (!row || !Number.isSafeInteger(row.seq)) return flag(report, room, "invalidRecords");
  switch (row.k) {
    case "meta":
      if (typeof row.rev !== "string" || !row.rev || row.rev.length > 256 ||
          (room.rev && room.rev !== row.rev)) return flag(report, room, "invalidRecords");
      room.rev = row.rev;
      return;
    case "drop":
    case "toolmeta":
      return;
    case "ckpt":
      report.checkpoints++;
      if (row.msgCount !== room.messages || row.maxSeq !== room.seq || (room.rev && row.rev !== room.rev)) {
        flag(report, room, "checkpointMismatches");
      }
      return;
    case "remote":
    case "msg":
      if (row.seq !== room.seq + 1) flag(report, room, "sequenceBreaks");
      if (row.seq <= room.seq) return;
      room.seq = row.seq;
      if (!validRecordBody(row)) return flag(report, room, "invalidRecords");
      if (row.k === "remote") return;
      if ((row.enc === 1 ? row.role : row.m.role) === "system") return;
      room.messages++;
      report.messages++;
      return;
    default:
      flag(report, room, "invalidRecords");
  }
}

/** The verifier reuses its read buffer. Copy only an unfinished line,
 * split on bytes so a boundary can land inside a UTF-8 character, and
 * bound memory even when the input has no newlines.
 * @param {Report} report @param {Transcript} room
 */
function scanFile(report, room) {
  /** @type {Buffer[]} */
  const parts = [];
  let size = 0;
  return {
    /** @param {Buffer} bytes */
    push(bytes) {
      let start = 0;
      while (start < bytes.length) {
        const end = bytes.indexOf(10, start);
        const part = bytes.subarray(start, end < 0 ? bytes.length : end);
        if (size + part.length > CKPT_PAYLOAD_MAX_BYTES) {
          if (size <= CKPT_PAYLOAD_MAX_BYTES) flag(report, room, "oversizedRecords");
          parts.length = 0;
        } else if (end < 0) {
          parts.push(Buffer.from(part));
        } else {
          record(report, room, size ? Buffer.concat([...parts, part], size + part.length) : part);
        }
        if (end < 0) {
          size += part.length;
          return;
        }
        size = 0;
        parts.length = 0;
        start = end + 1;
      }
    },
    finish() {
      if (size) flag(report, room, "unfinishedLines");
    },
  };
}

/** One directory at a time, in the verifier's sorted filename order.
 * Numbered segments precede their active log. A standalone ID may
 * itself end with four digits, so also check for a segment family.
 * @param {Report} report @param {readonly string[]} names
 */
function historyFolder(report, names) {
  const files = new Set(names);
  /** @type {Map<string, Transcript>} */
  const rooms = new Map();
  /** @param {string} name */
  return function open(name) {
    if (!name.endsWith(".jsonl")) return;
    const stem = name.slice(0, -6);
    const suffix = /^(.+)\.(\d{4})$/.exec(stem);
    const part = suffix && (files.has(activeFileName(suffix[1])) || files.has(suffix[1] + ".index.json") ||
      files.has(suffix[1] + ".0001.jsonl"));
    const id = numberedActiveId(name) ?? (suffix && part ? suffix[1] : stem);
    if (!safeRoomId(id)) return;
    let room = rooms.get(id);
    if (!room) {
      room = { seq: 0, messages: 0, segment: 0, flagged: false };
      rooms.set(id, room);
      report.transcripts++;
    }
    if (suffix && part) {
      const number = Number(suffix[2]);
      if (number !== room.segment + 1) flag(report, room, "segmentBreaks");
      room.segment = number;
    }
    report.files++;
    return scanFile(report, room);
  };
}

module.exports = { historyReport, historyFolder };
