import { t } from "../../i18n/index.ts"
import { sealCtText } from "../contentDecrypt.ts"
import { COPY, errorCode, RelayError, type Device } from "../devices.ts"
import {
  DATA_LIMITS, isMcpEnvelope, isUpdateFrame, type McpChange, type McpData, type McpEdit, type McpEnvelope,
  type McpRow, type McpChanged, type QueryMap,
} from "./contract.generated.ts"
import { randomBinding } from "./binding.ts"
import { resultUnknown } from "./mutationClient.ts"
import { invalidData, type QueryClient } from "./queryClient.ts"
import { historyRevision } from "./sessionAccess.ts"

export type McpTarget = Readonly<{ owner: string; deviceId: string; accessRevision: string; workspace?: string }>
export type McpSubject = McpTarget & Readonly<{ name: string; ifRevision: string }>
export type McpEditIntent = Exclude<McpChange, { kind: "sealed" }> | McpEdit
export type McpPage = McpData<"mcp.servers">
export type McpReceipt = McpData<"mcp.update">
export type McpCommit = { from: string; receipt: McpReceipt }
type Filter = Pick<QueryMap["mcp.servers"]["params"], "cursor" | "query" | "limit">
type Listener = (commit?: McpCommit) => void
type Scope = { version: number; revision?: string; listeners: Set<Listener> }
type Pending = { workspace: string | null; remote?: string }
type Computer = {
  grant: string
  keyed: boolean
  projects: readonly string[]
  scopes: Map<string | null, Scope>
  pending?: Pending
}

function offline() { return new RelayError("device_offline", COPY.deviceOffline) }
function stale() { return new RelayError("revision_conflict", t("The saved MCP servers changed. Review the latest list.")) }
function locked() { return new RelayError("crypto_required", t("Private settings require a matching content key on both devices.")) }
function addressOf(target: McpTarget) {
  const { deviceId, workspace, accessRevision } = target
  return { deviceId, accessRevision, ...(workspace !== undefined && { workspace }) }
}
function belongs(target: McpTarget, data: McpPage | McpReceipt) {
  return data.deviceId === target.deviceId && data.workspace === (target.workspace ?? null)
}
function consistent(row: McpRow, project: boolean) {
  return (project ? row.source !== "global" : row.source === "global") && (row.transport !== "unknown" || !row.editable) &&
    (!row.shadowsGlobal || row.source === "project" || row.source === "override")
}
function checkPage(target: McpTarget, filter: Filter, data: McpPage) {
  const start = filter.cursor ? Number(filter.cursor.split(".")[1]) : 0
  const end = start + data.servers.length
  if (!belongs(target, data) || data.servers.length > (filter.limit ?? DATA_LIMITS.mcpPage) || end > data.total ||
      (!!data.nextCursor !== (end < data.total)) || (data.nextCursor && (!data.servers.length ||
        Number(data.nextCursor.split(".")[1]) !== end))) throw invalidData()
  const names = new Set<string>()
  for (const row of data.servers) {
    if (!consistent(row, !!target.workspace) || names.has(row.name) ||
        (filter.query && !row.name.toLowerCase().includes(filter.query.toLowerCase()))) throw invalidData()
    names.add(row.name)
  }
}

async function seal(target: McpSubject, edit: McpEdit, key: CryptoKey | null): Promise<McpChange> {
  if (!key) throw locked()
  const binding = randomBinding()
  const envelope: McpEnvelope = {
    type: "mcp.edit", deviceId: target.deviceId, workspace: target.workspace ?? null,
    name: target.name, ifRevision: target.ifRevision, binding, edit,
  }
  if (!isMcpEnvelope(envelope)) throw new RelayError("bad_args", t("Check the MCP server settings."))
  const input = JSON.stringify(envelope)
  if (new TextEncoder().encode(input).length > DATA_LIMITS.mcpEditBytes) throw new RelayError("payload_too_large", t("This change is too large."))
  const ct = await sealCtText(key, input)
  if (!ct) throw locked()
  return { kind: "sealed", binding, body: { enc: 1, ct } }
}

function confirms(subject: McpSubject, edit: McpEditIntent, receipt: McpReceipt) {
  if (!belongs(subject, receipt) || receipt.changed !== (receipt.revision !== subject.ifRevision)) return false
  if ("removed" in receipt) return receipt.changed && receipt.removed === subject.name &&
    (edit.kind === "remove" || (!!subject.workspace && edit.kind === "settings" && Object.values(edit.patch).every(value => value === null)))
  if (edit.kind === "remove") return false
  const expected = edit.kind === "edit" && edit.newName ? edit.newName : subject.name
  if (receipt.server.name !== expected || !consistent(receipt.server, !!subject.workspace)) return false
  const change = edit.kind === "settings" ? edit.patch : edit
  return (change.enabled == null || receipt.server.enabled === change.enabled) &&
    (change.exposure == null || receipt.server.exposure === change.exposure) &&
    (change.timeout == null || receipt.server.timeout === change.timeout)
}

/** A device and each registered project have separate configuration
 * revisions. Pages and private input live only in their mounted editors.
 * Global changes also affect every project inheriting those settings. */
export class ComputerMcp {
  private readonly client: Pick<QueryClient, "query" | "mutate">
  private readonly computers = new Map<string, Computer>()
  private owner = ""
  private key: () => CryptoKey | null = () => null

  constructor(client: Pick<QueryClient, "query" | "mutate">) { this.client = client }

  connect(owner: string, key: () => CryptoKey | null) {
    this.disconnect()
    this.owner = owner
    this.key = key
  }

  disconnect() {
    this.owner = ""
    this.key = () => null
    this.computers.clear()
  }

  roster(devices: readonly Device[]) {
    const active = new Set<string>()
    for (const device of devices) {
      const grant = historyRevision(device)
      if (!grant || !device.online) continue
      active.add(device.id)
      const keyed = device.auth === "key"
      const current = this.computers.get(device.id)
      if (!current || current.grant !== grant || current.keyed !== keyed) {
        this.computers.set(device.id, { grant, keyed, projects: device.projects, scopes: new Map() })
      } else {
        for (const key of current.scopes.keys()) if (key && !device.projects.includes(key)) current.scopes.delete(key)
        current.projects = device.projects
      }
    }
    for (const id of this.computers.keys()) if (!active.has(id)) this.computers.delete(id)
  }

  private address(target: McpTarget) {
    const { deviceId, owner, accessRevision, workspace } = target
    const pc = this.computers.get(deviceId)
    if (!pc || !this.owner || this.owner !== owner || pc.grant !== accessRevision ||
        (workspace !== undefined && (!workspace || !pc.projects.includes(workspace)))) throw offline()
    const key = workspace ?? null
    const scope = pc.scopes.get(key) ?? { version: 0, listeners: new Set<Listener>() }
    pc.scopes.set(key, scope)
    const version = scope.version
    const current = () => this.computers.get(deviceId) === pc && pc.scopes.get(key) === scope && version === scope.version
    return { current, scope, pc }
  }

  observe(target: McpTarget, listener: Listener) {
    const { scope } = this.address(target)
    scope.listeners.add(listener)
    return () => { scope.listeners.delete(listener) }
  }

  async read(target: McpTarget, filter: Filter, signal: AbortSignal) {
    const { current, scope } = this.address(target)
    const params = { ...filter, ...addressOf(target) }
    const page = await this.client.query("mcp.servers", params, { signal })
    signal.throwIfAborted()
    if (!current()) throw stale()
    checkPage(target, params, page)
    if (filter.cursor && scope.revision !== page.revision) throw stale()
    scope.revision = page.revision
    return page
  }

  receive(frame: Record<string, unknown>) {
    if (frame.type !== "update" || frame.op !== "mcp") return false
    if (isUpdateFrame(frame) && frame.op === "mcp") {
      const { deviceId, workspace, revision } = frame.data
      const pc = this.computers.get(deviceId)
      if (pc?.pending?.workspace === workspace) pc.pending.remote = revision
      else if (pc) this.invalidate(pc, workspace, revision)
    }
    return true
  }

  private invalidate(pc: Computer, workspace: McpChanged["workspace"], revision?: string, commit?: McpCommit) {
    if (revision && pc.scopes.get(workspace)?.revision === revision) return
    for (const [key, scope] of pc.scopes) {
      if (workspace !== null && key !== workspace) continue
      scope.version++
      scope.revision = workspace === key ? revision : undefined
      for (const notify of scope.listeners) notify(workspace === key ? commit : undefined)
    }
  }

  async update(subject: McpSubject, input: McpEditIntent, visible: () => boolean) {
    const { current, pc, scope } = this.address(subject)
    if (pc.pending) throw new RelayError("busy", t("Request in progress"))
    const { name, ifRevision } = subject
    if (scope.revision !== ifRevision) throw stale()
    const workspace = subject.workspace ?? null
    const edit = structuredClone(input)
    const privateEdit = edit.kind === "create" || edit.kind === "edit"
    const key = privateEdit && pc.keyed ? this.key() : null
    if (privateEdit && !key) throw locked()
    const pending: Pending = { workspace }
    pc.pending = pending
    const active = () => visible() && current() && !pending.remote && scope.revision === ifRevision &&
      (!privateEdit || this.key() === key)
    let commit: McpCommit | undefined
    let refresh = false
    try {
      if (!active()) throw stale()
      const change = edit.kind === "settings" || edit.kind === "remove" ? edit : await seal(subject, edit, key)
      if (!active()) throw stale()
      const receipt = await this.client.mutate("mcp.update", { ...addressOf(subject), name, ifRevision, change }, active)
      if (!confirms(subject, edit, receipt)) throw resultUnknown()
      if (receipt.changed) commit = { from: ifRevision, receipt }
      return receipt
    } catch (error) {
      refresh = ["revision_conflict", "result_unknown", "already_applied", "name_conflict"].includes(errorCode(error))
      throw error
    } finally {
      pc.pending = undefined
      if (current()) {
        const revision = pending.remote ?? commit?.receipt.revision
        if (revision || refresh) this.invalidate(pc, workspace, revision, revision === commit?.receipt.revision ? commit : undefined)
      }
    }
  }
}
