/**
* Long-session history backfill (R2-5 / P3-7) pure logic: response normalization, entry->message conversion,
* active branch slicing, fingerprint alignment, and pagination. No React/DOM; I/O lives in `loadEarlierHistory` (useRelay).
*
*
* Extension `cmdGetEntries`'s `since` returns entries strictly *after* a match (forward paging),
* so it cannot page backward directly; UI transcripts hold messages without entry IDs, so they cannot send a cursor directly.
* This module uses a tail-window approach compatible with the existing command surface (zero protocol/extension/relay changes):
* 1. `get_entries({limit})` returns tail window `entries + total`: window start index
* = `total - entries.length`, atomically consistent with the response; entries append only at tail so indices never drift;
* 2. Entries carry `id / parentId`: walk backward from `leaf` (or known cursor) along `parentId` to recover
* the active branch chain inside the window, automatically excluding side branches
* (matches extension `mirrorMessages`);
* 3. Initial cursor is discovered by aligning the "transcript head fingerprint sequence" against the branch chain (`findAnchor`);
* subsequent pages use `(entryId, flatIndex)` as cursor to compute exact `limit` for the next window.
* Page boundaries always land on "entries that emit visible transcript items" so non-visible entries like `toolResult`
* stay in the same slice as their owning assistant entry without splitting tool cards into orphans.
*/
import { textOf, type AgentMessage, type Item } from "./transcript.ts"

/** Max visible items (messages) fetched per page; raw entry window is sized separately (see useRelay). */
export const HISTORY_PAGE_MESSAGES = 60
/** Initial and maximum flat entry count per page window (including non-visible entries). */
export const HISTORY_WINDOW_START = 384
export const HISTORY_WINDOW_MAX = 16384
/** Initial entry count for the first cursor-discovery window. */
export const HISTORY_DISCOVERY_START = 512

export type RawEntry = {
id?: unknown
parentId?: unknown
type?: unknown
timestamp?: unknown
message?: { role?: unknown; content?: unknown; command?: unknown; summary?: unknown; [key: string]: unknown}
content?: unknown
customType?: unknown
display?: unknown
details?: unknown
summary?: unknown
fromId?: unknown
tokensBefore?: unknown
[key: string]: unknown
}

export type EntriesResult = {
entries: RawEntry[]
total: number
leafId: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
return!!value && typeof value === "object" &&!Array.isArray(value)
}

/** Normalize `get_entries` response: return null on invalid shape (caller treats as failure) without guessing fields. */
export function parseEntriesResult(data: unknown): EntriesResult | null {
if (!isRecord(data) ||!Array.isArray(data.entries)) return null
const total = typeof data.total === "number" && Number.isFinite(data.total)? data.total: data.entries.length
return {
entries: data.entries as RawEntry[],
total,
leafId: typeof data.leafId === "string" && data.leafId? data.leafId: null,
}
}

export function entryIdOf(entry: RawEntry | undefined | null): string {
return entry && typeof entry.id === "string"? entry.id: ""
}

function parentIdOf(entry: RawEntry): string {
return typeof entry.parentId === "string" && entry.parentId? entry.parentId: ""
}

/** Entry timestamp -> ms (matches extension `entryTime`: numbers verbatim, strings via Date.parse, invalid -> 0). */
function entryTimeMs(value: unknown): number {
const n = typeof value === "number"? value: typeof value === "string"? Date.parse(value): NaN
return Number.isFinite(n)? n: 0
}

/**
* Entry -> mirrored message (matches extension `mirrorMessages`: `message` verbatim;
* `custom_message` -> custom; `branch_summary` -> branchSummary; `compaction` -> compactionSummary;
* `system` excluded). Image locator fields added during `shrinkEntryDeep` pass through verbatim.
*/
export function entriesToMessages(entries: RawEntry[]): AgentMessage[] {
const out: AgentMessage[] = []
for (const e of entries) {
if (!e || typeof e!== "object") continue
if (e.type === "message") {
const m = e.message
if (isRecord(m) && typeof m.role === "string" && m.role!== "system") out.push(m as AgentMessage)
} else if (e.type === "custom_message") {
out.push({
role: "custom",
customType: typeof e.customType === "string"? e.customType: undefined,
content: e.content?? [],
display: typeof e.display === "boolean"? e.display: undefined,
details: e.details,
timestamp: entryTimeMs(e.timestamp),
})
} else if (e.type === "branch_summary" && e.summary) {
out.push({
role: "branchSummary",
summary: e.summary as string,
fromId: typeof e.fromId === "string"? e.fromId: undefined,
timestamp: entryTimeMs(e.timestamp),
})
} else if (e.type === "compaction") {
out.push({
role: "compactionSummary",
summary: typeof e.summary === "string"? e.summary: undefined,
tokensBefore: typeof e.tokensBefore === "number"? e.tokensBefore: undefined,
timestamp: entryTimeMs(e.timestamp),
})
} else if (!e.type && typeof (e as { role?: unknown}).role === "string" && (e as { role?: string}).role!== "system") {
out.push(e as unknown as AgentMessage)
}
}
return out
}

/**
* Whether this entry produces a visible transcript item (aligned with `appendSettled`):
* `toolResult` only fills an existing tool card; `custom` with `display=false` is skipped;
* `system` is excluded. Used by both pagination counts and fingerprint sequences.
*/
export function isItemEntry(entry: RawEntry): boolean {
if (!entry || typeof entry!== "object") return false
if (entry.type === "message") {
const m = entry.message
if (!isRecord(m) || typeof m.role!== "string" || m.role === "system") return false
return m.role!== "toolResult"
}
if (entry.type === "custom_message") return entry.display!== false
if (entry.type === "branch_summary") return!!entry.summary
if (entry.type === "compaction") return true
if (!entry.type && typeof (entry as { role?: unknown}).role === "string") {
const role = (entry as { role?: string}).role
return role!== "system" && role!== "toolResult"
}
return false
}

/* ---------------- Fingerprints (for alignment, not identity) ---------------- */

export type Fingerprint = { kind: string; text: string}

const FP_TEXT_MAX = 80

function fpText(text: string): string {
return text.replace(/\s+/g, " ").trim().slice(0, FP_TEXT_MAX)
}

/** Assistant message fingerprint text: prose + tool names (tool-only messages have empty prose and rely on tool sequence). */
function assistantFpText(content: unknown): string {
const tools: string[] = []
if (Array.isArray(content)) {
for (const block of content) {
if (isRecord(block) && block.type === "toolCall" && typeof block.name === "string" && block.name) tools.push(block.name)
}
}
return fpText(textOf(content) + "\u0001" + tools.join(","))
}

export function entryFingerprint(entry: RawEntry): Fingerprint | null {
if (!isItemEntry(entry)) return null
if (entry.type === "custom_message") return { kind: "custom", text: fpText(textOf(entry.content))}
if (entry.type === "branch_summary" || entry.type === "compaction") {
return { kind: "summary", text: fpText(typeof entry.summary === "string"? entry.summary: "")}
}
const m = (entry.type === "message"? entry.message: entry) as RawEntry["message"]
if (!isRecord(m)) return null
const role = typeof m.role === "string"? m.role: ""
if (role === "user") return { kind: "user", text: fpText(textOf(m.content))}
if (role === "assistant") return { kind: "assistant", text: assistantFpText(m.content)}
if (role === "bashExecution") return { kind: "bash", text: fpText(typeof m.command === "string"? m.command: "")}
if (role === "branchSummary" || role === "compactionSummary") {
return { kind: "summary", text: fpText(typeof m.summary === "string"? m.summary: "")}
}
return { kind: "custom", text: fpText(textOf(m.content) || (typeof m.summary === "string"? m.summary: ""))}
}

export function itemFingerprint(item: Item): Fingerprint | null {
switch (item.kind) {
case "user":
return { kind: "user", text: fpText(item.text)}
case "assistant": {
const texts: string[] = []
const tools: string[] = []
for (const block of item.blocks) {
if (block.kind === "text") texts.push(block.text)
else if (block.kind === "tool") tools.push(block.name)
}
return { kind: "assistant", text: fpText(texts.join("\n") + "\u0001" + tools.join(","))}
}
case "bash":
return { kind: "bash", text: fpText(item.command)}
case "summary":
return { kind: "summary", text: fpText(item.text)}
case "custom":
return { kind: "custom", text: fpText(item.text)}
}
}

/**
* Transcript head fingerprint sequence (for initial cursor discovery): up to 10 items from index 0;
* stops at optimistic echo / live bubbles (not part of history alignment);
* skips `patchTool` orphan tool cards (key prefix `t`) since they have no standalone entry.
*/
export function headFingerprints(items: Item[]): Fingerprint[] {
const out: Fingerprint[] = []
for (const item of items) {
if (out.length >= 10) break
if (item.kind === "assistant" && item.live) break
if (item.kind === "user" && item.echo!== undefined) break
if (item.key.startsWith("t")) continue
const fp = itemFingerprint(item)
if (fp) out.push(fp)
}
return out
}

/* ---------------- Branch chain & window slicing ---------------- */

export type ChainEntry = { entry: RawEntry; id: string; index: number}

/** Starting index of this window inside the full entry array (atomically consistent with response). */
export function windowStartOf(result: EntriesResult): number {
return Math.max(0, result.total - result.entries.length)
}

/**
* Active branch chain within the window: walk `parentId` backward from `fromId` to window edge (returned forward-ordered ending at `fromId`).
* Returns empty array if `fromId` is outside the window. Side branches are automatically excluded.
*/
export function chainInWindow(result: EntriesResult, fromId: string): ChainEntry[] {
if (!fromId) return []
const start = windowStartOf(result)
const byId = new Map<string, ChainEntry>()
result.entries.forEach((entry, i) => {
const id = entryIdOf(entry)
if (id) byId.set(id, { entry, id, index: start + i})
})
const chain: ChainEntry[] = []
const seen = new Set<string>()
let cur = byId.get(fromId)
while (cur &&!seen.has(cur.id)) {
seen.add(cur.id)
chain.push(cur)
const parent = parentIdOf(cur.entry)
cur = parent? byId.get(parent): undefined
}
chain.reverse()
return chain
}

export type AnchorHit = { id: string; index: number; chainPos: number}

/**
* Find the alignment point for the transcript head inside the branch chain: head fingerprints must match contiguously
* against visible chain entries; the first entry of the matched span is the initial cursor.
* Picks the longest contiguous match; ties pick the latest occurrence (a slightly newer cursor may repeat 1-2 visible items,
* whereas an older cursor would silently leave a gap).
* Requires >= 2 matched items (or 1 if transcript has only 1 item total).
*/
export function findAnchor(chain: ChainEntry[], head: Fingerprint[]): AnchorHit | null {
if (!head.length ||!chain.length) return null
const seg: { pos: number; fp: Fingerprint}[] = []
chain.forEach((ce, pos) => {
const fp = entryFingerprint(ce.entry)
if (fp) seg.push({ pos, fp})
})
if (!seg.length) return null
const same = (a: Fingerprint, b: Fingerprint) => a.kind === b.kind && a.text === b.text
let best: { segAt: number; run: number} | null = null
for (let s = 0; s < seg.length; s += 1) {
if (!same(seg[s].fp, head[0])) continue
let run = 0
while (s + run < seg.length && run < head.length && same(seg[s + run].fp, head[run])) run += 1
if (!best || run > best.run || (run === best.run && s > best.segAt)) best = { segAt: s, run}
}
const need = Math.min(2, head.length)
if (!best || best.run < need) return null
const pos = seg[best.segAt].pos
return { id: chain[pos].id, index: chain[pos].index, chainPos: pos}
}

export type HistorySlice = {
/** Messages converted from this slice (forward order, strictly before cursor); may be empty if window is too small. */
messages: AgentMessage[]
/** Oldest entry in this slice = cursor for next page; null if slice is empty. */
oldest: ChainEntry | null
/** No earlier entries exist above this slice (reached branch root). */
reachedRoot: boolean
/** Truncated by window edge (earlier chain lies outside window): caller should widen window and re-slice for a full page. */
windowBounded: boolean
/** Count of visible items included in this slice. */
itemCount: number
}

/**
* Slice up to `pageSize` visible items before cursor from the branch chain, cutting cleanly on a visible entry
* (keeps `toolResult` attached to its assistant entry). `chain` must end at cursor (i.e. `chainInWindow(result, cursorId)`).
*/
export function slicePageBefore(chain: ChainEntry[], cursorId: string, pageSize: number): HistorySlice {
const pos = chain.findIndex((ce) => ce.id === cursorId)
if (pos < 0) return { messages: [], oldest: null, reachedRoot: false, windowBounded: true, itemCount: 0}
if (pos === 0) {
const root =!parentIdOf(chain[0].entry)
return { messages: [], oldest: null, reachedRoot: root, windowBounded:!root, itemCount: 0}
}
const visibleAt: number[] = []
for (let i = 0; i < pos; i += 1) if (isItemEntry(chain[i].entry)) visibleAt.push(i)
if (!visibleAt.length) {
// Only non-visible entries precede cursor in this window: caller must widen the window to find a boundary.
const bounded =!!parentIdOf(chain[0].entry)
return { messages: [], oldest: null, reachedRoot:!bounded, windowBounded: bounded, itemCount: 0}
}
const take = Math.min(pageSize, visibleAt.length)
const from = visibleAt[visibleAt.length - take]
const slice = chain.slice(from, pos)
const rootAtStart = from === 0 &&!parentIdOf(chain[0].entry)
return {
messages: entriesToMessages(slice.map((ce) => ce.entry)),
oldest: chain[from],
reachedRoot: rootAtStart,
windowBounded: from === 0 &&!!parentIdOf(chain[0].entry) && take < pageSize,
itemCount: take,
}
}
