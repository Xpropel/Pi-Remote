let cidSeq = 0

/** Message correlation id: timestamp + per-page counter + random suffix (unique per page, negligible cross-device collision). */
export function newCid(now = Date.now()): string {
  cidSeq = (cidSeq + 1) % 1_000_000
  const random = Math.random().toString(36).slice(2, 10).padEnd(8, "0")
  return `w${now.toString(36)}-${cidSeq.toString(36)}-${random}`
}
