import { t } from "../../i18n/index.ts"
import { sealCtText } from "../contentDecrypt.ts"
import { COPY, RelayError, errorCode } from "../devices.ts"
import {
  DATA_LIMITS, isUpdateFrame, type CatalogModel, type ModelChange, type ModelsData, type QueryMap,
} from "./contract.generated.ts"
import { randomBinding } from "./binding.ts"
import { resultUnknown } from "./mutationClient.ts"
import { invalidData, type QueryClient } from "./queryClient.ts"

export type ModelTarget = { owner: string; deviceId: string }
export type CatalogTarget = ModelTarget & { provider: string; ifRevision: string }
export type ModelFilter = Omit<QueryMap["models.list"]["params"], "deviceId">
type ProviderFilter = Omit<QueryMap["models.providers"]["params"], "deviceId">
type Save = Extract<ModelChange, { kind: "provider.save" }>
type ProviderEdit = {
  kind: "provider.save"
  patch: Save["patch"]
  credential: { action: "keep" } | { action: "clear" } | { action: "replace"; secret: string }
}
export type CatalogEdit = Exclude<ModelChange, Save> | ProviderEdit
type Page = ModelsData<"models.list" | "models.providers">
type DeviceCatalog = {
  keyed: boolean
  version: number
  revision?: string
  writing?: { remote?: string }
}
type Client = Pick<QueryClient, "query" | "mutate">
type PageRead = { signal?: AbortSignal; background?: boolean }

function offline() { return new RelayError("device_offline", COPY.deviceOffline) }
function stale() { return new RelayError("stale_cursor", t("The model catalog changed. Refresh before continuing.")) }
function locked() { return new RelayError("crypto_required", t("A matching content key is required to replace an API key.")) }

function assertUnique(rows: readonly string[]) {
  if (new Set(rows).size !== rows.length) throw invalidData()
}

function identifier(model: { provider: string; id: string }) {
  return JSON.stringify([model.provider, model.id])
}

function verifyEndpoint(endpoint: string) {
  let url: URL
  try { url = new URL(endpoint) } catch { throw invalidData() }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalidData()
}

function verifyPage(data: Page, deviceId: string, params: ModelFilter, modelKeys?: Set<string>) {
  const rows = "models" in data ? data.models : data.providers
  const offset = params.cursor ? Number(params.cursor.split(".")[1]) : 0
  const end = offset + rows.length
  if (data.deviceId !== deviceId || rows.length > (params.limit ?? DATA_LIMITS.modelPage) ||
      end > data.total || (end < data.total) !== !!data.nextCursor ||
      (data.nextCursor && (!rows.length || Number(data.nextCursor.split(".")[1]) !== end))) throw invalidData()
  if ("models" in data) {
    const seen = modelKeys ?? new Set<string>()
    for (const item of data.models) {
      if ((params.provider && item.provider !== params.provider) || (params.availableOnly && !item.available)) throw invalidData()
      const key = identifier(item)
      if (seen.has(key)) throw invalidData()
      seen.add(key)
    }
  } else {
    assertUnique(data.providers.map(row => row.id))
    if (data.providers.some(item => item.availableCount > item.modelCount)) throw invalidData()
  }
  for (const row of rows) {
    if (row.baseUrl && row.baseUrlHidden) throw invalidData()
    if (row.baseUrl) verifyEndpoint(row.baseUrl)
  }
}

/** A continuation must extend the same filtered snapshot. Never silently
 * splice results from an earlier login, another provider, or a rescan. */
function continuing(previous: Page, page: Page, loaded: number) {
  if (previous.revision !== page.revision || previous.deviceId !== page.deviceId ||
      previous.catalog !== page.catalog || previous.total !== page.total || !previous.nextCursor) throw stale()
  const count = "models" in page ? page.models.length : page.providers.length
  const end = loaded + count
  if (Number(previous.nextCursor.split(".")[1]) !== loaded || !count || end > page.total ||
      (end < page.total) !== !!page.nextCursor ||
      (page.nextCursor && Number(page.nextCursor.split(".")[1]) !== end)) throw invalidData()
}

export function extendCatalog<T extends Page>(previous: T, page: T): T {
  continuing(previous, page, "models" in previous ? previous.models.length : previous.providers.length)
  if ("providers" in previous && "providers" in page) {
    if (previous.availableCount !== page.availableCount) throw stale()
    const providers = [...previous.providers, ...page.providers]
    assertUnique(providers.map(row => row.id))
    return { ...page, providers }
  }
  if ("models" in previous && "models" in page) {
    const models = [...previous.models, ...page.models]
    assertUnique(models.map(identifier))
    return { ...page, models }
  }
  throw invalidData()
}

async function prepareChange(target: CatalogTarget, edit: CatalogEdit, contentKey: CryptoKey | null): Promise<ModelChange> {
  if (edit.kind !== "provider.save") return edit
  const { patch, credential } = edit
  if (credential.action === "keep") return { kind: edit.kind, patch, credential: { action: "keep" } }
  if (credential.action === "clear") return { kind: edit.kind, patch, credential: { action: "clear" } }
  if (!contentKey) throw locked()
  const { deviceId, provider, ifRevision } = target
  const binding = randomBinding()
  const key = credential.secret
  if (!key || key !== key.trim() || key.length > 2000 || /\p{Cc}/u.test(key) || key.trimStart().startsWith("!") || key.includes("$")) {
    throw new RelayError("bad_args", t("Enter a literal API key without environment variables or shell commands."))
  }
  // Include the exact endpoint patch in the encrypted envelope. A relay
  // cannot bind a replacement credential to a different provider URL.
  const body = { type: "models.credential", deviceId, provider, ifRevision, binding, patch, key }
  const ct = await sealCtText(contentKey, JSON.stringify(body))
  if (!ct) throw locked()
  return { kind: edit.kind, patch, credential: { action: "replace", binding, key: { enc: 1, ct } } }
}

/** Per-login catalog versions. Page ownership stays with the open view.
 * The transport shares concurrent reads, never stores credential input,
 * and does not use an active room as a substitute for a computer. */
export class ComputerModels {
  private readonly client: Client
  private owner = ""
  private key: () => CryptoKey | null = () => null
  private readonly devices = new Map<string, DeviceCatalog>()
  private readonly listeners = new Set<(id: string) => void>()
  private revision = 0

  constructor(client: Client) { this.client = client }

  connect(owner: string, key: () => CryptoKey | null) {
    this.disconnect()
    this.owner = owner
    this.key = key
  }
  disconnect() {
    this.owner = ""
    this.key = () => null
    const removed = [...this.devices.keys()]
    this.devices.clear()
    for (const id of removed) this.notify(id)
  }
  roster(rows: readonly { id: string; online?: boolean; auth?: string | null; roomOnly?: boolean }[]) {
    const active = new Map(rows.filter(d => d.online && !d.roomOnly).map(d => [d.id, d.auth === "key"]))
    for (const id of this.devices.keys()) {
      if (!active.has(id)) {
        this.devices.delete(id)
        this.notify(id)
      }
    }
    for (const [id, keyed] of active) {
      if (this.devices.get(id)?.keyed !== keyed) {
        this.devices.set(id, { keyed, version: ++this.revision })
        this.notify(id)
      }
    }
  }
  private notify(id: string) { for (const listener of this.listeners) listener(id) }
  observe(listener: (id: string) => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  version(id: string) { return this.devices.get(id)?.version ?? 0 }

  receive(frame: Record<string, unknown>) {
    if (frame.type !== "update" || frame.op !== "models") return false
    if (isUpdateFrame(frame) && frame.op === "models") {
      const { deviceId, revision } = frame.data
      const slot = this.devices.get(deviceId)
      if (slot?.writing) slot.writing.remote = revision
      else this.invalidate(deviceId, revision)
    }
    return true
  }

  private invalidate(deviceId: string, revision?: string) {
    const slot = this.devices.get(deviceId)
    if (!slot || (revision && slot.revision === revision)) return
    slot.version = ++this.revision
    slot.revision = revision
    this.notify(deviceId)
  }

  private address({ deviceId, owner }: ModelTarget) {
    const slot = this.devices.get(deviceId)
    if (!this.owner || this.owner !== owner || !slot) throw offline()
    const version = slot.version
    const current = () => this.owner === owner && this.devices.get(deviceId) === slot && slot.version === version
    return { current, slot }
  }

  async providers(target: ModelTarget, params: ProviderFilter, options: PageRead = {}) {
    const { current } = this.address(target)
    const { deviceId } = target
    const data = await this.client.query("models.providers", { ...params, deviceId }, options)
    if (!current()) throw stale()
    verifyPage(data, deviceId, params)
    return data
  }

  async list(target: ModelTarget, params: ModelFilter, options: PageRead = {}) {
    const { current } = this.address(target)
    const { deviceId } = target
    const data = await this.client.query("models.list", { ...params, deviceId }, options)
    if (!current()) throw stale()
    verifyPage(data, deviceId, params)
    return data
  }

  /** Read configured choices only. A background label lookup needs at
   * most one page and may not treat missing items as unavailable. */
  async available(deviceId: string, { maxChoices, ...options }: PageRead & { maxChoices?: number } = {}) {
    const target = { owner: this.owner, deviceId }
    const { current } = this.address(target)
    // Keep a private accumulator. A query result may be shared with the
    // settings view and must remain a single page. Validate each identity
    // once, including duplicates spanning non-adjacent pages.
    const seen = new Set<string>()
    const available: CatalogModel[] = []
    let previous: ModelsData<"models.list"> | undefined
    for (;;) {
      const params: QueryMap["models.list"]["params"] = {
        deviceId, availableOnly: true, limit: DATA_LIMITS.modelPage,
        ...(previous?.nextCursor && { cursor: previous.nextCursor }),
      }
      const page = await this.client.query("models.list", params, options)
      if (options.signal?.aborted) throw new DOMException("Aborted", "AbortError")
      if (!current()) throw stale()
      if (previous) continuing(previous, page, available.length)
      verifyPage(page, deviceId, params, seen)
      if (maxChoices !== undefined && page.total > maxChoices) {
        throw new RelayError("payload_too_large", t("This change is too large."))
      }
      const done = !page.nextCursor || options.background
      if (!previous && done) return { revision: page.revision, available: page.models, partial: !!page.nextCursor }
      available.push(...page.models)
      if (done) return { revision: page.revision, available, partial: false }
      previous = page
    }
  }

  async discover(target: CatalogTarget, signal: AbortSignal) {
    const { current } = this.address(target)
    const { deviceId, provider, ifRevision } = target
    const data = await this.client.query("models.discover", { deviceId, provider, ifRevision }, { signal })
    if (!current() || data.revision !== ifRevision) throw stale()
    if (data.deviceId !== deviceId || data.provider !== provider || data.models.length > data.totalFound ||
        data.truncated !== (data.totalFound > data.models.length)) throw invalidData()
    verifyEndpoint(data.endpoint)
    const ids = data.models.map(model => model.id)
    assertUnique(ids)
    assertUnique(data.existingIds)
    if (data.existingIds.some(id => !ids.includes(id))) throw invalidData()
    return data
  }

  async update(target: CatalogTarget, edit: CatalogEdit, visible: () => boolean) {
    const { current, slot } = this.address(target)
    if (slot.writing) throw new RelayError("busy", t("Request in progress"))
    const { provider, deviceId, ifRevision } = target
    const writing: { remote?: string } = {}
    slot.writing = writing
    const key = slot.keyed ? this.key() : null
    const secret = edit.kind === "provider.save" && edit.credential.action === "replace"
    const active = () => visible() && current() && !writing.remote && (!secret || this.key() === key)
    let refresh = false
    let saved: string | undefined
    try {
      if (secret && !key) throw locked()
      if (!active()) throw stale()
      const change = await prepareChange(target, structuredClone(edit), key)
      if (!active()) throw stale()
      const data = await this.client.mutate("models.update", { deviceId, provider, ifRevision, change }, active)
      if (data.deviceId !== deviceId || data.provider !== provider ||
          (change.kind === "models.import" ? (!("added" in data) || data.added + data.existing !== change.models.length) : "added" in data)) {
        throw resultUnknown()
      }
      if (data.changed || data.revision !== ifRevision) saved = data.revision
      return data
    } catch (error) {
      const code = errorCode(error)
      refresh = code === "revision_conflict" || code === "result_unknown" || code === "already_applied"
      throw error
    } finally {
      slot.writing = undefined
      if (current() && (refresh || saved || writing.remote)) this.invalidate(deviceId, writing.remote ?? saved)
    }
  }
}

export type AvailableChoices = { available: CatalogModel[]; partial: boolean }
