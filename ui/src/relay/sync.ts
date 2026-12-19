/**
 * Mirror sync state machine (no React dependency for easy unit testing).
 *
 * Relay storage assigns increasing seq numbers to persisted records (message_end / remote_message), rotating rev on reset.
 *  - Full snapshot: {rev, seq, messages}
 *  - Delta snapshot: {delta:true, rev, baseSeq, seq, messages} (reconnect reply with `since`, or tail-fill broadcast)
 *  - room_event: persisted events carry {seq, rev}; streaming events do not
 * Viewer tracks {rev, seq}: ignores duplicates, requests delta with `since` on gaps, requests full on rev change.
 */

export type SyncState = { room: string; rev: string | null; seq: number }

export type SyncAction = "full" | "append" | "apply" | "ignore" | "resync-since" | "resync-full"

export const emptySync = (room = ""): SyncState => ({ room, rev: null, seq: 0 })

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null
}

export function snapshotStep(
  sync: SyncState,
  frame: { delta?: unknown; rev?: unknown; seq?: unknown; baseSeq?: unknown },
): { action: SyncAction; next: SyncState } {
  const rev = str(frame.rev)
  const seq = num(frame.seq)
  const seqKnown = typeof frame.seq === "number" && Number.isFinite(frame.seq)
  if (frame.delta !== true) {
    // Full snapshots also belong to a specific (rev, seq): ignore late stale full frames (same rev, lower seq)
    // so already-applied deltas aren't rolled back (UI relay M-2). Legacy frames without rev/seq are accepted as before.
    if (rev !== null && sync.rev === rev && seqKnown && seq < sync.seq) return { action: "ignore", next: sync }
    return { action: "full", next: { room: sync.room, rev, seq } }
  }
  if (!rev || rev !== sync.rev) return { action: "resync-full", next: sync }
  const base = num(frame.baseSeq)
  if (base === sync.seq) return { action: "append", next: { ...sync, seq: Math.max(seq, sync.seq) } }
  if (seq <= sync.seq) return { action: "ignore", next: sync }
  return { action: "resync-since", next: sync }
}

export function eventStep(sync: SyncState, seqValue: unknown, revValue: unknown): { action: SyncAction; next: SyncState } {
  const seq = num(seqValue)
  if (!seq) return { action: "apply", next: sync }
  const rev = str(revValue)
  if (rev && rev !== sync.rev) {
    // Room storage was just created (empty on subscribe): attach directly to the first record
    if (!sync.rev && sync.seq === 0 && seq === 1) return { action: "apply", next: { ...sync, rev, seq } }
    return { action: "resync-full", next: sync }
  }
  if (seq <= sync.seq) return { action: "ignore", next: sync }
  if (seq === sync.seq + 1) return { action: "apply", next: { ...sync, seq } }
  return { action: "resync-since", next: sync }
}
