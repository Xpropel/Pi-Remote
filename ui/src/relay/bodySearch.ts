/**
 * Per-room concurrent body search (P8 8.1b; F-R6 extension): pure target selection and reply merging (no React / DOM).
 * - Why: the extension only scans the session directory for its own cwd, and device-addressed commands hit only the most recently connected room.
 * - How: group online rooms on the device by cwd, pick one room per group, fan out search_session_bodies by roomId,
 *   merge & dedupe results by session path; partial failures populate `unanswered`, total failure returns the first error.
 *   Falls back to device addressing only when the device has no online rooms.
 * - Projects without a running pi remain unsearchable until the extension scans device-wide (R2/protocol-followups.md F-R6).
 * - Room commands touch lastActivity; picking the open or most recently active room per group avoids reordering sidebar groups.
 */
import { bodySearchPageOf, type BodySearchHit, type BodySearchPage, type BodySearchUnanswered } from "../shell/searchModel.ts"
import { errorCode, pathKeyOf, RelayError, roomDeviceId, type RoomInfo } from "./devices.ts"
import { t } from "../i18n/index.ts"

export type BodySearchRoom = Pick<RoomInfo, "id" | "online" | "deviceId" | "cwd" | "lastActivity" | "enc">

/** Address by room (one per cwd) or by device (fallback when no online rooms exist). */
export type BodySearchTarget =
  | { kind: "room"; roomId: string; cwd: string; enc?: boolean }
  | { kind: "device"; deviceId: string }

/** Reply from one target: allSettled outcome paired with its target. */
export type BodySearchReply = { target: BodySearchTarget; ok: true; data: unknown } | { target: BodySearchTarget; ok: false; error: unknown }

/** Within one cwd group, whether to replace the current pick with `room`:
 *  the open room wins; otherwise the most recently active one (ties keep the
 *  later list entry). Search fan-out target choice only -- this never moves
 *  the viewer, so activity recency is fine here (unlike pickEntryRoom). */
function preferred(room: BodySearchRoom, pick: BodySearchRoom, openRoomId: string | null): boolean {
  if (pick.id === openRoomId) return false
  if (room.id === openRoomId) return true
  return (room.lastActivity || 0) >= (pick.lastActivity || 0)
}

/**
 * Select targets: one online room per cwd on this device (roomDeviceId matches sidebar); rooms without cwd (legacy extension) each stand alone.
 * Same cwd is compared via pathKeyOf (case-insensitive on Windows/macOS, case-sensitive on Linux).
 * Order: open room first, then most recently active. Returns a single device target if no online rooms exist.
 */
export function bodySearchTargetsOf(deviceId: string, rooms: readonly BodySearchRoom[], openRoomId: string | null = null, platform?: string | null): BodySearchTarget[] {
  const picks = new Map<string, BodySearchRoom>()
  for (const room of rooms) {
    if (!room.online || roomDeviceId(room) !== deviceId) continue
    const key = room.cwd ? `cwd:${pathKeyOf(room.cwd, platform)}` : `room:${room.id}`
    const pick = picks.get(key)
    if (!pick || preferred(room, pick, openRoomId)) picks.set(key, room)
  }
  if (!picks.size) return [{ kind: "device", deviceId }]
  return [...picks.values()]
    .sort((a, b) => Number(b.id === openRoomId) - Number(a.id === openRoomId) || (b.lastActivity || 0) - (a.lastActivity || 0))
    .map((room): BodySearchTarget => ({ kind: "room", roomId: room.id, cwd: room.cwd ?? "", ...(room.enc !== undefined ? { enc: room.enc } : {}) }))
}

const BAD_REPLY = t("Unexpected response format for message search. Please try again")

/**
 * The relay's structured refusal reason on a failed ack (ack.data.reason,
 * carried through the command channel on the rejection error). The roster's
 * per-room enc flag alone misses real encrypted refusals: a room the roster
 * did not mark enc still gets intercepted by the relay with
 * reason "room_encrypted", and that ack detail is the only signal --
 * without it the merge misreports the refusal as an old extension.
 */
export function bodySearchErrorReasonOf(error: unknown): string {
  if (!error || typeof error !== "object") return ""
  const data = (error as { data?: unknown }).data
  if (!data || typeof data !== "object") return ""
  const reason = (data as { reason?: unknown }).reason
  return typeof reason === "string" ? reason : ""
}

/**
 * Merge replies from all rooms.
 * - Normalize each reply via bodySearchPageOf; malformed shapes count as bad_reply failures.
 * - Dedupe by session path (pathKeyOf per platform): prefer higher matchCount, then newer mtime, then earlier reply.
 * - Sort by mtime desc, then matchCount desc.
 * - truncated: true if any page truncated; scanned/total summed across pages.
 * - Partial failures populate page.unanswered (UI shows "partial results").
 * - Total failure returns the first error (preserving protocol codes for SearchContainer).
 */
export function mergeBodySearchReplies(
  query: string,
  replies: readonly BodySearchReply[],
  platform?: string | null,
): { ok: true; page: BodySearchPage } | { ok: false; error: unknown } {
  const pages: BodySearchPage[] = []
  const unanswered: BodySearchUnanswered[] = []
  let firstError: unknown = null
  let encFailures = 0
  for (const reply of replies) {
    const cwd = reply.target.kind === "room" ? reply.target.cwd : ""
    const page = reply.ok ? bodySearchPageOf(reply.data) : null
    if (page) {
      pages.push(page)
      continue
    }
    const error = reply.ok ? new RelayError("bad_reply", BAD_REPLY) : reply.error
    // An enc room's body search is refused with "unsupported" because
    // the ciphertext cannot be searched in the relay path (crypto
    // Phase 3, design 4.1 t). Rewrite that one case to the dedicated
    // "encrypted" code so the UI can say the room is encrypted instead
    // of claiming the extension is too old. Two signals identify the
    // case: the roster marked the target room enc, OR the relay's ack
    // itself said so (data.reason "room_encrypted" -- the roster flag
    // is not always set for rooms the relay still intercepts). A bare
    // "unsupported" with neither signal stays "unsupported": that one
    // really is an old extension.
    const encUnsupported =
      errorCode(error) === "unsupported" &&
      ((reply.target.kind === "room" && reply.target.enc === true) || bodySearchErrorReasonOf(error) === "room_encrypted")
    if (firstError === null) firstError = error ?? new RelayError("result_unknown", t("Command did not respond"))
    unanswered.push({ cwd, code: encUnsupported ? "encrypted" : errorCode(error) || (reply.ok ? "bad_reply" : "") })
    if (encUnsupported) encFailures += 1
  }
  if (!pages.length) {
    // Every target was an enc room refusing search: the honest headline
    // is "encrypted", not the first target's raw unsupported error.
    if (encFailures > 0 && encFailures === replies.length) {
      return { ok: false, error: new RelayError("encrypted", t("This room is encrypted; it can't be searched from the relay")) }
    }
    return { ok: false, error: firstError ?? new RelayError("bad_reply", BAD_REPLY) }
  }
  const byPath = new Map<string, BodySearchHit>()
  for (const page of pages) {
    for (const hit of page.results) {
      const key = pathKeyOf(hit.session, platform)
      const seen = byPath.get(key)
      if (!seen || hit.matchCount > seen.matchCount || (hit.matchCount === seen.matchCount && hit.mtime > seen.mtime)) byPath.set(key, hit)
    }
  }
  const merged: BodySearchPage = {
    query,
    results: [...byPath.values()].sort((a, b) => b.mtime - a.mtime || b.matchCount - a.matchCount),
    truncated: pages.some((page) => page.truncated),
    scannedFiles: pages.reduce((sum, page) => sum + page.scannedFiles, 0),
    totalFiles: pages.reduce((sum, page) => sum + page.totalFiles, 0),
  }
  if (unanswered.length) merged.unanswered = unanswered
  return { ok: true, page: merged }
}
