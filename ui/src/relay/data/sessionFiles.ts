import { t } from "../../i18n/index.ts"
import { decryptCtText } from "../contentDecrypt.ts"
import { RelayError, errorCode, type ListedSession } from "../devices.ts"
import { toEntry } from "../sessionPages.ts"
import type { MutationMap, QueryMap, SessionFileTarget } from "./contract.generated.ts"
import { randomBinding } from "./binding.ts"
import { resultUnknown } from "./mutationClient.ts"
import { invalidData, type QueryClient } from "./queryClient.ts"

type Owner = { relayId: string; accountId: string; loginId: string; accessRevision?: string }
type Selection = Pick<ListedSession, "id" | "clearedAt" | "fileRevision" | "enc"> & { deviceId: string }

/** No path, title or room routing hint is accepted by the operation API.
 * owner and sealed are viewer-side checks; only the target tuple goes out. */
export type SessionReference = Readonly<Owner & Omit<SessionFileTarget, "fileRevision" | "accessRevision"> & {
  sealed: boolean
  fileRevision: string | null
}>
export type ExportFormat = "text" | "jsonl"
export type ForkPoint = { entryId: string; position?: "at" | "before" }
export type FileAccess = {
  current: () => boolean
  key: CryptoKey | null
  sealed: boolean
  trash: boolean
}
type Client = Pick<QueryClient, "query" | "mutate">
type Edit = "sessions.rename" | "sessions.fork" | "sessions.delete"

export function fileReference(owner: Owner, row: Selection): SessionReference {
  return Object.freeze({
    accessRevision: owner.accessRevision, relayId: owner.relayId, accountId: owner.accountId, loginId: owner.loginId,
    deviceId: row.deviceId, sessionId: row.id, clearedAt: row.clearedAt ?? 0,
    fileRevision: row.fileRevision ?? null, sealed: row.enc === true,
  })
}

export function changedFile() {
  return new RelayError("revision_conflict", t("The session changed. Review the latest version before continuing."))
}
function syncNeeded() {
  return new RelayError("sync_required", t("Wait for the computer to sync this session, then check again."))
}
function wireTarget(ref: SessionReference): SessionFileTarget {
  const { deviceId, sessionId, clearedAt, fileRevision, accessRevision } = ref
  if (!accessRevision || !fileRevision) throw syncNeeded()
  return { deviceId, sessionId, clearedAt, fileRevision, accessRevision }
}
function checkRead(access: FileAccess, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!access.current()) throw new DOMException("Aborted", "AbortError")
}
function cryptoRequired() {
  return new RelayError("crypto_required", t("A matching content key is required to export this session."))
}

async function exportText(
  data: QueryMap["sessions.export"]["data"], access: FileAccess, binding?: string,
): Promise<string> {
  if (typeof data.text === "string") {
    if (binding) throw cryptoRequired()
    return data.text
  }
  if (!binding || !access.key) throw cryptoRequired()
  const plain = await decryptCtText(access.key, data.text.ct)
  if (plain === null) throw cryptoRequired()
  let payload: unknown
  try { payload = JSON.parse(plain) }
  catch { throw invalidData() }
  if (!payload || typeof payload !== "object" || Object.keys(payload).length !== 7 ||
      !("type" in payload) || payload.type !== "session.export" ||
      !("deviceId" in payload) || payload.deviceId !== data.deviceId ||
      !("sessionId" in payload) || payload.sessionId !== data.sessionId ||
      !("fileRevision" in payload) || payload.fileRevision !== data.fileRevision ||
      !("format" in payload) || payload.format !== data.format ||
      !("binding" in payload) || payload.binding !== binding ||
      !("text" in payload) || typeof payload.text !== "string") throw invalidData()
  return payload.text
}

/** One in-flight write per file. The caller may leave a page after a
 * commit; closing that page cannot revoke an already dispatched operation.
 * A failed receipt never causes a second write. */
export class SessionFiles {
  private readonly client: Client
  private readonly access: (ref: SessionReference) => FileAccess
  private readonly refresh: (deviceId: string) => void
  private readonly editing = new Set<string>()

  constructor(client: Client, access: (ref: SessionReference) => FileAccess, refresh: (deviceId: string) => void) {
    this.client = client
    this.access = access
    this.refresh = refresh
  }

  readonly lookup = async (ref: SessionReference, signal: AbortSignal) => {
    const access = this.access(ref)
    checkRead(access, signal)
    const { deviceId, sessionId, accessRevision } = ref
    if (!accessRevision) throw syncNeeded()
    const data = await this.client.query("sessions.get", { deviceId, sessionId, accessRevision }, { signal })
    checkRead(access, signal)
    if (data.deviceId !== deviceId || data.session.id !== sessionId) throw invalidData()
    if ((data.session.clearedAt || 0) !== ref.clearedAt) {
      throw new RelayError("replaced", t("This session was replaced. Open it again to see the latest copy."))
    }
    if (!data.session.fileRevision) throw syncNeeded()
    return toEntry(data.session)
  }

  readonly export = async (ref: SessionReference, format: ExportFormat, signal: AbortSignal) => {
    const access = this.access(ref)
    checkRead(access, signal)
    const target = wireTarget(ref)
    const sealed = ref.sealed || access.sealed
    if (sealed && !access.key) throw cryptoRequired()
    const binding = sealed ? randomBinding() : undefined
    const data = await this.client.query("sessions.export", { ...target, format, ...(binding && { binding }) }, { signal })
    checkRead(access, signal)
    if (data.deviceId !== ref.deviceId || data.sessionId !== ref.sessionId ||
        data.fileRevision !== ref.fileRevision || data.format !== format) throw invalidData()
    const text = await exportText(data, access, binding)
    checkRead(access, signal)
    if (text.length !== data.chars || new TextEncoder().encode(text).length !== data.bytes) throw invalidData()
    return { text, chars: data.chars, bytes: data.bytes }
  }

  readonly rename = (ref: SessionReference, name: string) =>
    this.edit(ref, "sessions.rename", target => ({ ...target, name: name.trim() }))

  readonly fork = (ref: SessionReference, point?: ForkPoint) =>
    this.edit(ref, "sessions.fork", target => ({ ...target, ...(point && { entryId: point.entryId, ...(point.position && { position: point.position }) }) }))

  readonly delete = (ref: SessionReference, requireTrash: boolean) =>
    this.edit(ref, "sessions.delete", target => ({ ...target, requireTrash }))

  private async edit<O extends Edit>(
    ref: SessionReference, op: O, prepare: (target: SessionFileTarget) => MutationMap[O]["params"],
  ): Promise<MutationMap[O]["data"]> {
    const access = this.access(ref)
    const params = prepare(wireTarget(ref))
    if (!access.current()) throw changedFile()
    if ("requireTrash" in params && params.requireTrash !== access.trash) {
      throw new RelayError("trash_unavailable", t("The session or deletion options changed. Reopen this dialog to review them."))
    }
    const key = JSON.stringify([ref.loginId, ref.deviceId, ref.sessionId])
    if (this.editing.has(key)) throw new RelayError("busy", t("Request in progress"))
    this.editing.add(key)
    try {
      const data = await this.client.mutate(op, params, access.current)
      if (data.deviceId !== ref.deviceId || data.sessionId !== ref.sessionId ||
          (op === "sessions.rename" ? data.fileRevision === ref.fileRevision : data.fileRevision !== ref.fileRevision) ||
          ("name" in params && (!("name" in data) || data.name !== params.name)) ||
          ("session" in data && (data.session.id === ref.sessionId || !data.session.parentSession ||
            data.session.path === data.session.parentSession)) ||
          ("requireTrash" in params && params.requireTrash && (!("method" in data) || data.method !== "trash"))) throw resultUnknown()
      return data
    } catch (error) {
      if (access.current() && ["revision_conflict", "result_unknown", "already_applied", "cleanup_pending"].includes(errorCode(error))) {
        this.refresh(ref.deviceId)
      }
      throw error
    } finally {
      this.editing.delete(key)
    }
  }
}
