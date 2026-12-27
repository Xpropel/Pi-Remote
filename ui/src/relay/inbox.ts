/**
 * UI-side shapes and pure functions for the inbox ledger (design D §1.5): entries pushed by the relay ledger (room.inbox cap)
 * contain metadata only (room / dialog id / kind / short title / timestamp); body fields (options/message/
 * prefill) don't exist in the protocol. This file only does three things: sanitize inbound entries, merge incremental frames into local copy,
 * and extract turn entries as seeds for RoomTurnTracker -- count and list derivation still go solely through attention.ts;
 * no second count implementation is allowed here.
 */
import type { Mutate } from "./data/mutationClient.ts"
import { resultUnknown } from "./data/mutationClient.ts"
import type { RoomTurnSeed } from "./attention.ts"
import { TITLE_ENC_MAX_CHARS } from "./devices.ts"

export type InboxKind = "waiting" | "error" | "done"
export type InboxSubkind = "dialog" | "prompt" | "ask" | "turn" | "schedule"

export type InboxEntry = {
  /** Stable key matching attention entry format: dialog:<id> / prompt:<roomId>:<at> / turn:<roomId>:<at> / ask:<id> / sched:<id> */
  key: string
  accountId: string
  roomId: string
  deviceId: string | null
  kind: InboxKind
  subkind: InboxSubkind
  /** Only a settled reminder can be acknowledged. */
  receiptId?: string
  /** Dialog kind for dialog/prompt entries (confirm/select/input/editor...); optional for ask entries */
  dialogKind?: string
  /** Short title (<=120 chars, protocol summary); always omitted for turn entries */
  title?: string
  /** (b+) sealed title: a bare ct string under the account ACK. Opened
   *  by the title pass in useRelay and substituted into `title` before
   *  exposure; unopenable entries stay title-less (kind copy). */
  titleEnc?: string
  /** dialog entries: true when any connected client declares dialog.respond (remotely answerable) */
  answerable?: boolean
  at: number
}

const KINDS: ReadonlySet<string> = new Set(["waiting", "error", "done"])
const SUBKINDS: ReadonlySet<string> = new Set(["dialog", "prompt", "ask", "turn", "schedule"])

export function parseInboxEntry(raw: unknown): InboxEntry | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  if (typeof r.key !== "string" || !r.key || typeof r.roomId !== "string" || !r.roomId) return null
  if (typeof r.kind !== "string" || !KINDS.has(r.kind)) return null
  if (typeof r.subkind !== "string" || !SUBKINDS.has(r.subkind)) return null
  if (typeof r.at !== "number" || !Number.isFinite(r.at)) return null
  const entry: InboxEntry = {
    key: r.key,
    accountId: typeof r.accountId === "string" ? r.accountId : "default",
    roomId: r.roomId,
    deviceId: typeof r.deviceId === "string" ? r.deviceId : null,
    kind: r.kind as InboxKind,
    subkind: r.subkind as InboxSubkind,
    at: r.at,
  }
  if (typeof r.receiptId === "string" && /^[a-f0-9]{32}$/.test(r.receiptId)) entry.receiptId = r.receiptId
  if (typeof r.dialogKind === "string" && r.dialogKind) entry.dialogKind = r.dialogKind
  if (typeof r.title === "string" && r.title) entry.title = r.title
  if (typeof r.titleEnc === "string" && r.titleEnc) entry.titleEnc = r.titleEnc.slice(0, TITLE_ENC_MAX_CHARS)
  if (typeof r.answerable === "boolean") entry.answerable = r.answerable
  return entry
}

/** Acknowledgement carries only the verified reminder coordinates. The
 * roster remains authoritative even if a response was lost or delayed. */
export async function markReminder(mutate: Mutate, row: InboxEntry, seen: boolean, current: () => boolean) {
  const { key, accountId, roomId, deviceId, at, receiptId } = row
  if (!receiptId) throw resultUnknown()
  const saved = await mutate(seen ? "inbox.read" : "inbox.dismiss", {
    key, ifAccountId: accountId, roomId, deviceId, expectedAt: at, ifReceiptId: receiptId,
  }, current)
  if (saved.key !== key || saved.at !== at || saved.receiptId !== receiptId ||
      saved.accountId !== accountId || saved.roomId !== roomId || saved.deviceId !== deviceId) throw resultUnknown()
}

/** Sanitize ledger snapshot attached to auth_result / room_list (older relay without field -> empty array, falling back to existing behavior). */
export function parseInboxEntries(raw: unknown): InboxEntry[] {
  if (!Array.isArray(raw)) return []
  const out: InboxEntry[] = []
  for (const item of raw) {
    const entry = parseInboxEntry(item)
    if (entry) out.push(entry)
  }
  return out
}

function sameEntry(a: InboxEntry, b: InboxEntry): boolean {
  return a.accountId === b.accountId && a.receiptId === b.receiptId &&
    a.roomId === b.roomId && a.deviceId === b.deviceId && a.kind === b.kind &&
    a.subkind === b.subkind && a.dialogKind === b.dialogKind && a.title === b.title &&
    a.titleEnc === b.titleEnc &&
    a.answerable === b.answerable && a.at === b.at
}

/** Merge inbox_update delta: upserts overwrite by key, removed deletes by key; returns input verbatim if nothing changed (same ref). */
export function applyInboxUpdate(
  entries: readonly InboxEntry[],
  upserts: readonly InboxEntry[],
  removed: readonly string[],
): readonly InboxEntry[] {
  if (!upserts.length && !removed.length) return entries
  const byKey = new Map(entries.map((e) => [e.key, e]))
  let changed = false
  for (const key of removed) {
    if (byKey.delete(key)) changed = true
  }
  for (const entry of upserts) {
    const prev = byKey.get(entry.key)
    if (!prev || !sameEntry(prev, entry)) changed = true
    byKey.set(entry.key, entry)
  }
  if (!changed) return entries
  return [...byKey.values()].sort((a, b) => a.at - b.at)
}

/** turn entries -> tracker seeds: ledger fills tracker gaps only (first-arrival wins is resolved in seedRoomTurnEnds). */
export function inboxTurnSeedsOf(entries: readonly InboxEntry[]): RoomTurnSeed[] {
  const seeds: RoomTurnSeed[] = []
  for (const entry of entries) {
    if (entry.subkind !== "turn") continue
    if (entry.kind !== "done" && entry.kind !== "error") continue
    seeds.push({ roomId: entry.roomId, kind: entry.kind, at: entry.at })
  }
  return seeds
}

/** dialogId of a dialog entry (key form dialog:<roomId>:<dialogId>, last segment); returns null for non-dialog entries. */
export function inboxDialogIdOf(entry: InboxEntry): string | null {
  if (entry.subkind !== "dialog") return null
  return entry.key.startsWith("dialog:") ? entry.key.slice(entry.key.lastIndexOf(":") + 1) : null
}
