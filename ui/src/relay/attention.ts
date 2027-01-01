/**
 * Attention aggregation (P3-6 / round 2 R2-4): collects signals requiring user action into one pending list.
 *
 * Separation of concerns (same source, different surfaces; no duplicate counters):
 *  - Title / favicon badge (chat/composer/faviconBadge) and completion sound consume the transient
 *    relay.turnEnd signal: active room only, only fires while the page is away;
 *  - Toast (notices) is a transient message surface that comes and goes on its own, excluded from the list
 *    so one event isn't listed in two places;
 *  - This module is the pending list: only unresolved states (open dialogs, other-room turn results,
 *    selected device offline). Purely derived with no internal state: once a signal clears, the item drops out.
 *
 * Reads only existing useRelay slices (dialogs / uiPrompt / turnEnd / roomTurnEnds / rooms / selectedDevice)
 * with no extra polling. Cross-room turn results share two sources: current-room turnEnd and roomTurnEnds
 * (populated by RoomTurnTracker below before room filtering drops frames, from room_list busy edges and
 * other-room event frames; B-1 fix). The tracker is in-memory and clears on reload; since R3-1, relay turn
 * summaries (room_list lastTurnEnd and room_attention frames) seed it via seedRoomTurnEnds (fill gaps /
 * earliest wins), restoring settled entries after reload/reconnect.
 *
 * Pure functions only: state snapshot -> item list. UI only renders and navigates (selectRoom / selectDevice);
 * navigation itself expresses "handled" (done/error only appear for non-current rooms per P3-6, waiting clears on
 * dialog_close, device-offline clears on reconnect).
 */
// test/*.test.mjs runs .ts files directly under Node, so relative imports need extensions
import { roomDeviceId, type Device, type RoomInfo } from "./devices.ts"
import { sessionTitleOf } from "./titleText.ts"
import { localizeServerMessage } from "../i18n/serverMessages.ts"
import type { InboxEntry } from "./inbox.ts"
import { t, tpl } from "../i18n/index.ts"

/** Minimal unresolved dialog shape (compatible with PromptWaiting DialogCard). */
export type AttentionDialog = {
  dialogId: string
  kind: string
  title?: string
  startedAt: number
  /** O2 answer surface: true = answerable here; false/missing = computer only (legacy relay / observer). */
  answerable?: boolean
}

/** Minimal legacy ui_prompt waiting signal shape (compatible with useRelay uiPrompt). */
export type AttentionUiPrompt = { kind: string; title: string; startedAt: number }

/** Minimal turn-end signal shape (compatible with useRelay TurnEnd; shared with badge / sound). */
export type AttentionTurnEnd = { seq: number; at: number; roomId: string; error: boolean }

export type AttentionSnapshot = {
  /** Currently open room id; "" when no session is selected */
  currentRoomId: string
  /** Room roster (relay.rooms): source for titles and owning devices */
  rooms: readonly RoomInfo[]
  /** Unresolved dialogs in the current room (relay.dialogs) */
  dialogs: readonly AttentionDialog[]
  /** Legacy waiting signal (relay.uiPrompt); skipped when dialogs is non-empty to avoid double counting */
  uiPrompt: AttentionUiPrompt | null
  /** Latest turn end (relay.turnEnd); only produces entries for non-current rooms */
  turnEnd: AttentionTurnEnd | null
  /** Other-room turn ends (relay.roomTurnEnds from per-room edge tracking); only non-current rooms */
  roomTurnEnds?: readonly AttentionTurnEnd[]
  /**
   * Inbox ledger slice (design D §1, relay.inbox): when present, serves as the sole source for other-room waiting entries
   * (replacing 1b room.waiting summaries). Turn entries don't emit directly here - useRelay seeds them into RoomTurnTracker
   * via inboxTurnSeedsOf so counts stay identical. Falls back to room.waiting on legacy relays lacking room.inbox.
   */
  inbox?: readonly InboxEntry[]
  /** Selected device (relay.selectedDevice); emits a device-offline item when disconnected */
  selectedDevice: Pick<Device, "id" | "name" | "online"> | null
}

export type AttentionKind = "waiting" | "error" | "done" | "device-offline"

export type AttentionItem = {
  /** Stable key per signal source: dialog:<id> / prompt:<roomId> / turn:<roomId>:<seq> / device:<id> */
  key: string
  kind: AttentionKind
  /** Navigation target room id; "" if none */
  roomId: string
  /** Owning device id (room's deviceId or offline device itself); null if unknown */
  deviceId: string | null
  /** Dialog id for locating the card on dialog items; null otherwise */
  dialogId: string | null
  /** Single-line title: session name or device name */
  title: string
  /** Single-line description: what's waiting or what happened */
  detail: string
  /** Signal timestamp for FIFO tie-breaking and relative time; always 0 for device items */
  at: number
  /**
   * P9 A: whether this web client can answer this waiting item directly (from relay dialog.respond cap).
   * false = computer only; absent = legacy relay / no answerability info.
   */
  answerable?: boolean
}

/** Sort priority: waiting > error > device-offline > done-unread; ties break chronologically. */
const KIND_PRIORITY: Record<AttentionKind, number> = { waiting: 0, error: 1, "device-offline": 2, done: 3 }

/** Room title via shared sessionTitleOf (name -> first message -> workspace), or "Sessions" when missing. */
export function attentionRoomTitle(room: RoomInfo | null | undefined): string {
  return room ? sessionTitleOf(room) : t("Sessions")
}

/** Waiting text when a dialog has no title (human-readable by kind, generic fallback). */
function dialogWaitingText(kind: string): string {
  switch (kind) {
    case "select":
      return t("Waiting for your selection")
    case "multiselect":
      return t("Waiting for you to select multiple")
    case "confirm":
      return t("Waiting for your confirmation")
    case "input":
    case "editor":
      return t("Waiting for your input")
    default:
      return t("A popup is waiting for your response")
  }
}

/** Snapshot -> pending list. Sole attention derivation across the UI; counts only read its length. */
export function attentionItemsOf(snapshot: AttentionSnapshot): AttentionItem[] {
  // An absent inbox still needs room waiting summaries. An explicitly
  // empty one is authoritative, even when the roster contains old prompts.
  if (snapshot.inbox?.length === 0 && !snapshot.dialogs.length && !snapshot.uiPrompt &&
      !snapshot.turnEnd && !snapshot.roomTurnEnds?.length &&
      (!snapshot.selectedDevice || snapshot.selectedDevice.online)) return []

  const items: AttentionItem[] = []
  const roomsById = new Map<string, RoomInfo>()
  let currentRoomId = snapshot.currentRoomId
  for (const room of snapshot.rooms) {
    if (!room.previewOnly) roomsById.set(room.id, room)
    else if (room.id === currentRoomId) currentRoomId = ""
  }
  const currentRoom = currentRoomId ? roomsById.get(currentRoomId) : undefined
  const currentDeviceId = currentRoom?.deviceId ?? snapshot.selectedDevice?.id ?? null

  // 1) Unresolved dialogs (current room, O1 multi-slot): one entry per dialog; shrinks automatically on dialog_close.
  for (const dialog of snapshot.dialogs) {
    if (!dialog.dialogId) continue
    items.push({
      // Room-scoped, matching the relay inbox ledger key shape: bridge
      // dialogIds are per-process counters and repeat across rooms.
      key: currentRoomId ? `dialog:${currentRoomId}:${dialog.dialogId}` : `dialog:${dialog.dialogId}`,
      kind: "waiting",
      roomId: currentRoomId,
      deviceId: currentDeviceId,
      dialogId: dialog.dialogId,
      title: attentionRoomTitle(currentRoom),
      detail: dialog.title ? tpl`Waiting for your response: ${dialog.title}` : dialogWaitingText(dialog.kind),
      at: dialog.startedAt,
      ...(typeof dialog.answerable === "boolean" ? { answerable: dialog.answerable } : {}),
    })
  }

  // 2) Legacy ui_prompt signal: fallback only when dialogs is empty so the same popup isn't double-counted.
  if (snapshot.dialogs.length === 0 && snapshot.uiPrompt && currentRoomId) {
    items.push({
      key: `prompt:${currentRoomId}`,
      kind: "waiting",
      roomId: currentRoomId,
      deviceId: currentDeviceId,
      dialogId: null,
      title: attentionRoomTitle(currentRoom),
      detail: snapshot.uiPrompt.title || t("A popup is waiting for your response"),
      at: snapshot.uiPrompt.startedAt,
    })
  }

  // 1b) Unresolved dialogs in other rooms. The current room uses live dialogs only to avoid double counting.
  //     Design D §1: when snapshot.inbox is provided, read other-room waiting solely from the ledger (persists across reloads);
  //     otherwise fall back to P9 A room.waiting summaries for legacy relays.
  const seen = new Set(items.map((item) => item.key))
  if (snapshot.inbox !== undefined) {
    for (const entry of snapshot.inbox) {
      if (entry.kind === "error" && entry.subkind === "schedule" && !seen.has(entry.key)) {
        // A schedule error is independent of the last turn. Opening a
        // session does not resolve it or prove that Pi received a prompt.
        seen.add(entry.key)
        const room = roomsById.get(entry.roomId)
        items.push({
          key: entry.key, kind: "error", roomId: entry.roomId,
          deviceId: entry.deviceId ?? (room ? roomDeviceId(room) : null), dialogId: null,
          title: attentionRoomTitle(room),
          detail: entry.title ? localizeServerMessage(entry.title) : t("Scheduled message failed to send"),
          at: entry.at,
        })
        continue
      }
      if (entry.kind !== "waiting" || entry.roomId === currentRoomId) continue
      const room = roomsById.get(entry.roomId)
      const deviceId = entry.deviceId ?? (room ? roomDeviceId(room) : null)
      if (entry.subkind === "dialog" || entry.subkind === "ask") {
        if (seen.has(entry.key)) continue
        seen.add(entry.key)
        items.push({
          key: entry.key,
          kind: "waiting",
          roomId: entry.roomId,
          deviceId,
          dialogId: entry.subkind === "dialog" ? entry.key.slice(entry.key.lastIndexOf(":") + 1) : null,
          title: attentionRoomTitle(room),
          detail: entry.title || dialogWaitingText(entry.dialogKind ?? ""),
          at: entry.at,
          answerable: entry.answerable === true,
        })
      } else if (entry.subkind === "prompt") {
        const key = `prompt:${entry.roomId}`
        if (seen.has(key)) continue
        seen.add(key)
        items.push({
          key,
          kind: "waiting",
          roomId: entry.roomId,
          deviceId,
          dialogId: null,
          title: attentionRoomTitle(room),
          detail: entry.title || t("A popup is waiting for your response"),
          at: entry.at,
          answerable: false,
        })
      }
    }
  } else for (const room of snapshot.rooms) {
    if (room.previewOnly || !room.online || room.id === currentRoomId) continue
    const deviceId = roomDeviceId(room)
    for (const waiting of room.waiting ?? []) {
      const key = `dialog:${room.id}:${waiting.dialogId}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        key,
        kind: "waiting",
        roomId: room.id,
        deviceId,
        dialogId: waiting.dialogId,
        title: attentionRoomTitle(room),
        detail: waiting.title || t("A popup is waiting for your response"),
        at: waiting.startedAt,
        answerable: waiting.answerable === true,
      })
    }
    // Legacy single-slot ui_prompt fallback only applies when waiting is empty (protocol rule).
    if (!(room.waiting?.length) && room.waitingPrompt) {
      items.push({
        key: `prompt:${room.id}`,
        kind: "waiting",
        roomId: room.id,
        deviceId,
        dialogId: null,
        title: attentionRoomTitle(room),
        detail: room.waitingPrompt.title || t("A popup is waiting for your response"),
        at: room.waitingPrompt.at,
        answerable: false,
      })
    }
  }

  // 3) Other-room turn results: current room never creates unread items (P3-6); entering a room drops its entry
  //    (reducer also calls forgetRoomTurnEnd so stale records can't resurrect on leave).
  //    Merge roomTurnEnds (primary source for other rooms) with turnEnd (authoritative for current-room edge).
  const otherEnds = new Map<string, AttentionTurnEnd>()
  for (const end of snapshot.roomTurnEnds ?? []) {
    if (end && end.roomId) otherEnds.set(end.roomId, end)
  }
  if (snapshot.turnEnd && snapshot.turnEnd.roomId) otherEnds.set(snapshot.turnEnd.roomId, snapshot.turnEnd)
  for (const end of otherEnds.values()) {
    if (end.roomId === currentRoomId) continue
    const room = roomsById.get(end.roomId)
    items.push({
      key: `turn:${end.roomId}:${end.seq}`,
      kind: end.error ? "error" : "done",
      roomId: end.roomId,
      deviceId: room?.deviceId ?? null,
      dialogId: null,
      title: attentionRoomTitle(room),
      detail: end.error ? t("Turn errored, not yet viewed") : t("Turn completed, not yet viewed"),
      at: end.at,
    })
  }

  // 4) Selected device offline: requires reopening attach on the computer; clears automatically on reconnect.
  //    Individual session exits are normal state (shown in sidebar dots/labels) and don't enter this list.
  const device = snapshot.selectedDevice
  if (device && !device.online) {
    items.push({
      key: `device:${device.id}`,
      kind: "device-offline",
      roomId: currentRoomId,
      deviceId: device.id,
      dialogId: null,
      title: device.name || t("Device"),
      detail: t("Device is disconnected; reopen attach on the computer to resume"),
      at: 0,
    })
  }

  return items.sort(
    (a, b) => KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind] || a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  )
}

/** Total pending count: single export (list length) so no surface computes its own. */
export function attentionCountOf(items: readonly AttentionItem[]): number {
  return items.length
}

/**
 * Waiting-for-you count (P9 fix lane W, review-1 P2-2): input for tab title "? " and favicon blue question-mark badge.
 * Shares the same derivation as the list (attentionItemsOf), covering current-room dialogs and other-room waiting/waitingPrompt.
 */
export function attentionWaitingCountOf(items: readonly AttentionItem[]): number {
  return items.filter((item) => item.kind === "waiting").length
}

/** Aggregate pending count per device (items with unknown deviceId are excluded). UI totals use attentionCountOf (B-3). */
export function attentionCountByDevice(items: readonly AttentionItem[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const item of items) {
    if (!item.deviceId) continue
    counts.set(item.deviceId, (counts.get(item.deviceId) ?? 0) + 1)
  }
  return counts
}

/**
 * Most urgent item for a room (sidebar session row status dot): list is already priority-sorted, so take the first hit.
 * Excludes device-offline items (their roomId only points to the active room; device status renders in group headers).
 */
export function attentionForRoom(items: readonly AttentionItem[], roomId: string, deviceId?: string): AttentionItem | null {
  if (!roomId) return null
  return items.find(item => item.roomId === roomId && item.kind !== "device-offline" &&
    (!deviceId || !item.deviceId || item.deviceId === deviceId)) ?? null
}

export type AttentionLookup = (roomId: string, deviceId?: string) => AttentionItem | null

/** Index the first applicable signal once per list. A signal without a
 * device applies to all remaining copies, preserving the input priority. */
export function indexRoomAttention(items: readonly AttentionItem[]): AttentionLookup {
  if (!items.length) return () => null
  type Signals = { first: AttentionItem; fallback?: AttentionItem; others?: Map<string, AttentionItem> }
  const byRoom = new Map<string, Signals>()
  for (const item of items) {
    if (!item.roomId || item.kind === "device-offline") continue
    const signals = byRoom.get(item.roomId)
    if (!signals) {
      byRoom.set(item.roomId, { first: item })
    } else if (signals.first.deviceId && !signals.fallback && item.deviceId !== signals.first.deviceId) {
      if (!item.deviceId) signals.fallback = item
      else {
        signals.others ??= new Map()
        if (!signals.others.has(item.deviceId)) signals.others.set(item.deviceId, item)
      }
    }
  }
  return (roomId, deviceId) => {
    const signals = byRoom.get(roomId)
    if (!signals) return null
    const { first } = signals
    if (!deviceId || !first.deviceId || deviceId === first.deviceId) return first
    return signals.others?.get(deviceId) ?? signals.fallback ?? null
  }
}

/* ── Other-room turn edge tracking (B-1 fix) ────────────────────────────────
 * Other-room frames are normally dropped by useRelay's room filter, so turnEnd only fires for the active room.
 * useRelay feeds this tracker before filtering, using two existing signals (no new protocol frames):
 *  - room_list busy edges (relay broadcasts on busy changes): true -> false settles a turn;
 *  - other-room room_event frames (when received): agent_start rises, message_end/message_update record error, agent_settled settles.
 * Aborted turns produce no entry. New turns clear stale records; entering a room clears via forgetRoomTurnEnd;
 * offline rooms drop baselines and records. Since R3-1, relay turn summaries (seedRoomTurnEnds) restore state after reload.
 */
export type RoomTurnTracker = {
  /** Last observed busy state per room (edge baseline); unseen rooms are absent */
  busy: ReadonlyMap<string, boolean>
  /** Errors seen during an active turn (merged when settling) */
  errored: ReadonlySet<string>
  /** Active turns marked aborted (no entry emitted on settle) */
  aborted: ReadonlySet<string>
  /** Settled other-room turn records (roomId -> entry) */
  ends: ReadonlyMap<string, AttentionTurnEnd>
  seq: number
}

type RoomTurnDraft = {
  busy: Map<string, boolean>
  errored: Set<string>
  aborted: Set<string>
  ends: Map<string, AttentionTurnEnd>
  seq: number
}

export function emptyRoomTurnTracker(): RoomTurnTracker {
  return { busy: new Map(), errored: new Set(), aborted: new Set(), ends: new Map(), seq: 0 }
}

/** List of settled records from the tracker (feeds AttentionSnapshot.roomTurnEnds). */
export function roomTurnEndsOf(tracker: RoomTurnTracker): AttentionTurnEnd[] {
  return [...tracker.ends.values()]
}

function draftOf(tracker: RoomTurnTracker): RoomTurnDraft {
  return {
    busy: new Map(tracker.busy),
    errored: new Set(tracker.errored),
    aborted: new Set(tracker.aborted),
    ends: new Map(tracker.ends),
    seq: tracker.seq,
  }
}

/** Rising edge: new turn begins - drop stale settled record and previous error/abort flags. */
function rise(draft: RoomTurnDraft, roomId: string) {
  draft.busy.set(roomId, true)
  draft.errored.delete(roomId)
  draft.aborted.delete(roomId)
  draft.ends.delete(roomId)
}

/** Falling edge: turn settles - skip current room (handled by finishTurn/turnEnd) and aborted turns. */
function settle(draft: RoomTurnDraft, roomId: string, currentRoomId: string, now: number) {
  draft.busy.set(roomId, false)
  const error = draft.errored.has(roomId)
  const aborted = draft.aborted.has(roomId)
  draft.errored.delete(roomId)
  draft.aborted.delete(roomId)
  if (!roomId || roomId === currentRoomId || aborted) return
  draft.seq += 1
  draft.ends.set(roomId, { seq: draft.seq, at: now, roomId, error })
}

/**
 * Feed a full room roster (room_list / auth_result) and diff busy edges per room.
 * First-seen rooms only set a baseline (no synthetic edge); vanished rooms drop baseline and records.
 */
export function trackRoomListEdges(
  tracker: RoomTurnTracker,
  rooms: readonly { id: string; busy: boolean; turnStopped?: boolean }[],
  currentRoomId: string,
  now = Date.now(),
  hasLedger = false,
): RoomTurnTracker {
  let draft: RoomTurnDraft | undefined
  const seen = new Set<string>()
  for (const room of rooms) {
    if (!room || !room.id) continue
    seen.add(room.id)
    const prev = (draft ?? tracker).busy.get(room.id)
    if (prev === room.busy) continue
    draft ??= draftOf(tracker)
    if (prev === undefined) draft.busy.set(room.id, room.busy)
    else if (prev && !room.busy) {
      // The inbox and room_attention carry the authoritative result.
      // A busy flag alone can fall on disconnect or an empty run.
      if (hasLedger) {
        draft.busy.set(room.id, false)
        continue
      }
      // relay marked this turn stopped by user: treat like aborted (no entry on settle)
      if (room.turnStopped === true) draft.aborted.add(room.id)
      settle(draft, room.id, currentRoomId, now)
    } else if (!prev && room.busy) rise(draft, room.id)
  }
  // Every ID in seen now has a baseline. Only a larger map can
  // contain a vanished room, including a replacement of equal size.
  const busy = (draft ?? tracker).busy
  if (busy.size === seen.size) return draft ?? tracker
  for (const roomId of busy.keys()) {
    if (seen.has(roomId)) continue
    draft ??= draftOf(tracker)
    draft.busy.delete(roomId)
    draft.errored.delete(roomId)
    draft.aborted.delete(roomId)
    draft.ends.delete(roomId)
  }
  return draft ?? tracker
}

/** Minimal shape for an other-room event frame (compatible with useRelay room_event.event). */
export type RoomTurnEvent = {
  type?: string
  message?: { role?: string; stopReason?: string; errorMessage?: string }
  assistantMessageEvent?: { type?: string }
  /** Marker set by newer extensions on the closing event after user stop (preceded by turn_stopped) */
  stopped?: boolean
}

/**
 * Feed one other-room event frame (called before useRelay's room filter drops it): tracks edges and errors only.
 * Current-room events never pass through here.
 */
export function trackRoomEventEdge(
  tracker: RoomTurnTracker,
  roomId: string,
  event: RoomTurnEvent,
  currentRoomId: string,
  now = Date.now(),
): RoomTurnTracker {
  if (!roomId || roomId === currentRoomId || !event || typeof event !== "object") return tracker
  // Stop signal: trailing follow-up turns / error endings don't count; settle as aborted
  if ((event.type === "turn_stopped" || event.stopped === true) && !tracker.aborted.has(roomId)) {
    const draft = draftOf(tracker)
    draft.aborted.add(roomId)
    tracker = draft
  }
  switch (event.type) {
    case "agent_start":
    case "turn_start": {
      if (tracker.busy.get(roomId) === true && !tracker.ends.has(roomId)) return tracker
      const draft = draftOf(tracker)
      rise(draft, roomId)
      return draft
    }
    case "message_update": {
      if (event.assistantMessageEvent?.type !== "error" || tracker.errored.has(roomId)) return tracker
      const draft = draftOf(tracker)
      draft.errored.add(roomId)
      return draft
    }
    case "message_end": {
      const message = event.message
      if (!message || message.role !== "assistant") return tracker
      const stop = message.stopReason
      if (!stop || stop === "toolUse" || stop === "pending" || stop === "deferred") return tracker
      if (stop === "aborted") {
        if (tracker.aborted.has(roomId)) return tracker
        const draft = draftOf(tracker)
        draft.aborted.add(roomId)
        return draft
      }
      if (stop === "error" || !!message.errorMessage) {
        if (tracker.errored.has(roomId)) return tracker
        const draft = draftOf(tracker)
        draft.errored.add(roomId)
        return draft
      }
      return tracker
    }
    case "agent_settled": {
      if (tracker.busy.get(roomId) !== true) return tracker
      const draft = draftOf(tracker)
      settle(draft, roomId, currentRoomId, now)
      return draft
    }
    default:
      return tracker
  }
}

/** Room went offline: do not fabricate completion; reset baseline and drop pending flags/records. */
export function trackRoomOfflineEdge(tracker: RoomTurnTracker, roomId: string): RoomTurnTracker {
  if (!roomId) return tracker
  if (tracker.busy.get(roomId) === undefined && !tracker.ends.has(roomId) && !tracker.errored.has(roomId) && !tracker.aborted.has(roomId)) {
    return tracker
  }
  const draft = draftOf(tracker)
  draft.busy.set(roomId, false)
  draft.errored.delete(roomId)
  draft.aborted.delete(roomId)
  draft.ends.delete(roomId)
  return draft
}

/** A withdrawn scope clears all of its results. An inbox removal only
 * clears receipts up to its own timestamp. Copy the result table at most
 * once, even for a device with thousands of conversations. */
export function forgetRoomTurnEnds(
  tracker: RoomTurnTracker,
  removals: Iterable<string | { roomId: string; at: number }>,
): RoomTurnTracker {
  if (!tracker.ends.size) return tracker
  let ends: Map<string, AttentionTurnEnd> | undefined
  for (const removal of removals) {
    const id = typeof removal === "string" ? removal : removal.roomId
    const prior = (ends ?? tracker.ends).get(id)
    if (!prior || (typeof removal !== "string" && !(prior.at <= removal.at))) continue
    ends ??= new Map(tracker.ends)
    ends.delete(id)
    if (!ends.size) break
  }
  return ends ? { ...tracker, ends } : tracker
}

/** Clear on enter without altering the busy baseline or pending markers. */
export function forgetRoomTurnEnd(tracker: RoomTurnTracker, roomId: string): RoomTurnTracker {
  return roomId && tracker.ends.has(roomId) ? forgetRoomTurnEnds(tracker, [roomId]) : tracker
}

/* ── relay turn-summary seeds (R3-1 recovery channel) ────────────────────────
 * The tracker only observes live edges; relay maintains lastTurnEnd per room (sent in room_list and room_attention)
 * so useRelay can seed missed turns back after reload/reconnect. Merge rule (UI relay M-3, timestamp wins):
 *  - Compare timestamps per roomId: keep existing record on ties (first arrival wins), overwrite only if seed is newer;
 *  - Empty tracker (fresh reload) accepts seeds directly;
 *  - Skip currentRoomId (matches settle semantics);
 *  - Clears arrive via room_attention{null} -> forgetRoomTurnEnd; absence from roster is not treated as deletion. */

/** Minimal shape for a relay turn-summary seed (room_list lastTurnEnd / room_attention payload). */
export type RoomTurnSeed = { roomId: string; kind: "done" | "error"; at: number }

/** Sanitize a raw summary: kind must be done/error; non-finite `at` falls back to 0. */
function cleanSeed(roomId: unknown, rec: unknown): RoomTurnSeed | null {
  if (typeof roomId !== "string" || !roomId || !rec || typeof rec !== "object") return null
  const kind = (rec as { kind?: unknown }).kind
  if (kind !== "done" && kind !== "error") return null
  const at = (rec as { at?: unknown }).at
  return { roomId, kind, at: typeof at === "number" && Number.isFinite(at) ? at : 0 }
}

/**
 * Extract seeds from raw room_list entries ({id, lastTurnEnd}).
 * Returns [] for legacy relays without lastTurnEnd (pure edge tracking).
 */
export function roomTurnSeedsOf(rawRooms: unknown): RoomTurnSeed[] {
  if (!Array.isArray(rawRooms)) return []
  const seeds: RoomTurnSeed[] = []
  for (const raw of rawRooms) {
    if (!raw || typeof raw !== "object") continue
    const seed = cleanSeed((raw as { id?: unknown }).id, (raw as { lastTurnEnd?: unknown }).lastTurnEnd)
    if (seed) seeds.push(seed)
  }
  return seeds
}

/** Extract payload from a room_attention frame: lastTurnEnd === null signals clear (seed: null); invalid shape returns null. */
export function roomAttentionSeedOf(roomId: unknown, lastTurnEnd: unknown): { roomId: string; seed: RoomTurnSeed | null } | null {
  if (typeof roomId !== "string" || !roomId) return null
  if (lastTurnEnd === null) return { roomId, seed: null }
  const seed = cleanSeed(roomId, lastTurnEnd)
  return seed ? { roomId, seed } : null
}

/**
 * Merge seeds into tracker by roomId using timestamps (strictly newer seed overwrites; ties/older skipped).
 * Skips currentRoomId; returns the exact input reference when unchanged to avoid needless rerenders.
 */
export function seedRoomTurnEnds(
  tracker: RoomTurnTracker,
  seeds: readonly RoomTurnSeed[],
  currentRoomId: string,
): RoomTurnTracker {
  let ends: Map<string, AttentionTurnEnd> | undefined
  let seq = tracker.seq
  for (const seed of seeds) {
    if (!seed || !seed.roomId || seed.roomId === currentRoomId) continue
    if (seed.kind !== "done" && seed.kind !== "error") continue
    const prev = (ends ?? tracker.ends).get(seed.roomId)
    // First arrival / equal timestamp wins; overwrite only when relay provides a strictly newer settle time.
    if (prev && prev.at >= seed.at) continue
    ends ??= new Map(tracker.ends)
    seq += 1
    ends.set(seed.roomId, { seq, at: seed.at, roomId: seed.roomId, error: seed.kind === "error" })
  }
  return ends ? { ...tracker, ends, seq } : tracker
}
