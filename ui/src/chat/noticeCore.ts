/** Pure reducer for notice stack N1-N8 (spec 5.5).
 *
 *  Design floor (5.5.6): styling, ttl, merging, replacement, preemption, and dismiss paths are determined strictly by
 *  `level` / `scope` / `dedupeKey` / `codes` / user interaction / clock.
 *  This file never matches strings on `title` / `body` -- changing copy must not change behavior.
 *
 *  N1 dequeue order / N2 visible cap (V2: 1 per screen) / N3 dedupe merge / N4 scope replace /
 *  N5 preemption (new warning/error takes priority) / N6 queue cap (V2: 5) / N7 ttl starts when visible /
 *  N8 pause on hover, focus, or page hidden / N9 return-to-screen check (before displaying a queued card, verify it is still valid:
 *  if older than its ttl since last push (2x for error) or its context was retracted, drop it instead of showing stale news).
 */

import { tpl } from "../i18n/index.ts"
export type NoticeLevel = "info" | "success" | "warning" | "error"
/** hidden = page is in background: countdown freezes and resumes when the user returns (background notices never expire unseen). */
export type NoticePauseReason = "hover" | "focus" | "hidden"

export type NoticeAction = {
  id: string
  label: string
  kind?: "primary" | "secondary"
  /** Whether to keep this card open after click (e.g. "View details"); defaults to closing. */
  keepOpen?: boolean
}

/** progress / connectivity are quasi-states rendered by the status line and connection chip respectively. */
export type NoticeChannel = "slot" | "progress" | "connectivity"

export type NoticeInput = {
  /** Generated from push sequence if omitted; keeps old id when merged by dedupeKey. */
  id?: string
  level: NoticeLevel
  title: string
  body?: string
  actions?: NoticeAction[]
  scope?: string
  /** Originating context (e.g. `room:<id>`): retracting this key also discards queued cards from it (N9); does not participate in N4 replacement. */
  context?: string
  dedupeKey?: string
  /** Stable category from legacy call sites; used only for admission/default dedupeKey, never text matching. */
  codes?: readonly string[]
  /** Explicit channel; progress / connectivity never enter the notice slot. */
  channel?: NoticeChannel
  /** Enqueue timestamp; display/audit only; FIFO uses order. */
  createdAt?: number
  /** Persistent state (e.g. session reached storage cap): never auto-dismisses; only dismissed, replaced by same scope, or retracted. */
  sticky?: boolean
}

export type NoticeItem = {
  id: string
  level: NoticeLevel
  title: string
  body: string
  actions: NoticeAction[]
  scope: string | null
  context: string | null
  dedupeKey: string | null
  /** Kept for queue audit; lifecycle still depends only on level/scope/dedupeKey/codes. */
  codes: string[]
  channel: NoticeChannel
  createdAt: number
  /** Reducer timestamp of last push/merge: N9 checks staleness against this (createdAt may come from caller so it's excluded). */
  pushedAt: number
  /** Monotonic enqueue sequence: FIFO within same level; N5 can bump it ahead when returning to queue front. */
  order: number
  /** N3 merge count; starts at 1, UI displays xN only when >1. */
  count: number
  sticky: boolean
  ttlMs: number | null
  remainingMs: number | null
  visibleAt: number | null
  expiresAt: number | null
  /** Start of current contiguous visible segment; null while paused. */
  activeSince: number | null
  /** Accumulated ms from prior visible segments (N5's 50% check excludes paused time). */
  activeMs: number
  pausedBy: NoticePauseReason[]
}

export type NoticeState = {
  visible: NoticeItem[]
  /** Wait queue; hard cap NOTICE_QUEUE_LIMIT (5). On overflow drops info/success first, then warning, then error. */
  queue: NoticeItem[]
  seq: number
  maxVisible: number
  /** Page is in background: all visible cards (including newly shown ones) carry the hidden pause reason. */
  hidden: boolean
}

export type NoticeOptions = {
  maxVisible?: number
}

/** V2: desktop shows at most 1 card at a time. Mobile matches; constant retained for legacy call sites / responsive shells. */
export const NOTICE_MAX_VISIBLE = 1
export const NOTICE_MAX_VISIBLE_MOBILE = 1
/** V2: wait queue holds up to 5 items; error still stays preferentially. */
export const NOTICE_QUEUE_LIMIT = 5
/** At most two actions per notice to keep cards compact (V1-5.5.7). */
export const NOTICE_MAX_ACTIONS = 2
/** When warning / error has actions, skip normal ttl but enforce a 60s hard cap. */
export const NOTICE_ACTION_TTL_MS = 60_000
export const NOTICE_WARNING_ACTION_TTL_MS = NOTICE_ACTION_TTL_MS

/** These codes represent ongoing state/progress and do not occupy the notice slot (ch 5 sections 2.2/2.3 M7). */
export const NOTICE_PROGRESS_CODES = [
  "progress",
  "compaction",
  "summarization",
  "truncated",
  "lazy-send",
] as const
export const NOTICE_CONNECTIVITY_CODES = ["connectivity"] as const

/** Slot admission: checks only explicit channel/codes, never guesses copy. */
export function noticeEntersSlot(input: Pick<NoticeInput, "channel" | "codes">): boolean {
  if (input.channel === "progress" || input.channel === "connectivity") return false
  const codes = input.codes ?? []
  if (codes.some((code) => (NOTICE_CONNECTIVITY_CODES as readonly string[]).includes(code))) return false
  if (codes.some((code) => (NOTICE_PROGRESS_CODES as readonly string[]).includes(code))) return false
  return true
}

/** If no explicit key is provided, use the first stable code; otherwise do not merge (zero copy inference). */
export function noticeDedupeKey(input: Pick<NoticeInput, "dedupeKey" | "codes">): string | null {
  const explicit = text(input.dedupeKey)
  if (explicit) return explicit
  return (input.codes ?? []).map(text).find(Boolean) ?? null
}

export const NOTICE_TTL_MS: Record<NoticeLevel, number | null> = {
  info: 5_000,
  success: 4_000,
  warning: 8_000,
  // Errors linger longer but are not sticky: sticky errors block later notices and mobile menus. Pass sticky explicitly for persistent states.
  error: 12_000,
}

/** error(0) > warning(1) > info = success(2). Lower number dequeues first. */
export function noticeLevelRank(level: NoticeLevel): number {
  if (level === "error") return 0
  if (level === "warning") return 1
  return 2
}

/**
 * Compute ttl from typed fields: info 5s / success 4s / warning 8s / error 12s; warning/error with actions cap at 60s;
 * sticky never auto-dismisses. Reads only level / actions / sticky, never title/body.
 */
export function noticeTtlMs(level: NoticeLevel, actions: NoticeAction[] = [], sticky = false): number | null {
  if (sticky) return null
  if ((level === "warning" || level === "error") && actions.length > 0) return NOTICE_ACTION_TTL_MS
  return NOTICE_TTL_MS[level]
}

/**
 * N9: after this moment a queued card is stale = last push + its own ttl (when it should have finished showing).
 * Errors get an extra ttl so an error preempted by a warning can return afterward (R4). Sticky is persistent and never goes stale (null).
 */
export function noticeStaleAt(item: Pick<NoticeItem, "level" | "actions" | "sticky" | "pushedAt">): number | null {
  const ttl = noticeTtlMs(item.level, item.actions, item.sticky)
  if (ttl === null) return null
  return item.pushedAt + (item.level === "error" ? ttl * 2 : ttl)
}

function fresh(item: NoticeItem, now: number): boolean {
  const staleAt = noticeStaleAt(item)
  return staleAt === null || now < staleAt
}

export function emptyNotices(options: NoticeOptions = {}): NoticeState {
  const max = options.maxVisible ?? NOTICE_MAX_VISIBLE
  return {
    visible: [],
    queue: [],
    seq: 0,
    maxVisible: Number.isFinite(max) ? Math.max(0, Math.floor(max)) : NOTICE_MAX_VISIBLE,
    hidden: false,
  }
}

function text(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : ""
}

function copyActions(actions: NoticeAction[] | undefined): NoticeAction[] {
  return (actions ?? []).slice(0, NOTICE_MAX_ACTIONS).map((action) => ({ ...action }))
}

function createItem(input: NoticeInput, order: number, now: number): NoticeItem {
  const id = text(input.id) || `n${order}`
  const actions = copyActions(input.actions)
  const sticky = input.sticky === true
  const ttl = noticeTtlMs(input.level, actions, sticky)
  return {
    id,
    level: input.level,
    title: input.title,
    body: input.body ?? "",
    actions,
    scope: text(input.scope) || null,
    context: text(input.context) || null,
    dedupeKey: noticeDedupeKey(input),
    codes: [...(input.codes ?? [])],
    channel: input.channel ?? "slot",
    createdAt: typeof input.createdAt === "number" ? input.createdAt : now,
    pushedAt: now,
    order,
    count: 1,
    sticky,
    ttlMs: ttl,
    remainingMs: ttl,
    visibleAt: null,
    expiresAt: null,
    activeSince: null,
    activeMs: 0,
    pausedBy: [],
  }
}

/** Show on screen and start a full ttl; if the page is hidden, start with the hidden pause reason. */
function activate(item: NoticeItem, now: number, hidden = false): NoticeItem {
  const ttl = noticeTtlMs(item.level, item.actions, item.sticky)
  const shown: NoticeItem = {
    ...item,
    visibleAt: now,
    activeSince: now,
    activeMs: 0,
    ttlMs: ttl,
    remainingMs: ttl,
    expiresAt: ttl === null ? null : now + ttl,
    pausedBy: [],
  }
  return hidden ? pausedItem(shown, "hidden", now) : shown
}

/** Reset ttl on N3 update to a visible card: zero elapsed visible time; preserve pause reasons if paused. */
function restartVisible(item: NoticeItem, now: number): NoticeItem {
  const ttl = noticeTtlMs(item.level, item.actions, item.sticky)
  const paused = item.pausedBy.length > 0
  return {
    ...item,
    visibleAt: now,
    activeSince: paused ? null : now,
    activeMs: 0,
    ttlMs: ttl,
    remainingMs: ttl,
    expiresAt: paused || ttl === null ? null : now + ttl,
  }
}

/** Return a visible card to the queue: clear visible timing while preserving merge count. */
function park(item: NoticeItem, order: number = item.order): NoticeItem {
  const ttl = noticeTtlMs(item.level, item.actions, item.sticky)
  return {
    ...item,
    order,
    visibleAt: null,
    expiresAt: null,
    activeSince: null,
    activeMs: 0,
    pausedBy: [],
    ttlMs: ttl,
    remainingMs: ttl,
  }
}

function queueCompare(a: NoticeItem, b: NoticeItem): number {
  const rank = noticeLevelRank(a.level) - noticeLevelRank(b.level)
  return rank !== 0 ? rank : a.order - b.order
}

function enqueueSorted(queue: NoticeItem[], item: NoticeItem): NoticeItem[] {
  return [...queue, item].sort(queueCompare)
}

/** N5 "return to queue front": move order ahead of the current minimum, then sort by N1 level priority. */
function enqueueFront(queue: NoticeItem[], item: NoticeItem): NoticeItem[] {
  const minOrder = queue.reduce((min, row) => Math.min(min, row.order), Number.POSITIVE_INFINITY)
  const order = Number.isFinite(minOrder) ? minOrder - 1 : item.order
  return enqueueSorted(queue, { ...item, order })
}

function pickBest(queue: NoticeItem[]): number {
  let best = 0
  for (let index = 1; index < queue.length; index += 1) {
    if (queueCompare(queue[index], queue[best]) < 0) best = index
  }
  return best
}

/** Fill open slots per N1; evicted cards restart full ttl when shown again (N7); stale cards (N9) are dropped on dequeue. */
function fillVisible(state: NoticeState, now: number): NoticeState {
  if (state.maxVisible <= 0 || state.queue.length === 0) return state
  let visible = [...state.visible]
  let queue = [...state.queue]
  while (visible.length < state.maxVisible && queue.length > 0) {
    const index = pickBest(queue)
    const item = queue[index]
    queue = [...queue.slice(0, index), ...queue.slice(index + 1)]
    if (fresh(item, now)) visible = [...visible, activate(item, now, state.hidden)]
  }
  return { ...state, visible, queue }
}

/** Expiry only occurs in visible; queued remaining restarts at activate. Also prune stale queued items (N9) so "+N" excludes them. */
function expireVisible(state: NoticeState, now: number): NoticeState {
  const kept = state.visible.filter((item) => item.expiresAt === null || item.expiresAt > now)
  const queue = state.queue.filter((item) => fresh(item, now))
  if (kept.length === state.visible.length && queue.length === state.queue.length) return state
  return fillVisible({ ...state, visible: kept, queue }, now)
}

function dropOldest(pool: NoticeItem[]): NoticeItem {
  return pool.reduce((oldest, item) => (item.order < oldest.order ? item : oldest))
}

/** Last item within the same level (largest order). */
function lastInLine(pool: NoticeItem[]): NoticeItem {
  return pool.reduce((last, item) => (item.order > last.order ? item : last))
}

/** N6 (V2): hard queue cap of 5; on overflow drop oldest info/success, then warning, then error.
 *
 *  warning / error are inserted via enqueueFront in reverse order (newest first), so the largest order is the oldest;
 *  drop it so newly arrived items stay at the front.
 */
function capQueue(queue: NoticeItem[]): NoticeItem[] {
  let next = [...queue]
  while (next.length > NOTICE_QUEUE_LIMIT) {
    const soft = next.filter((item) => item.level === "info" || item.level === "success")
    const warnings = next.filter((item) => item.level === "warning")
    const victim = soft.length > 0 ? dropOldest(soft) : warnings.length > 0 ? lastInLine(warnings) : lastInLine(next)
    next = next.filter((item) => item.id !== victim.id)
  }
  return next
}

function findDedupe(state: NoticeState, dedupeKey: string | null): NoticeItem | null {
  if (!dedupeKey) return null
  return (
    state.visible.find((item) => item.dedupeKey === dedupeKey) ??
    state.queue.find((item) => item.dedupeKey === dedupeKey) ??
    null
  )
}

function mergeContent(target: NoticeItem, input: NoticeInput, now: number): NoticeItem {
  const actions = copyActions(input.actions)
  const sticky = input.sticky === true
  const merged: NoticeItem = {
    ...target,
    level: input.level,
    title: input.title,
    body: input.body ?? "",
    actions,
    scope: text(input.scope) || null,
    context: text(input.context) || null,
    dedupeKey: noticeDedupeKey(input),
    codes: [...(input.codes ?? [])],
    channel: input.channel ?? "slot",
    pushedAt: now,
    count: target.count + 1,
    sticky,
    ttlMs: noticeTtlMs(input.level, actions, sticky),
    remainingMs: noticeTtlMs(input.level, actions, sticky),
  }
  return target.visibleAt === null ? park(merged) : restartVisible(merged, now)
}

function elapsedActive(item: NoticeItem, now: number): number {
  return item.activeMs + (item.activeSince === null ? 0 : Math.max(0, now - item.activeSince))
}

/** User is hovering/focusing this card (reading or about to click an action): do not preempt it. */
function engaged(item: NoticeItem): boolean {
  return item.pausedBy.includes("hover") || item.pausedBy.includes("focus")
}

/**
 * N5 victim selection: incoming warning/error preempts any unengaged visible card (the new notice matches what the user just did;
 * the old card returns to the queue front instead of being buried behind "+1"); info/success never preempt;
 * engaged cards are never preempted (return null and queue). When multiple are visible, evict lower severity first, then oldest.
 */
function pickVictim(visible: NoticeItem[], incoming: NoticeLevel): NoticeItem | null {
  if (incoming !== "error" && incoming !== "warning") return null
  const candidates = visible.filter((item) => !engaged(item))
  if (candidates.length === 0) return null
  return candidates.reduce((victim, item) => {
    const rank = noticeLevelRank(item.level) - noticeLevelRank(victim.level)
    if (rank > 0) return item
    if (rank === 0 && item.order < victim.order) return item
    return victim
  })
}

/** Evicted card: drop if stale (N9, e.g. frozen in background too long) or info/success already shown >50% of ttl; otherwise return to queue front. */
function requeueEvicted(item: NoticeItem, now: number, queue: NoticeItem[]): NoticeItem[] {
  if (!fresh(item, now)) return queue
  if (item.level === "info" || item.level === "success") {
    const ttl = item.ttlMs
    if (ttl !== null && elapsedActive(item, now) > ttl * 0.5) return queue
  }
  return enqueueFront(queue, park(item))
}

/**
 * Place incoming item: show immediately if a slot is open; otherwise warning/error preempts per N5, or queues at front if user is engaged;
 * info/success never preempts and queues by level.
 */
function placeIncoming(state: NoticeState, item: NoticeItem, now: number): NoticeState {
  if (state.visible.length < state.maxVisible) {
    return { ...state, visible: [...state.visible, activate(item, now, state.hidden)] }
  }
  const victim = pickVictim(state.visible, item.level)
  if (!victim) {
    const urgent = item.level === "error" || item.level === "warning"
    return { ...state, queue: urgent ? enqueueFront(state.queue, item) : enqueueSorted(state.queue, item) }
  }
  return {
    ...state,
    visible: [...state.visible.filter((row) => row.id !== victim.id), activate(item, now, state.hidden)],
    queue: requeueEvicted(victim, now, state.queue),
  }
}

/** Entry point for N1-N6 enqueue. All timestamps are caller-supplied for testability. */
export function pushNotice(state: NoticeState, input: NoticeInput, now: number): NoticeState {
  // M7 slot admission: progress / connectivity are states, not notices.
  if (!noticeEntersSlot(input)) return state
  const current = expireVisible(state, now)
  const order = current.seq + 1
  const scope = text(input.scope)
  const dedupeKey = noticeDedupeKey(input)
  const duplicate = findDedupe(current, dedupeKey)

  // N4: new notice replaces visible/queued items with the same scope; keep the card being merged.
  let visible = current.visible
  let queue = current.queue
  if (scope) {
    const keepId = duplicate?.id ?? null
    visible = visible.filter((item) => item.scope !== scope || item.id === keepId)
    queue = queue.filter((item) => item.scope !== scope || item.id === keepId)
  }

  let next: NoticeState = { ...current, visible, queue, seq: order }

  if (duplicate) {
    const visibleIndex = visible.findIndex((item) => item.id === duplicate.id)
    if (visibleIndex >= 0) {
      visible = visible.map((item, index) => (index === visibleIndex ? mergeContent(item, input, now) : item))
      next = { ...next, visible }
    } else {
      const queueIndex = queue.findIndex((item) => item.id === duplicate.id)
      if (queueIndex >= 0) {
        const merged = mergeContent(queue[queueIndex], input, now)
        queue = queue.filter((_, index) => index !== queueIndex)
        // N3 + M3: once a queued item with the same key merges into warning/error, let it compete for visibility at the new level.
        next = placeIncoming({ ...next, queue }, merged, now)
      }
    }
    // Replacement may free a visible slot; N3 merge itself does not add a card.
    return fillVisible({ ...next, queue: capQueue(next.queue) }, now)
  }

  const item = createItem(input, order, now)
  next = placeIncoming(next, item, now)

  return fillVisible({ ...next, queue: capQueue(next.queue) }, now)
}

/** N7: expire due items, then backfill per N1. */
export function tickNotices(state: NoticeState, now: number): NoticeState {
  return expireVisible(state, now)
}

/** Dismiss any visible/queued item; backfills per N1 if a visible item was dismissed. */
export function dismissNotice(state: NoticeState, id: string, now: number): NoticeState {
  const current = expireVisible(state, now)
  const visible = current.visible.filter((item) => item.id !== id)
  const queue = current.queue.filter((item) => item.id !== id)
  if (visible.length === current.visible.length && queue.length === current.queue.length) return current
  return fillVisible({ ...current, visible, queue }, now)
}

/** 5.5.5: when no modal is open, Esc dismisses the top (newest) visible card. */
export function dismissTopNotice(state: NoticeState, now: number): NoticeState {
  const current = expireVisible(state, now)
  if (current.visible.length === 0) return current
  return dismissNotice(current, current.visible[current.visible.length - 1].id, now)
}

/**
 * Source actively retracts by scope (e.g. reconnect retracts disconnect warning). Same key also represents context end (e.g. leaving `room:<id>`):
 * queued cards created there are dropped so they never appear later (N9); already-visible cards finish normally.
 */
export function retractNoticeScope(state: NoticeState, scope: string, now: number): NoticeState {
  const target = text(scope)
  if (!target) return state
  const current = expireVisible(state, now)
  const visible = current.visible.filter((item) => item.scope !== target)
  const queue = current.queue.filter((item) => item.scope !== target && item.context !== target)
  if (visible.length === current.visible.length && queue.length === current.queue.length) return current
  return fillVisible({ ...current, visible, queue }, now)
}

/** A withdrawal ends both the notice and its context, including any
 * already visible actions. Filter the whole batch before filling a slot. */
function retireRoomNotices(state: NoticeState, rooms: ReadonlySet<string>, now: number): NoticeState {
  if (!rooms.size || (!state.visible.length && !state.queue.length)) return state
  const retired = (key: string | null) => key?.startsWith("room:") && rooms.has(key.slice(5))
  const keep = (item: NoticeItem) => !retired(item.scope) && !retired(item.context)
  const visible = state.visible.filter(keep)
  const queue = state.queue.filter(keep)
  if (visible.length === state.visible.length && queue.length === state.queue.length) return state
  const next = { ...state, visible, queue }
  const current = expireVisible(next, now)
  return current === next ? fillVisible(next, now) : current
}

/** "Clear all" for compat shim: preserves seq to prevent id reuse. */
export function clearNotices(state: NoticeState): NoticeState {
  return { ...state, visible: [], queue: [] }
}

/** Responsive visible cap change (V2 desktop/mobile are both 1); excess cards return to the queue starting from the top. */
export function setNoticeMaxVisible(state: NoticeState, maxVisible: number, now: number): NoticeState {
  const max = Number.isFinite(maxVisible) ? Math.max(0, Math.floor(maxVisible)) : NOTICE_MAX_VISIBLE
  const current = expireVisible(state, now)
  let visible = [...current.visible]
  let queue = [...current.queue]
  while (visible.length > max) {
    const item = visible[visible.length - 1]
    visible = visible.slice(0, -1)
    queue = enqueueSorted(queue, park(item))
  }
  return fillVisible({ ...current, visible, queue: capQueue(queue), maxVisible: max }, now)
}

function pausedItem(item: NoticeItem, reason: NoticePauseReason, now: number): NoticeItem {
  if (item.pausedBy.includes(reason)) return item
  const remaining = item.expiresAt === null ? item.remainingMs : Math.max(0, item.expiresAt - now)
  return {
    ...item,
    pausedBy: [...item.pausedBy, reason],
    activeMs: elapsedActive(item, now),
    activeSince: null,
    remainingMs: remaining,
    expiresAt: null,
  }
}

function resumedItem(item: NoticeItem, reason: NoticePauseReason, now: number): NoticeItem {
  if (!item.pausedBy.includes(reason)) return item
  const pausedBy = item.pausedBy.filter((row) => row !== reason)
  if (pausedBy.length > 0) return { ...item, pausedBy }
  return {
    ...item,
    pausedBy,
    activeSince: now,
    expiresAt: item.remainingMs === null ? null : now + item.remainingMs,
  }
}

/** N8: hover / focus pauses the card; reasons stack and resume only once all are cleared. */
export function pauseNotice(
  state: NoticeState,
  id: string,
  reason: NoticePauseReason,
  now: number,
): NoticeState {
  const current = expireVisible(state, now)
  let changed = false
  const visible = current.visible.map((item) => {
    if (item.id !== id) return item
    const next = pausedItem(item, reason, now)
    changed = changed || next !== item
    return next
  })
  return changed ? { ...current, visible } : current
}

export function resumeNotice(
  state: NoticeState,
  id: string,
  reason: NoticePauseReason,
  now: number,
): NoticeState {
  const current = expireVisible(state, now)
  let changed = false
  const visible = current.visible.map((item) => {
    if (item.id !== id) return item
    const next = resumedItem(item, reason, now)
    changed = changed || next !== item
    return next
  })
  return changed ? { ...current, visible } : current
}

/** N8 hidden: moving the page to background freezes countdowns on all visible cards (including newly shown ones) and resumes remaining time on return. */
export function setNoticesHidden(state: NoticeState, hidden: boolean, now: number): NoticeState {
  if (state.hidden === hidden) return state
  const current = expireVisible(state, now)
  const visible = current.visible.map((item) =>
    hidden ? pausedItem(item, "hidden", now) : resumedItem(item, "hidden", now),
  )
  return { ...current, visible, hidden }
}

export type NoticeEvent =
  | { type: "push"; notice: NoticeInput; now: number }
  | { type: "tick"; now: number }
  | { type: "dismiss"; id: string; now: number }
  | { type: "dismiss-top"; now: number }
  | { type: "pause"; id: string; reason: NoticePauseReason; now: number }
  | { type: "resume"; id: string; reason: NoticePauseReason; now: number }
  | { type: "retract-scope"; scope: string; now: number }
  | { type: "retire-rooms"; rooms: ReadonlySet<string>; now: number }
  | { type: "set-max-visible"; maxVisible: number; now: number }
  | { type: "set-hidden"; hidden: boolean; now: number }
  | { type: "clear" }

/** Single reducer export; UI plugs it straight into useReducer later. */
export function noticeReducer(state: NoticeState, event: NoticeEvent): NoticeState {
  switch (event.type) {
    case "push":
      return pushNotice(state, event.notice, event.now)
    case "tick":
      return tickNotices(state, event.now)
    case "dismiss":
      return dismissNotice(state, event.id, event.now)
    case "dismiss-top":
      return dismissTopNotice(state, event.now)
    case "pause":
      return pauseNotice(state, event.id, event.reason, event.now)
    case "resume":
      return resumeNotice(state, event.id, event.reason, event.now)
    case "retract-scope":
      return retractNoticeScope(state, event.scope, event.now)
    case "retire-rooms":
      return retireRoomNotices(state, event.rooms, event.now)
    case "set-max-visible":
      return setNoticeMaxVisible(state, event.maxVisible, event.now)
    case "set-hidden":
      return setNoticesHidden(state, event.hidden, event.now)
    case "clear":
      return clearNotices(state)
    default:
      return state
  }
}

/** 5.5.5: clicking an action button closes the card by default; actions with keepOpen (e.g. expand details) keep it open. */
export function noticeActionCloses(action: NoticeAction): boolean {
  return action.keepOpen !== true
}

export type NoticeAnnouncement = {
  politeness: "polite" | "assertive"
  text: string
}

/** 5.7.4: assertive for error, polite otherwise; concatenates fields only with no copy inspection. */
export function announcementFor(item: Pick<NoticeItem, "level" | "title" | "body">): NoticeAnnouncement {
  const body = item.body.trim()
  return {
    politeness: item.level === "error" ? "assertive" : "polite",
    text: body ? tpl`${item.title}. ${body}` : item.title,
  }
}

/** Short aliases from the design doc (impl plan section 2.1); identical semantics to the named exports above. */
export const tick = tickNotices
export const dismiss = dismissNotice
export const pauseForFocus = (state: NoticeState, id: string, now: number): NoticeState =>
  pauseNotice(state, id, "focus", now)
export const retractScope = retractNoticeScope

/**
 * Compat shim design (this deliverable ships only the core, **without modifying** useRelay / UI):
 *
 * Existing `type Notice = { text: string; tone: "warn" | "bad"; codes?: NoticeCode[] } | null`
 * connects to this reducer in the next phase under these rules; call sites don't construct NoticeItem directly:
 * - `setNotice(null)` / `notify("", tone)`  -> `clearNotices(state)` (empty string clears, not a blank notice)
 * - `notify(text, "warn")`                  -> `{ level: "warning", title: text, body: "" }`
 * - `notify(text, "bad")`                   -> `{ level: "error", title: text, body: "" }` (transition; add 5.5.7 body/actions on full integration)
 * - `codes` performs a single **explicit allowlist** admission check and serves as default dedupeKey; lifecycle still depends only on level/scope/key:
 *     connectivity -> connection chip / banner (warning/success with scope: "connection")
 *     progress / compaction / summarization / truncated / lazy-send -> StatusLine, never the notice stack
 *     everything else -> notice stack
 * - The 132 call sites split into "progress -> StatusLine; connectivity -> connection state; rest -> notify";
 *   never guess category from title/body in the reducer; callers pass `dedupeKey` / `scope` explicitly.
 */
