/** Synchronous, read-before-write access shared by the two browser preference
 * records. A failed read must never become permission to install defaults. */
type Store = Pick<Storage, "getItem" | "setItem">
type RecordValue = Record<string, unknown>
export type PreferenceFailure = "unavailable" | "version" | "recovery" | "busy"
type Result = { ok: true } | { ok: false; reason: PreferenceFailure }

export function preferenceObject(value: unknown): value is RecordValue {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/**
 * Retry if a neighboring tab replaced the record while building the patch.
 * localStorage has no transactional compare-and-swap across processes.
 * Keep a single, non-overwriting recovery copy of malformed bytes only on
 * an actual edit. Normal reads and startup never repair a damaged record.
 */
export function writePreferenceRecord(
  storage: Store | null | undefined,
  key: string,
  version: number,
  update: (latest: RecordValue | null) => object | null,
  options: { initialize?: boolean; unversioned?: boolean; envelope?: boolean } = {},
): Result {
  if (!storage) return { ok: false, reason: "unavailable" }
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw = storage.getItem(key)
      if (options.initialize && raw !== null) return { ok: true }
      let current: RecordValue | null = null
      if (raw !== null) {
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { /* preserve original bytes before editing */ }
        if (preferenceObject(parsed)) {
          if (parsed.v !== undefined && parsed.v !== version) return { ok: false, reason: "version" }
          if ((options.unversioned || parsed.v === version) && (!options.envelope || preferenceObject(parsed.prefs))) current = parsed
        }
      }
      const next = update(current)
      if (!next) return { ok: true }
      const body = JSON.stringify(next)
      if (raw !== null && !current) {
        const backup = key + "_recovery"
        const previous = storage.getItem(backup)
        if (previous !== null && previous !== raw) return { ok: false, reason: "recovery" }
        if (previous === null) storage.setItem(backup, raw)
        if (storage.getItem(backup) !== raw) return { ok: false, reason: "recovery" }
      }
      if (storage.getItem(key) !== raw) continue
      if (body !== raw) storage.setItem(key, body)
      return { ok: true }
    }
    return { ok: false, reason: "busy" }
  } catch { return { ok: false, reason: "unavailable" } }
}
