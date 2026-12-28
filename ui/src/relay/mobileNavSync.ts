import { mobileNavFromPrefsSubset } from "../pi/model/prefs.ts"
import type { PiMobileNavMode as Mode } from "../pi/mobile/types.ts"
import { t } from "../i18n/index.ts"
import { newCid } from "./protocol.ts"

type Frame = Record<string, unknown>
type Storage = {
  get(key: string): string | null
  set(key: string, value: string): boolean
  remove(key: string): void
}
type Snapshot = { mode: Mode | null; rev: number; navRev: number; navEdit?: string; saving?: boolean; savedNavRev?: number }
type Choice = { mode: Mode; base: number; conditional: boolean; prior?: string }
export type NavStatus = "ready" | "waiting" | "saving" | "memory" | "conflict" | "local" | "failed"
const KEY = "pi_remote_nav_pending_v1"
const revision = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0

function parseSnapshot(raw: unknown, confirm: boolean): Snapshot | null {
  if (raw === null) return { mode: null, rev: 0, navRev: 0 }
  if (!raw || typeof raw !== "object") return null
  const { rev, navRev, navEdit, subset, persisted, savedNavRev } = raw as Frame
  if (confirm && persisted !== undefined && typeof persisted !== "boolean") return null
  if (!revision(rev) || !subset || typeof subset !== "object" || Array.isArray(subset)) return null
  if (confirm && (!revision(navRev) || navRev > rev)) return null
  const saving = confirm && persisted === false
  if (confirm && savedNavRev !== undefined &&
      (!saving || !revision(savedNavRev) || !revision(navRev) || savedNavRev > navRev)) return null
  const mode = mobileNavFromPrefsSubset(subset)
  if (!mode && ("mobileNav" in subset || (confirm && navRev !== 0))) return null
  return { mode, rev, navRev: revision(navRev) ? navRev : rev, navEdit: typeof navEdit === "string" ? navEdit : undefined,
    saving, savedNavRev: saving && revision(savedNavRev) ? savedNavRev : undefined }
}

/**
 * One sender per tab. Only an explicit click creates work. A newer click
 * supersedes the queued one, while the outstanding receipt is still used
 * to advance the revision. Reloading the tab requires the same sign-in,
 * relay and account. The login id is an opaque marker, never a credential.
 */
export function createMobileNavSync(storage: Storage, adopt: (mode: Mode) => void, status: (state: NavStatus) => void) {
  let scope = ""
  let confirm = false
  let snapshot: Snapshot | null = null
  let pending: Choice | null = null
  let sent: { id: string; choice: Choice } | null = null
  let publish: ((frame: Frame) => boolean) | null = null
  let retry: ReturnType<typeof setTimeout> | null = null
  let attempts = 0

  function read(): Choice | null {
    try {
      const value = JSON.parse(storage.get(KEY) || "null")
      const mode = mobileNavFromPrefsSubset(value)
      if (!mode || value.scope !== scope || !revision(value.base)) return null
      return { mode, base: value.base, conditional: true, prior: typeof value.prior === "string" ? value.prior : undefined }
    } catch { return null }
  }

  function remember() {
    if (!pending || !confirm) return
    const { mode, base, prior } = pending
    const persisted = storage.set(KEY, JSON.stringify({ scope, mobileNav: mode, base, prior: sent?.id ?? prior }))
    if (!persisted) storage.remove(KEY)
    const saving = !sent && snapshot?.saving && snapshot.mode === mode
    status(!persisted ? "memory" : saving ? "saving" : "waiting")
  }

  function cancelRetry() {
    if (retry !== null) clearTimeout(retry)
    retry = null
  }

  function settle(result: NavStatus) {
    cancelRetry()
    attempts = 0
    pending = sent = null
    storage.remove(KEY)
    if (snapshot?.mode) adopt(snapshot.mode)
    status(result)
  }

  function retryLater() {
    if (!pending || !publish || retry !== null) return
    if (attempts >= 4) { settle("failed"); return }
    retry = setTimeout(() => { retry = null; flush() }, 350 * (2 ** attempts++))
  }

  function flush() {
    if (!pending || sent || !publish || !snapshot || retry !== null) return
    const { mode, conditional, prior } = pending
    let expectedNavRev = pending.base
    if (conditional) {
      if (snapshot.mode === mode) {
        // Keep the original base for a restart from the last disk state.
        // While connected the relay owns retries, so send nothing here.
        if (!snapshot.saving) settle("ready")
        return
      }
      // If an ACK was lost just before another click, the relay can prove
      // that the intervening revision was ours, even after a restart.
      if (prior && snapshot.navEdit === prior) {
        expectedNavRev = snapshot.navRev
        if (!snapshot.saving) pending.base = expectedNavRev
      }
      if (expectedNavRev !== snapshot.navRev) { settle("conflict"); return }
      if (!confirm) { settle("local"); return }
    }
    const id = newCid()
    const frame = { type: "prefs_set", id, subset: { mobileNav: mode },
      ...(conditional ? { expectedNavRev } : {}) }
    sent = { id, choice: pending }
    remember()
    if (!publish(frame)) {
      sent = null
      pending.conditional = true
      retryLater()
    }
  }

  function disconnect() {
    cancelRetry()
    publish = null
    if (pending) {
      pending.conditional = true
      if (sent) pending.prior = sent.id
    }
    sent = null
  }

  function reset() {
    disconnect()
    snapshot = pending = null
    attempts = 0
    scope = ""
    confirm = false
    storage.remove(KEY)
    status("ready")
  }

  /** Auth snapshots replace prior state, including when a relay was restored from disk. */
  function connect(owner: { relayId: string; accountId: string; loginId: string }, caps: string[], raw: unknown, send: (frame: Frame) => boolean) {
    disconnect()
    if (!caps.includes("prefs.sync") || !owner.relayId || !owner.loginId) { reset(); return }
    const key = JSON.stringify([owner.relayId, owner.accountId, owner.loginId])
    if (scope !== key) pending = null
    scope = key
    confirm = caps.includes("prefs.confirm")
    snapshot = parseSnapshot(raw, confirm)
    publish = send
    attempts = 0
    if (confirm) pending ??= read()
    if (!pending) {
      storage.remove(KEY)
      if (snapshot?.mode) adopt(snapshot.mode)
      status(snapshot?.saving ? "saving" : "ready")
      return
    }
    adopt(pending.mode)
    remember()
    flush()
  }

  function choose(mode: Mode): boolean {
    if (mode !== "list" && mode !== "drawer") return false
    if (!scope || (!confirm && (!publish || !snapshot))) { status("local"); return false }
    const base = snapshot?.saving ? snapshot.savedNavRev ?? pending?.base ?? snapshot.navRev : snapshot?.navRev ?? 0
    const prior = sent?.id ?? pending?.prior ?? (snapshot?.saving ? snapshot.navEdit : undefined)
    pending = { mode, base, prior, conditional: !publish || !snapshot }
    if (retry === null) attempts = 0
    remember()
    flush()
    return true
  }

  function receive(frame: Frame) {
    if (!publish) return
    const ack = frame.type === "prefs_saved"
    if (ack && (!sent || (confirm && frame.id !== sent.id))) return
    const next = ack && !confirm && sent && revision(frame.rev)
      ? { mode: sent.choice.mode, rev: frame.rev, navRev: frame.rev }
      : parseSnapshot(frame, confirm)
    if (!next) return
    if (!ack && snapshot && next.rev <= snapshot.rev) {
      // Accept only an exact transition from memory to durable storage.
      if (next.rev !== snapshot.rev || !snapshot.saving || next.saving ||
          next.mode !== snapshot.mode || next.navRev !== snapshot.navRev || next.navEdit !== snapshot.navEdit) return
    }
    const previous = snapshot
    if (!snapshot || next.rev >= snapshot.rev) snapshot = next
    if (ack && sent) {
      const { choice: completed, id } = sent
      sent = null
      attempts = 0
      if (completed === pending) {
        if (frame.conflict === true || snapshot.mode !== completed.mode) { settle("conflict"); return }
        if (!snapshot.saving) { settle("ready"); return }
        completed.base = snapshot.savedNavRev ?? completed.base
        completed.conditional = true
        completed.prior = id
        remember()
        return
      }
      if (pending) pending.base = snapshot.saving ? snapshot.savedNavRev ?? pending.base : snapshot.navRev
    }
    if (pending) flush()
    else {
      if (snapshot.mode && snapshot.mode !== previous?.mode) adopt(snapshot.mode)
      if (!!snapshot.saving !== !!previous?.saving) status(snapshot.saving ? "saving" : "ready")
    }
  }

  function rejected(id: string, code: string): boolean {
    if (!sent || sent.id !== id) return false
    sent = null
    if (code === "rate_limited" || code === "server_error") retryLater()
    else settle("failed")
    return true
  }

  return { connect, disconnect, reset, choose, receive, rejected }
}

export function navStatusText(state: NavStatus): string {
  if (state === "saving") return t("Settings synced. The relay will retry saving them to disk.")
  if (state === "waiting") return t("Waiting to sync navigation.")
  if (state === "memory") return t("Keep this tab open until navigation syncs.")
  if (state === "conflict") return t("Navigation changed on another device. Review the current choice before changing it again.")
  if (state === "local") return t("Navigation cannot sync on this connection. Check your choice when you reconnect.")
  if (state === "failed") return t("Navigation did not sync. Check your connection and try again.")
  return ""
}
