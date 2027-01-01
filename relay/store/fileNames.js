"use strict";

// A sealed segment is <id>.<NNNN>.jsonl. A room ID may itself end in
// .<NNNN>, so reserve an active suffix outside the ID alphabet for
// those rooms. Keep the active file sorted after its numbered segments.
const NUMBERED = /\.\d{4}$/;
const ACTIVE_SUFFIX = ".~.jsonl";

/** @param {string} id */
function activeFileName(id) {
  return id + (NUMBERED.test(id) ? ACTIVE_SUFFIX : ".jsonl");
}

/** @param {string} name */
function numberedActiveId(name) {
  if (!name.endsWith(ACTIVE_SUFFIX)) return;
  const id = name.slice(0, -ACTIVE_SUFFIX.length);
  if (NUMBERED.test(id)) return id;
}

// fileOwner has already recognized the suffix as a segment or an
// active log. A segment is the only case with an extra dot and 4 digits.
/** @param {string} name @param {string} owner */
function segmentAlias(name, owner) {
  return name.length === owner.length + 11 && name.endsWith(".jsonl") ? name.slice(0, -6) : null;
}

module.exports = { activeFileName, numberedActiveId, segmentAlias };
