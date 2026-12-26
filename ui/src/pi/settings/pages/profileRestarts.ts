import { preferenceObject, writePreferenceRecord } from "../../model/localPreferences.ts"
import { SETTINGS_OVERLAY_STORAGE_KEY, settingsOverlayBookOf } from "./settingsWrite.ts"

export const PROFILE_RESTART_KEY = "pi_remote_profile_restarts_v1"
type Store = Pick<Storage, "getItem" | "setItem">
type Marks = Record<string, number>

function marksOf(value: unknown) {
  const marks: Marks = Object.create(null)
  if (!preferenceObject(value) || value.v !== 1 || !preferenceObject(value.entries)) return marks
  for (const [target, stamp] of Object.entries(value.entries)) {
    if (target.startsWith("[") && typeof stamp === "number" && Number.isSafeInteger(stamp) && stamp >= 0) {
      marks[target] = stamp
    }
  }
  return marks
}

/** Persist only restart reminders. Device settings can include resource
 * names and private paths, so a browser never needs a second copy. Existing
 * reminders are imported without changing the user's original data. */
export class ProfileRestarts {
  private readonly storage: () => Store | null
  private marks?: Marks
  private readonly listeners = new Set<() => void>()

  constructor(storage: () => Store | null) {
    this.storage = storage
  }

  private read(): Marks {
    const store = this.storage()
    if (!store) return this.marks ?? Object.create(null)
    try {
      const marks = marksOf(JSON.parse(store.getItem(PROFILE_RESTART_KEY) ?? "null"))
      const old = settingsOverlayBookOf(store.getItem(SETTINGS_OVERLAY_STORAGE_KEY))
      for (const [target, entry] of Object.entries(old)) {
        if (Object.hasOwn(marks, target) || entry.restartRequired === false || !target.startsWith("[")) continue
        marks[target] = entry.writtenAt || 1
      }
      return marks
    } catch {
      return this.marks ?? Object.create(null)
    }
  }

  pendingAt(target: string) {
    this.marks ??= this.read()
    return this.marks[target] ?? 0
  }

  pending(target: string) {
    return this.pendingAt(target) > 0
  }

  set(target: string, pending: boolean, at = Date.now()) {
    if (!target.startsWith("[")) return
    const marks = this.read()
    // A delayed restart receipt must not clear a newer setting.
    if (!pending && (!(marks[target] > 0) || marks[target] > at)) return
    const stamp = pending ? at : 0
    let next = { ...marks, [target]: stamp }
    const result = writePreferenceRecord(this.storage(), PROFILE_RESTART_KEY, 1, latest => {
      const saved = marksOf(latest)
      if (!pending && saved[target] > at) { next = { ...marks, ...saved }; return null }
      next = { ...marks, ...saved, [target]: stamp }
      return { v: 1, entries: next }
    })
    this.marks = result.ok ? next : { ...this.marks, ...next }
    for (const listener of this.listeners) listener()
  }

  private onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== PROFILE_RESTART_KEY) return
    this.marks = this.read()
    for (const listener of this.listeners) listener()
  }

  subscribe = (listener: () => void) => {
    if (!this.listeners.size && typeof window !== "undefined") {
      window.addEventListener("storage", this.onStorage)
      if (this.storage()) this.marks = this.read()
    }
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size && typeof window !== "undefined") window.removeEventListener("storage", this.onStorage)
    }
  }
}

export const profileRestarts = new ProfileRestarts(() => {
  try { return typeof window === "undefined" ? null : window.localStorage }
  catch { return null }
})
