"use strict";
const { safeId } = require("./util");
const { projectKey, allows } = require("./sessionAccess");

// Aliases used for launching a project are deliberately more permissive
// than the identity check for a file read. In particular, an APFS or
// Linux workspace can be case-sensitive.
function sameProject(first, second, platform) {
  if (!first || !second) return false;
  if (first === second) return true;
  const key = projectKey(first, platform);
  return !!key && key === projectKey(second, platform);
}

function checkRoom(room, args, policy) {
  if (args?.sessionId !== undefined && args.sessionId !== room.id) return "session_switched";
  if (args?.cwd !== undefined && !sameProject(room.cwd, args.cwd, policy?.platform || room.platform)) {
    return "cwd_not_allowed";
  }
  if (policy && !allows(policy, room.cwd, room.platform)) return "cwd_not_allowed";
}

// A selected session is an instruction to use exactly that copy. A
// directory alone can use a live bridge in that directory. A historical
// row always goes to attach to revalidate its source file. In particular,
// it cannot be served from a live sibling's five-minute file cache.
function deviceFileTarget({ rooms, index, accountId }, deviceId, args, policy) {
  const { sessionId, cwd } = args;
  const platform = policy?.platform || "";
  if (!policy || (!sessionId && !cwd) || (sessionId !== undefined && !safeId(sessionId)) ||
      (cwd !== undefined && !projectKey(cwd, platform))) return { code: "bad_args" };
  if (cwd && !allows(policy, cwd)) return { code: "cwd_not_allowed" };
  const belongs = current => current?.online && current.local?.readyState === 1 &&
    current.deviceId === deviceId && current.accountId === accountId;
  if (sessionId) {
    const current = rooms.peek(sessionId);
    if (belongs(current)) return { code: checkRoom(current, args, policy), room: current };
    if (rooms.cleanup?.unavailable) return { code: "server_error" };
    const row = index.getSession(accountId, deviceId, sessionId);
    if (!row || row.deleted || !row.fileRevision || !allows(policy, row.cwd)) return { code: "session_not_found" };
    if (rooms.cleanup?.has(accountId, deviceId, sessionId)) return { code: "cleanup_pending" };
    if (cwd && !sameProject(row.cwd, cwd, platform)) return { code: "cwd_not_allowed" };
    return { archive: row };
  }
  for (const room of rooms.map.values()) {
    if (belongs(room) && sameProject(room.cwd, cwd, platform)) return { room };
  }
  return { cwd };
}

module.exports = { checkRoom, deviceFileTarget, sameProject };
