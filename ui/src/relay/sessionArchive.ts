import type { Item } from "./transcript"

export type SessionLastModel = {
  provider?: string
  modelId: string
  name?: string
}

export function parseSessionLastModel(raw: unknown): SessionLastModel | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const modelId =
    typeof rec.modelId === "string" && rec.modelId.trim()
      ? rec.modelId.trim()
      : typeof rec.id === "string" && rec.id.trim()
        ? rec.id.trim()
        : ""
  if (!modelId) return null
  const provider = typeof rec.provider === "string" && rec.provider.trim() ? rec.provider.trim() : ""
  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : ""
  return {
    ...(provider ? { provider } : {}),
    modelId,
    ...(name ? { name } : {}),
  }
}

export type ArchiveMessage = {
  id: string
  role: "user" | "assistant"
  text: string
  timestamp?: number
  /**
   * Crypto Phase 3: the text arrived sealed as an ACK-level envelope
   * (enc:1 + ct, plaintext is the UTF-8 text). useRelay decrypts these
   * on arrival and only ever stores the decrypted form in the cache.
   */
  enc?: number
  ct?: string
}

export type ArchiveSession = {
  id: string
  clearedAt?: number
  cwd?: string
  name?: string | null
  firstMessage?: string | null | { enc: 1; ct: string }
  messageCount?: number
  lastModel?: SessionLastModel | null
  lastThinkingLevel?: string | null
  truncated?: boolean
  omitted?: number
  messages: ArchiveMessage[]
  /**
   * Crypto Phase 3: whole-payload sealed form -- enc:1 + ct whose
   * plaintext (ACK key) is the JSON of { messages } (or a bare message
   * array). Decrypted on arrival in useRelay; the cached copy is the
   * decrypted session, never the blob.
   */
  enc?: number
  ct?: string
}

export type SessionArchiveView = {
  items: Item[]
  truncated: boolean
  omitted: number
  total: number
}

/** Convert session body read from device into renderable transcript items. */
export function archiveToItems(messages: ArchiveMessage[]): Item[] {
  const items: Item[] = []
  for (const message of messages) {
    const text = typeof message.text === "string" ? message.text : ""
    if (!text.trim()) continue
    const key = `archive-${message.id || items.length}`
    if (message.role === "user") {
      items.push({ kind: "user", key, text, images: [], timestamp: message.timestamp })
    } else if (message.role === "assistant") {
      items.push({
        kind: "assistant",
        key,
        blocks: [{ kind: "text", text }],
        timestamp: message.timestamp,
      })
    }
  }
  return items
}

/** Select only the authorized generation. A temporary transport failure can
 * retain an existing preview, but a revoked or replaced file cannot. */
export function selectedArchiveSession(
  snapshot: ReadonlyMap<string, ArchiveSession>,
  target: { deviceId: string; id: string; clearedAt?: number } | null,
  status: { state: string; code?: string } | null,
): ArchiveSession | undefined {
  if (!target?.deviceId || !target.id) return
  if (status?.state === "unavailable" &&
    ["not_found", "crypto_required", "invalid_response", "access_changed", "session_outside_root"].includes(status.code || "")) return
  const session = snapshot.get(`${target.deviceId}\n${target.id}`)
  if (session?.id !== target.id || (session.clearedAt ?? 0) !== (target.clearedAt ?? 0)) return
  return session
}

export function archiveView(session: ArchiveSession | undefined): SessionArchiveView | null {
  if (!session || !Array.isArray(session.messages)) return null
  const items = archiveToItems(session.messages)
  // A confirmed empty file should not fall back to an older first-message preview.
  if (!items.length && session.messages.length > 0) return null
  return {
    items,
    truncated: session.truncated === true,
    omitted: Number(session.omitted) || 0,
    total: Number(session.messageCount) || items.length,
  }
}

/* ── Session archive cache (UI relay M-4: unbounded growth) ─────────────────────────────────
 * Keys are `${deviceId}\n${sessionId}` (matching useRelay archivesRef). Map insertion order is
 * LRU order: reads and writes move keys to the tail, evicting oldest entries past the cap.
 * Prevents long-lived tabs from growing memory monotonically as users browse unloaded sessions. */

/** Max cached session archives (~200KB cap each, 32 entries ~ several MB). */
export const SESSION_ARCHIVE_MAX_ENTRIES = 32

/** Store entry and enforce LRU cap; returns evicted keys (for unified invalidation/logging). */
export function rememberSessionArchive(
  map: Map<string, ArchiveSession>,
  key: string,
  session: ArchiveSession,
  limit = SESSION_ARCHIVE_MAX_ENTRIES,
): string[] {
  map.delete(key)
  map.set(key, session)
  const evicted: string[] = []
  const max = Math.max(1, Math.trunc(limit))
  while (map.size > max) {
    const oldest = map.keys().next().value as string | undefined
    if (oldest === undefined) break
    map.delete(oldest)
    evicted.push(oldest)
  }
  return evicted
}

/** Read entry and bump to LRU tail; returns undefined on miss. */
export function touchSessionArchive(map: Map<string, ArchiveSession>, key: string): ArchiveSession | undefined {
  const session = map.get(key)
  if (!session) return undefined
  map.delete(key)
  map.set(key, session)
  return session
}
