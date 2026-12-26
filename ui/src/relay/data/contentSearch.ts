import { t } from "../../i18n/index.ts"
import { decryptCtText, sealCtText } from "../contentDecrypt.ts"
import { RelayError } from "../devices.ts"
import { isContentHits, type ContentHit, type ContentQuery, type ContentResult } from "./contract.generated.ts"
import { randomBinding } from "./mutationClient.ts"
import { invalidData, type Query } from "./queryClient.ts"

export type ContentRequest = { deviceId: string; accessRevision: string; query: string; cursor?: string; signal: AbortSignal }
export type ContentMatches = Omit<ContentResult, "results"> & { results: ContentHit[]; filtered?: boolean }
export type SearchAccess = {
  keyAuth: boolean
  requiresSealedContent?: boolean
  key: CryptoKey | null
  current: () => boolean
}
export const CONTENT_QUERY_MIN = 2
export const CONTENT_QUERY_MAX = 100
const MAX_FILES = 200
const MAX_RESULTS = 20

function keyError(code: "key_mismatch" | "crypto_required") {
  return new RelayError(code, t("A matching content key is required to search messages."))
}
function ensureCurrent(request: ContentRequest, access: SearchAccess) {
  request.signal.throwIfAborted()
  if (!access.current()) throw new DOMException("Aborted", "AbortError")
}
function consumed(page: ContentResult) {
  return page.scannedFiles + page.partialFiles + page.skippedFiles
}

/** Cursor offsets are counts of candidate rows consumed, including files
 * the computer could only partially read and files it skipped entirely. */
function consistentPage(request: ContentRequest, page: ContentMatches) {
  const offset = request.cursor ? Number(request.cursor.split(".")[1]) : 0
  const count = consumed(page)
  const end = offset + count
  return page.deviceId === request.deviceId && (!request.cursor || request.cursor === page.revision + "." + offset) &&
    count <= MAX_FILES && (count > 0 || page.totalFiles === 0) && end <= page.totalFiles &&
    page.nextCursor === (end < page.totalFiles ? page.revision + "." + end : null) &&
    (page.truncated || !(page.nextCursor || page.partialFiles || page.skippedFiles)) &&
    page.results.length <= Math.min(MAX_RESULTS, page.scannedFiles + page.partialFiles) &&
    new Set(page.results.map(hit => hit.id)).size === page.results.length
}

async function sealedResults(
  key: CryptoKey, sealed: Exclude<ContentResult["results"], ContentHit[]>, deviceId: string, binding: string,
) {
  const text = await decryptCtText(key, sealed.ct)
  if (!text) throw keyError("key_mismatch")
  let body: unknown
  try { body = JSON.parse(text) }
  catch { throw invalidData() }
  if (!body || typeof body !== "object" || Object.keys(body).length !== 4 ||
      !("type" in body) || body.type !== "search.results" ||
      !("deviceId" in body) || body.deviceId !== deviceId ||
      !("binding" in body) || body.binding !== binding ||
      !("results" in body) || !isContentHits(body.results)) throw invalidData()
  return body.results
}

/** A click searches one page on one registered computer. Only an explicit
 * plaintext policy on a token connection permits an unsealed query. Never
 * retry an encrypted request as plaintext, even if a key is unavailable. */
export async function readContentPage(query: Query, request: ContentRequest, access: SearchAccess): Promise<ContentMatches> {
  ensureCurrent(request, access)
  const { deviceId, cursor, signal } = request
  const text = request.query.trim()
  if (text.length < CONTENT_QUERY_MIN || text.length > CONTENT_QUERY_MAX || text.includes("\0")) {
    throw new RelayError("bad_args", t("Use 2 to 100 characters to search messages."))
  }
  const sealed = access.keyAuth || access.requiresSealedContent !== false
  const params: ContentQuery = { deviceId, accessRevision: request.accessRevision, query: text, limit: MAX_RESULTS, ...(cursor !== undefined && { cursor }) }
  const binding = sealed ? randomBinding() : ""
  if (sealed) {
    if (!access.key) throw keyError("crypto_required")
    const ct = await sealCtText(access.key, JSON.stringify({ type: "search.query", deviceId, binding, text }))
    if (!ct) throw keyError("crypto_required")
    params.query = { enc: 1, ct }
  }
  ensureCurrent(request, access)
  const response = await query("sessions.searchContent", params, { signal })
  ensureCurrent(request, access)
  let results: ContentHit[]
  if (Array.isArray(response.results)) {
    if (sealed) throw keyError("crypto_required")
    results = response.results
  } else {
    if (!sealed || !access.key) throw keyError("crypto_required")
    results = await sealedResults(access.key, response.results, deviceId, binding)
    ensureCurrent(request, access)
  }
  const page = { ...response, results }
  if (!consistentPage(request, page)) throw invalidData()
  return page
}

/** Preserve prior pages atomically. Even a zero-hit page contributes its
 * coverage and cursor. A cursor failure requires another explicit click. */
export function appendContentPage(previous: ContentMatches | undefined, page: ContentMatches): ContentMatches {
  if (!previous) return page
  const seen = new Set(previous.results.map(hit => hit.id))
  if (!previous.nextCursor || previous.deviceId !== page.deviceId || previous.revision !== page.revision ||
      previous.totalFiles !== page.totalFiles || page.results.some(hit => seen.has(hit.id))) throw invalidData()
  const partialFiles = previous.partialFiles + page.partialFiles
  const skippedFiles = previous.skippedFiles + page.skippedFiles
  return {
    ...page, results: [...previous.results, ...page.results],
    scannedFiles: previous.scannedFiles + page.scannedFiles, partialFiles, skippedFiles,
    truncated: page.truncated || !!partialFiles || !!skippedFiles,
    filtered: previous.filtered || page.filtered,
  }
}
