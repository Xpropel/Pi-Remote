import { t } from "../../i18n/index.ts"
import { validateUsageSnapshot } from "../../pi/usage/validate.ts"
import { RelayError } from "../devices.ts"
import type { QueryMap, UsageData, UsageSnapshot } from "./contract.generated.ts"

export type FetchUsage = (params: QueryMap["usage.get"]["params"], options: { signal?: AbortSignal }) => Promise<UsageData>
export type UsageReport = Exclude<UsageData, { unchanged: true }>
export type UsageOptions = { accessRevision: string; force?: boolean; signal?: AbortSignal }
type Complete = Extract<UsageReport, { available: true }>
type Slot = { deviceId: string; accessRevision: string; issued: number; settled: number; saved?: Complete }

// The wire object is immutable. Reuse its calendar check and normalized
// day array when a revalidation changes only the freshness metadata.
const checked = new WeakMap<UsageSnapshot, ReturnType<typeof validateUsageSnapshot>>()
export function checkedUsage(snapshot: UsageSnapshot) {
  const known = checked.get(snapshot)
  if (known) return known
  const result = validateUsageSnapshot(snapshot)
  if (result.ok) checked.set(snapshot, result)
  return result
}

function invalid() {
  return new RelayError("invalid_response", t("Incomplete server response. Please try again."))
}

/** One in-memory report per authenticated query client. A view may paint
 * the last report immediately, but still rechecks the grant on every open.
 * No snapshot or conditional identifier is ever written to browser storage. */
export class ComputerUsage {
  private readonly fetch: FetchUsage
  private slot?: Slot

  constructor(fetch: FetchUsage) {
    this.fetch = fetch
  }

  clear(deviceId?: string): void {
    if (deviceId === undefined || this.slot?.deviceId === deviceId) this.slot = undefined
  }

  peek(deviceId: string, accessRevision: string): Complete | undefined {
    const slot = this.slot
    return slot?.deviceId === deviceId && slot.accessRevision === accessRevision ? slot.saved : undefined
  }

  async read(deviceId: string, { accessRevision, force, signal }: UsageOptions): Promise<UsageReport> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    if (this.slot?.deviceId !== deviceId || this.slot.accessRevision !== accessRevision) {
      this.slot = { deviceId, accessRevision, issued: 0, settled: 0 }
    }
    const slot = this.slot
    const serial = ++slot.issued
    const ifSnapshotId = force ? undefined : slot.saved?.snapshotId
    const request = async (condition?: string): Promise<UsageData> => {
      const data = await this.fetch({
        deviceId, accessRevision, ...(force && { force: true }), ...(condition && { ifSnapshotId: condition }),
      }, { signal })
      if (signal?.aborted || this.slot !== slot) throw new DOMException("Aborted", "AbortError")
      if (data.deviceId !== deviceId || ("snapshot" in data && data.snapshot.deviceId !== deviceId)) throw invalid()
      return data
    }

    let data = await request(ifSnapshotId)
    if ("unchanged" in data) {
      if (!ifSnapshotId || data.snapshotId !== ifSnapshotId) throw invalid()
      const known = slot.saved
      if (known?.snapshotId === ifSnapshotId) {
        const { deviceId, snapshotId, receivedAt, stale } = data
        data = { deviceId, snapshotId, receivedAt, stale, available: true, snapshot: known.snapshot }
      } else {
        // A competing refresh may have evicted the matching body. Never
        // combine its replacement with a response for the earlier ID.
        data = await request()
        if ("unchanged" in data) throw invalid()
      }
    }
    if (serial >= slot.settled) {
      slot.settled = serial
      if (data.available) {
        if (checkedUsage(data.snapshot).ok) slot.saved = data
      } else if (data.reason === "no_data" || data.reason === "unsupported") slot.saved = undefined
    }
    return data
  }
}
