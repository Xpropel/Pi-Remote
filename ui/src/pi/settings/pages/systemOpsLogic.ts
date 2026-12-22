/**
 * Settings > Devices > System operations -- pure view logic (no React / no DOM,
 * loaded directly by node --test).
 *
 * Contract: SYSOPS-CONTRACT.md. The device side (attach) executes the four
 * mutating commands (update_pi / harness_restart / restart_host /
 * update_components) fire-and-track; this module only shapes what the pages
 * render: the version block from get_host_diag, the availability of each
 * operation row, the confirm-dialog copy, and the running / failed / result
 * presentation of the attach-held operationStatus.
 *
 * Data discipline: copy states only facts the replies carry. A field the
 * device did not send stays unknown (null) and is rendered as "not provided"
 * or as the stated reason an operation is unavailable -- never guessed.
 */
import { localizeServerMessage } from "../../../i18n/serverMessages.ts"
import { deviceErrorText, errorCode } from "../../../relay/devices.ts"
import { lastOnlineTextOf, platformLabelOf, type DeviceLike } from "./devicesLogic.ts"
import { elapsedText } from "../../../i18n/relative.ts"
import { t, tpl } from "../../../i18n/index.ts"

/* ------------------------------ contract types ------------------------------ */

export type OperationKind = "update_pi" | "harness_restart" | "restart_host" | "update_components"

export const OPERATION_KINDS: readonly OperationKind[] = ["update_pi", "harness_restart", "restart_host", "update_components"]

export type OperationState = "idle" | "running" | "succeeded" | "failed"

export interface OperationStatus {
  restart?: { restarted: number; failed: number; reason: string }
  installedVersion?: string
  operationId?: string
  state: OperationState
  kind: OperationKind | null
  phase: string | null
  startedAt: number | null
  finishedAt: number | null
  detail: string | null
  error: string | null
}

export const IDLE_OPERATION_STATUS: OperationStatus = {
  state: "idle",
  kind: null,
  phase: null,
  startedAt: null,
  finishedAt: null,
  detail: null,
  error: null,
}

export type PiInstallMethod = "npm-global" | "other" | "unknown"

export interface PiUpdateInfo {
  currentVersion: string
  latestVersion: string | null
  installMethod: PiInstallMethod
  canUpdate: boolean
  checkError: string | null
  /** Attach-side facts the update-info reply also carries. They are the
   *  preferred source for availability and the version block: with an active
   *  session get_host_diag is answered by the extension, whose fixed-shape
   *  reply has none of them. Null/empty when the reply did not carry them. */
  supervised: boolean | null
  launchedPiCount: number | null
  attachVersion: string
}

/** The get_host_diag fields the system-operations area reads (contract additions included). */
export interface SystemOpsDiag {
  piVersion: string
  nodeVersion: string
  platform: string
  arch: string
  extensionVersion: string
  attachVersion: string
  piInstallMethod: PiInstallMethod | null
  supervised: boolean | null
  launchedPiCount: number | null
  operationStatus: OperationStatus
}

/* ------------------------------ small parsers ------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function textField(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function versionField(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return ""
}

function timestampField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null
}

function countField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

function installMethodField(value: unknown): PiInstallMethod | null {
  return value === "npm-global" || value === "other" || value === "unknown" ? value : null
}

function operationKindField(value: unknown): OperationKind | null {
  return typeof value === "string" && (OPERATION_KINDS as readonly string[]).includes(value) ? (value as OperationKind) : null
}

/* ------------------------------ normalizers ------------------------------ */

function operationIdOf(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(value) ? value : undefined
}

/** Early devices sent an ID at acceptance without supporting lookups. */
export function trackedOperationId(reply: unknown): string | undefined {
  if (!isRecord(reply) || reply.operationStatusById !== true) return undefined
  return operationIdOf(reply.operationId)
}

export function requestedStatusOf(value: unknown, kind: OperationKind, operationId?: string): OperationStatus | null {
  if (operationId && isRecord(value) && value.operationUnavailable === true) {
    return {
      ...IDLE_OPERATION_STATUS,
      kind, operationId, state: "failed",
      error: t("The operation result is unavailable. Check this computer before trying again."),
    }
  }
  const status = operationStatusReplyOf(value)
  if (!status || status.kind !== kind || (operationId && status.operationId !== operationId)) return null
  return status
}

/** Keep only counts and the first explanation. Room IDs are private. */
function restartOutcomeOf(result: unknown): OperationStatus["restart"] {
  if (!isRecord(result) || !Array.isArray(result.failed) || typeof result.restarted !== "number" ||
      !Number.isSafeInteger(result.restarted) || result.restarted < 0 || !Number.isSafeInteger(result.restarted + result.failed.length)) return undefined
  const failure = result.failed[0]
  return { restarted: result.restarted, failed: result.failed.length, reason: isRecord(failure) ? textField(failure.error) : "" }
}

export function restartFailureTextOf(status: OperationStatus): string {
  if (!status.restart?.failed) return ""
  const { restarted, failed, reason } = status.restart
  const text = tpl`Restarted ${restarted} of ${restarted + failed} Pi processes.`
  const message = reason || status.error
  return message ? `${text} ${localizeServerMessage(message)}` : text
}

export function normalizeOperationStatus(value: unknown): OperationStatus {
  if (!isRecord(value)) return IDLE_OPERATION_STATUS
  const state = value.state
  if (state !== "running" && state !== "succeeded" && state !== "failed") return IDLE_OPERATION_STATUS
  const restart = state === "running" ? undefined : restartOutcomeOf(value.result)
  const installedVersion = value.kind === "update_pi" ? versionField(value.installedVersion) : ""
  return {
    state,
    ...(restart ? { restart } : {}),
    ...(installedVersion ? { installedVersion } : {}),
    ...(operationIdOf(value.operationId) ? { operationId: String(value.operationId) } : {}),
    kind: operationKindField(value.kind),
    phase: textField(value.phase) || null,
    startedAt: timestampField(value.startedAt),
    finishedAt: timestampField(value.finishedAt),
    detail: textField(value.detail) || null,
    error: textField(value.error) || null,
  }
}

/** get_pi_update_info reply; null when the reply carries nothing usable. */
export function normalizePiUpdateInfo(value: unknown): PiUpdateInfo | null {
  if (!isRecord(value)) return null
  const currentVersion = versionField(value.currentVersion)
  const latestVersion = versionField(value.latestVersion) || null
  const installMethod = installMethodField(value.installMethod)
  if (!currentVersion && !latestVersion && !installMethod) return null
  return {
    currentVersion,
    latestVersion,
    installMethod: installMethod ?? "unknown",
    canUpdate: value.canUpdate === true,
    checkError: textField(value.checkError) || null,
    supervised: typeof value.supervised === "boolean" ? value.supervised : null,
    launchedPiCount: countField(value.launchedPiCount),
    attachVersion: attachVersionOf(value),
  }
}

/**
 * get_operation_status reply: `{ operationStatus }` from the attach-direct
 * route (a bare status-shaped record is also accepted). Null when the reply
 * carries no status at all, so the caller can fall back to the diag field.
 */
export function operationStatusReplyOf(value: unknown): OperationStatus | null {
  if (!isRecord(value)) return null
  if ("operationStatus" in value) return normalizeOperationStatus(value.operationStatus)
  if (value.state === "running" || value.state === "succeeded" || value.state === "failed" || value.state === "idle") {
    return normalizeOperationStatus(value)
  }
  return null
}

/** Freshness key of a status: when it finished, else when it started, else null (an idle status carries no operation). */
function operationStatusStampOf(status: OperationStatus): number | null {
  return status.finishedAt ?? status.startedAt
}

/**
 * Merge the two reads of the attach-held operationStatus taken when the
 * area opens: the copy riding the get_host_diag reply and the copy from the
 * attach-direct get_operation_status command (null when that read failed or
 * the device build has no such command). With an active session the
 * extension answers get_host_diag and its fixed-shape reply normalizes to
 * idle, which must not erase the result the direct read brings back. When
 * both sides carry an operation, the fresher stamp wins; a tie goes to the
 * direct read, the dedicated channel.
 */
export function mergedOperationStatusOf(diagStatus: OperationStatus, commandStatus: OperationStatus | null): OperationStatus {
  if (!commandStatus) return diagStatus
  const commandStamp = operationStatusStampOf(commandStatus)
  if (commandStamp == null) return diagStatus
  const diagStamp = operationStatusStampOf(diagStatus)
  if (diagStamp == null) return commandStatus
  return commandStamp >= diagStamp ? commandStatus : diagStatus
}

/**
 * Attach version in the diag reply: the attach block may carry it as
 * attach.version; a top-level attachVersion or a bare string attach are also
 * accepted so the block renders against either attach build.
 */
function attachVersionOf(raw: Record<string, unknown>): string {
  const top = versionField(raw.attachVersion)
  if (top) return top
  if (typeof raw.attach === "string") return raw.attach.trim()
  if (isRecord(raw.attach)) return versionField(raw.attach.version)
  return ""
}

/** Parse the raw get_host_diag reply into the fields this area reads; null when it is not an object. */
export function systemOpsDiagOf(value: unknown): SystemOpsDiag | null {
  if (!isRecord(value)) return null
  return {
    piVersion: versionField(value.piVersion),
    nodeVersion: versionField(value.nodeVersion),
    platform: versionField(value.platform),
    arch: versionField(value.arch),
    extensionVersion: versionField(value.extensionVersion),
    attachVersion: attachVersionOf(value),
    piInstallMethod: installMethodField(value.piInstallMethod),
    supervised: typeof value.supervised === "boolean" ? value.supervised : null,
    launchedPiCount: countField(value.launchedPiCount),
    operationStatus: normalizeOperationStatus(value.operationStatus),
  }
}

/** Optimistic status right after a mutating command is accepted, until the first diag poll lands. */
export function operationStartedStatusOf(kind: OperationKind, now: number, operationId?: string): OperationStatus {
  const phase = kind === "update_pi" ? "checking" : kind === "update_components" ? "downloading" : "restarting"
  return { ...(operationId ? { operationId } : {}), state: "running", kind, phase, startedAt: now, finishedAt: null, detail: null, error: null }
}

/* ------------------------------ capability gate ------------------------------ */

export const DEVICE_OPS_CAP = "device.ops"

export function deviceOpsSupportedOf(device: { features?: readonly string[] | null }): boolean {
  return Array.isArray(device.features) && device.features.includes(DEVICE_OPS_CAP)
}

export const SYSTEM_OPS_OFFLINE_TEXT = t("Device is offline; unable to perform system operations")
export const SYSTEM_OPS_UNSUPPORTED_TEXT = t("The device-side version does not support system operations. Update Pi-Remote on the device first")
export const SYSTEM_OPS_NO_COMMAND_TEXT = t("No device commands are available in the current version")

/* ------------------------------ busy awareness ------------------------------ */

export interface RoomBusyLike {
  deviceId?: string
  online?: boolean
  busy?: boolean
  waiting?: readonly unknown[] | null
  waitingPrompt?: unknown
}

export interface DeviceBusy {
  generating: boolean
  pendingDialog: boolean
}

/** Busy facts for one device from its online rooms: a generating turn and/or an unanswered dialog. */
export function deviceBusyOf(rooms: readonly RoomBusyLike[] | null | undefined, deviceId: string): DeviceBusy {
  let generating = false
  let pendingDialog = false
  for (const room of rooms ?? []) {
    if (!room || room.deviceId !== deviceId || room.online !== true) continue
    if (room.busy === true) generating = true
    if ((Array.isArray(room.waiting) && room.waiting.length > 0) || room.waitingPrompt) pendingDialog = true
  }
  return { generating, pendingDialog }
}

/* ------------------------------ version block ------------------------------ */

export interface VersionCell {
  label: string
  value: string
  /** Accent tag next to the value (the available Pi update), else null. */
  tag: string | null
}

const MISSING = t("Not provided")

export function versionCellsOf(diag: SystemOpsDiag, update: PiUpdateInfo | null): VersionCell[] {
  const node = diag.nodeVersion.replace(/^v/i, "")
  return [
    {
      label: t("Pi version"),
      value: diag.piVersion || MISSING,
      tag: update?.canUpdate && update.latestVersion ? tpl`New version ${update.latestVersion}` : null,
    },
    { label: t("Extension version"), value: diag.extensionVersion || MISSING, tag: null },
    // The update-info reply is the preferred attach-version source: it comes
    // from attach itself, while the diag reply may be the extension's shape.
    { label: t("Attach version"), value: update?.attachVersion || diag.attachVersion || MISSING, tag: null },
    { label: "Node", value: node || MISSING, tag: null },
    {
      label: t("Platform"),
      value: `${platformLabelOf(diag.platform)}${diag.arch ? ` · ${diag.arch}` : ""}`,
      tag: null,
    },
  ]
}

/* ------------------------------ phase / elapsed ------------------------------ */

const PHASE_TEXT_BY_KIND: Partial<Record<OperationKind, Record<string, string>>> = {
  update_pi: {
    checking: t("Checking for updates"),
    installing: t("Installing"),
    restarting: t("Restarting Pi"),
    verifying: t("Verifying version"),
  },
  update_components: {
    downloading: t("Downloading device package"),
    verifying: t("Verifying device package"),
    swapping: t("Replacing files"),
    restarting: t("Restarting device"),
  },
  harness_restart: { restarting: t("Restarting Pi") },
  restart_host: { restarting: t("Restarting device") },
}

const DEFAULT_PHASE_BY_KIND: Record<OperationKind, string> = {
  update_pi: t("Checking for updates"),
  harness_restart: t("Restarting Pi"),
  restart_host: t("Restarting device"),
  update_components: t("Downloading device package"),
}

/** Running-row phase label; the Pi update names its target version while installing. */
export function operationPhaseTextOf(status: OperationStatus, update: PiUpdateInfo | null): string {
  if (!status.kind) return t("Executing")
  const byKind = PHASE_TEXT_BY_KIND[status.kind]
  const base = (status.phase && byKind?.[status.phase]) || DEFAULT_PHASE_BY_KIND[status.kind]
  if (status.kind === "update_pi" && status.phase === "installing" && update?.latestVersion) {
    return tpl`Installing ${update.latestVersion}`
  }
  return base
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

/** Elapsed label for a running operation: "Elapsed 24 sec" / "Elapsed 2 min 05 sec". */
export function operationElapsedTextOf(startedAt: number | null, now: number): string {
  if (startedAt == null || !Number.isFinite(now)) return t("Elapsed —")
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  if (seconds < 60) return tpl`Elapsed ${seconds} sec`
  return tpl`Elapsed ${Math.floor(seconds / 60)} min ${pad2(seconds % 60)} sec`
}

/* ------------------------------ operation rows ------------------------------ */

export type SystemOpButtonAction = "run" | "retry" | "recheck"

export interface SystemOpRow {
  kind: OperationKind
  title: string
  /** Title tone: failed rows render their title in the error color. */
  failed: boolean
  /** Warning segment rendered ahead of the description in the warning color, else null. */
  warningText: string | null
  description: string
  /** Raw error text for the failed row's error box, else null. */
  errorText: string | null
  /** Phase label for the running row, else null. */
  phaseText: string | null
  buttonLabel: string | null
  buttonPrimary: boolean
  buttonEnabled: boolean
  buttonAction: SystemOpButtonAction | null
  /** Bare target version when `kind === "update_pi"` and an update is available. */
  latestVersion?: string | null
  /** Language-independent reason when an operation row is unavailable. */
  unsupportedReason?: "unsupervised"
}

export interface SystemOpsFacts {
  device: DeviceLike & { id: string; features?: string[] }
  diag: SystemOpsDiag | null
  update: PiUpdateInfo | null
  /** get_pi_update_info itself failed (command error), already phrased for the user. */
  updateCheckError: string | null
  busy: DeviceBusy
}

const OPERATION_TITLES: Record<OperationKind, string> = {
  update_pi: t("Update Pi"),
  harness_restart: t("Restart Pi"),
  restart_host: t("Restart device"),
  update_components: t("Update device components"),
}

const RUNNING_DESCRIPTIONS: Record<OperationKind, string> = {
  update_pi: t("After installation, Pi will restart automatically and verify the new version. Other operations on this device will be paused in the meantime."),
  harness_restart: t("After restarting, it will automatically return to the current session. Other operations on this device will be paused in the meantime."),
  restart_host: t("It will automatically resume once the device reconnects. This device will be briefly offline in the meantime."),
  update_components: t("After verification, files will be replaced and the device will restart. This device will be briefly offline in the meantime."),
}

function busyWarningOf(kind: OperationKind, busy: DeviceBusy): string | null {
  if (kind !== "update_pi" && kind !== "harness_restart") return null
  const parts: string[] = []
  if (busy.generating) {
    parts.push(
      kind === "harness_restart" ? t("This device is generating a reply. Restarting now will interrupt it;") : t("This device is generating a reply. Restarting to update will interrupt it;"),
    )
  }
  if (busy.pendingDialog) {
    parts.push(kind === "harness_restart" ? t("This device has an unanswered prompt. Restarting will invalidate it;") : t("This device has an unanswered prompt. Restarting to update will invalidate it;"))
  }
  return parts.length ? parts.join("") : null
}

function baseRow(kind: OperationKind): SystemOpRow {
  return {
    kind,
    title: OPERATION_TITLES[kind],
    failed: false,
    warningText: null,
    description: "",
    errorText: null,
    phaseText: null,
    buttonLabel: null,
    buttonPrimary: false,
    buttonEnabled: false,
    buttonAction: null,
  }
}

function updatePiRow(facts: SystemOpsFacts, otherRunning: boolean): SystemOpRow {
  const row = baseRow("update_pi")
  const { update, updateCheckError, busy } = facts
  if (updateCheckError) {
    row.description = tpl`Unable to check for updates: ${updateCheckError}`
    row.buttonLabel = t("Check again")
    row.buttonEnabled = !otherRunning
    row.buttonAction = "recheck"
    return row
  }
  if (!update) {
    row.description = t("Checking for updates…")
    row.buttonLabel = t("Checking…")
    return row
  }
  if (update.installMethod !== "npm-global") {
    row.description =
      update.installMethod === "other" ? t("Pi on this device was not installed via npm and cannot be updated here") : t("Unable to determine how Pi was installed on this device; it cannot be updated here")
    row.buttonLabel = t("Unable to update")
    return row
  }
  if (!update.latestVersion) {
    row.description = update.checkError ? tpl`Version check failed: ${update.checkError}` : t("Version check failed")
    row.buttonLabel = t("Check again")
    row.buttonEnabled = !otherRunning
    row.buttonAction = "recheck"
    return row
  }
  if (!update.canUpdate) {
    row.description = tpl`Current version: ${update.currentVersion || t("Version unknown")}. Already up to date.`
    row.buttonLabel = t("Up to date")
    return row
  }
  row.warningText = busyWarningOf("update_pi", busy)
  row.description = tpl`Update Pi on this device to ${update.latestVersion} (currently ${update.currentVersion}). Pi will restart automatically when the update is complete. Your session will be preserved.`
  row.buttonLabel = tpl`Update to ${update.latestVersion}`
  row.latestVersion = update.latestVersion
  row.buttonPrimary = true
  row.buttonEnabled = !otherRunning
  row.buttonAction = "run"
  return row
}

/** Availability fact with its two sources: the update-info reply first
 *  (answered by attach), the diag fields second (absent when the extension
 *  answered get_host_diag during an active session). */
function attachFactOf<T extends boolean | number>(facts: SystemOpsFacts, key: "supervised" | "launchedPiCount"): T | null {
  const fromUpdate = facts.update?.[key]
  if (fromUpdate != null) return fromUpdate as T
  return (facts.diag?.[key] as T | null | undefined) ?? null
}

function harnessRestartRow(facts: SystemOpsFacts, otherRunning: boolean): SystemOpRow {
  const row = baseRow("harness_restart")
  row.buttonLabel = t("Restart")
  row.buttonAction = "run"
  if (attachFactOf<number>(facts, "launchedPiCount") === 0) {
    row.description = t("This Pi was not launched by Pi-Remote and cannot be restarted here")
    row.buttonEnabled = false
    return row
  }
  row.warningText = busyWarningOf("harness_restart", facts.busy)
  row.description = t("Automatically return to the current session after restarting.")
  row.buttonEnabled = !otherRunning
  return row
}

function supervisedReason(verb: string, supervised: boolean | null): string {
  return supervised === false ? tpl`The device is not running in persistent mode; cannot ${verb}` : tpl`The device did not provide startup mode information; cannot ${verb}`
}

function restartHostRow(facts: SystemOpsFacts, otherRunning: boolean): SystemOpRow {
  const row = baseRow("restart_host")
  row.buttonLabel = t("Restart")
  row.buttonAction = "run"
  const supervised = attachFactOf<boolean>(facts, "supervised")
  if (supervised !== true) {
    row.description = supervisedReason(t("Remote restart"), supervised)
    if (supervised === false) row.unsupportedReason = "unsupervised"
    row.buttonEnabled = false
    return row
  }
  row.description = t("Restart the Pi-Remote device agent on this device (attach and extension connections)")
  row.buttonEnabled = !otherRunning
  return row
}

function updateComponentsRow(facts: SystemOpsFacts, otherRunning: boolean): SystemOpRow {
  const row = baseRow("update_components")
  row.buttonLabel = t("Update")
  row.buttonAction = "run"
  const supervised = attachFactOf<boolean>(facts, "supervised")
  if (supervised !== true) {
    row.description = supervisedReason(t("Update here"), supervised)
    if (supervised === false) row.unsupportedReason = "unsupervised"
    row.buttonEnabled = false
    return row
  }
  row.description = t("Download the latest device package, verify it, then replace the extension and attach files")
  row.buttonEnabled = !otherRunning
  return row
}

/**
 * The four operation rows in sample order. The row of the running operation
 * turns into the progress row; the row of the failed operation carries the
 * raw error and a retry; every other row's button is disabled while any
 * operation runs on this device.
 */
export function operationRowsOf(facts: SystemOpsFacts, status: OperationStatus, now: number): SystemOpRow[] {
  const builders: Record<OperationKind, () => SystemOpRow> = {
    update_pi: () => updatePiRow(facts, status.state === "running" && status.kind !== "update_pi"),
    harness_restart: () => harnessRestartRow(facts, status.state === "running" && status.kind !== "harness_restart"),
    restart_host: () => restartHostRow(facts, status.state === "running" && status.kind !== "restart_host"),
    update_components: () => updateComponentsRow(facts, status.state === "running" && status.kind !== "update_components"),
  }
  return OPERATION_KINDS.map((kind) => {
    const row = builders[kind]()
    if (status.state === "running" && status.kind === kind) {
      row.phaseText = operationPhaseTextOf(status, facts.update)
      row.description = tpl`${operationElapsedTextOf(status.startedAt, now)}. ${RUNNING_DESCRIPTIONS[kind]}`
      row.warningText = null
      row.buttonLabel = null
      row.buttonAction = null
      row.buttonEnabled = false
      row.buttonPrimary = false
    } else if (status.kind === kind && status.restart?.failed && (kind === "update_pi" || kind === "update_components")) {
      // Installation finished. Retrying the installation cannot fix a
      // failed restart. Keep the separate Restart Pi action available.
      row.failed = true
      row.title = kind === "update_pi" ? t("Pi updated. Restart incomplete.") : t("Components updated. Restart incomplete.")
      row.description = row.errorText = restartFailureTextOf(status)
      row.warningText = null
      row.buttonPrimary = false
      if (kind === "update_pi" && (!status.installedVersion || status.installedVersion !== facts.update?.currentVersion)) {
        row.buttonAction = "recheck"
        row.buttonLabel = t("Check again")
        row.buttonEnabled = true
      }
    } else if (status.state === "failed" && status.kind === kind) {
      row.failed = true
      row.title = tpl`${OPERATION_TITLES[kind]} — Failed`
      row.warningText = null
      row.description = t("Operation did not complete. Original error:")
      row.errorText = restartFailureTextOf(status) || (status.error ? localizeServerMessage(status.error) : t("The device did not provide an error message"))
      row.buttonLabel = t("Retry")
      row.buttonEnabled = true
      row.buttonAction = "retry"
      row.buttonPrimary = false
    }
    return row
  })
}

/* ------------------------------ result row ------------------------------ */

export interface OperationResult {
  title: string
  text: string
}

const RESULT_TITLES: Record<OperationKind, string> = {
  update_pi: t("Pi updated"),
  harness_restart: t("Pi restarted"),
  restart_host: t("Device agent restarted"),
  update_components: t("Device agent components updated"),
}

function finishedTextOf(finishedAt: number | null, now: number): string {
  if (finishedAt == null) return t("Completed")
  const diff = now - finishedAt
  if (diff >= 0 && diff < 60_000) return t("Just completed")
  if (diff >= 0 && diff < 3_600_000) return tpl`Completed ${elapsedText(diff)}`
  const when = lastOnlineTextOf(finishedAt, now)
  return when ? tpl`${when} completed` : t("Completed")
}

/** The persisted success line; stays until the next operation starts. Null unless the last operation succeeded. */
export function operationResultOf(status: OperationStatus, now: number): OperationResult | null {
  if (status.state !== "succeeded" || !status.kind) return null
  if (status.restart?.failed && status.kind === "update_components") {
    return { title: t("Components updated. Restart incomplete."), text: restartFailureTextOf(status) }
  }
  if (status.kind === "update_pi" && status.restart?.restarted === 0 && !status.restart.failed) {
    return { title: t("Pi updated"), text: t("No managed Pi processes needed a restart.") }
  }
  const finished = finishedTextOf(status.finishedAt, now)
  return {
    title: RESULT_TITLES[status.kind],
    text: status.detail ? `${finished} · ${status.detail}` : finished,
  }
}

/* ------------------------------ confirm dialog copy ------------------------------ */

export interface OperationConfirmCopy {
  title: string
  body: string
  confirmLabel: string
  pendingLabel: string
}

export interface OperationConfirmInput {
  deviceName: string
  busy: DeviceBusy
  update: PiUpdateInfo | null
}

/**
 * Confirm-dialog copy, written from the facts at hand (the PiDeleteDialog
 * discipline): a busy device is told exactly what the operation interrupts;
 * an idle device gets only the plain consequences.
 */
export function operationConfirmOf(kind: OperationKind, input: OperationConfirmInput): OperationConfirmCopy {
  const name = input.deviceName
  const busyParts: string[] = []
  if (input.busy.generating) busyParts.push(t("A response is being generated. Restarting will interrupt it."))
  if (input.busy.pendingDialog) busyParts.push(t("Unanswered questions will be lost."))
  switch (kind) {
    case "harness_restart": {
      const lead = input.busy.generating || input.busy.pendingDialog ? t("Pi {1} on {0}", [name, busyParts.join("")]) : tpl`Pi on ${name} will stop and restart.`
      return {
        title: t("Restart Pi on this device?"),
        body: tpl`${lead} Session history will be preserved, and the current session will resume automatically after the restart.`,
        confirmLabel: t("Restart Pi"),
        pendingLabel: t("Restarting…"),
      }
    }
    case "update_pi": {
      const latest = input.update?.latestVersion
      const current = input.update?.currentVersion
      const range = latest ? (current ? tpl`Update from ${current} to ${latest}` : tpl`Update to ${latest}`) : t("Update to the latest version")
      const busy = busyParts.length ? `${busyParts.join("")}` : ""
      return {
        title: t("Update Pi on this device?"),
        body: t("Update Pi {1} on {0} and restart it automatically when the update is complete. {2}If installation fails, the existing Pi will be unaffected and session history will be preserved.", [name, range, busy]),
        confirmLabel: latest ? tpl`Update to ${latest}` : t("Update Pi"),
        pendingLabel: t("Updating…"),
      }
    }
    case "restart_host":
      return {
        title: t("Restart the device agent on this device?"),
        body: tpl`The Pi-Remote device agent on ${name} will exit and restart, and this device will be briefly offline. Pi itself will keep running, and the session will resume automatically once reconnected.`,
        confirmLabel: t("Restart device"),
        pendingLabel: t("Restarting…"),
      }
    case "update_components":
      return {
        title: t("Update the device agent components on this device?"),
        body: tpl`Download the latest device package to ${name}, verify it, replace the extension and attach files (keeping backups), then restart the device agent. If verification or replacement fails, the original files will be restored automatically. This device will be briefly offline.`,
        confirmLabel: t("Update components"),
        pendingLabel: t("Updating…"),
      }
  }
}

/* ------------------------------ command errors ------------------------------ */

const OPERATION_ERROR_COPY: Record<string, string> = {
  no_launched_pi: t("There is no Pi on this device that was launched by Pi-Remote"),
  not_supervised: t("The device agent is not running in persistent mode; this operation cannot be performed remotely"),
  unsupported_install_method: t("Pi on this device was not installed via npm and cannot be updated here"),
  update_check_failed: t("Update check failed: unable to connect to the npm registry"),
  already_latest: t("Already up to date"),
  operation_in_progress: t("An operation is already in progress on this device"),
  device_update_required: t("Device agent version is too old to support system operations"),
  device_offline: t("Device not connected: open the attach window on your computer first"),
  unknown_command: t("Device agent version does not support this operation"),
  unknown_type: t("Device agent version does not support this operation"),
  timeout: t("No response from the device: please try again"),
}

/** Older attach versions used the registry-error code for both refusals. */
export function updateVersionChanged(error: unknown): boolean {
  const code = errorCode(error)
  return code === "update_version_changed" || (code === "update_check_failed" && error instanceof Error &&
    localizeServerMessage(error.message) === t("The available Pi version changed. Check again before updating."))
}

/** Acceptance-rejection copy for the four operations; unknown codes fall back to the shared device error text. */
export function operationErrorTextOf(error: unknown): string {
  const code = errorCode(error)
  if (updateVersionChanged(error)) return t("The available Pi version changed. Check again before updating.")
  if (code && OPERATION_ERROR_COPY[code]) return OPERATION_ERROR_COPY[code]
  return deviceErrorText(error)
}

/* ------------------------------ compact bar view-models ------------------------------ */

const COMPACT_RUNNING_LABELS: Record<OperationKind, string> = {
  update_pi: t("Updating Pi…"),
  harness_restart: t("Restarting Pi…"),
  restart_host: t("Restarting device agent…"),
  update_components: t("Updating components…"),
}

/** Compact single-line toolbar label for each system operation button. */
export function compactSystemOpLabelOf(row: SystemOpRow): string {
  if (row.phaseText) return COMPACT_RUNNING_LABELS[row.kind]
  if (row.buttonAction === "retry") return tpl`Retry ${OPERATION_TITLES[row.kind]}`
  if (row.kind === "update_pi") {
    if (row.buttonPrimary && (row.latestVersion || row.buttonLabel)) {
      const version = row.latestVersion || (row.buttonLabel ?? "").replace(/^(?:Update to)\s*/i, "")
      return tpl`Update Pi (${version})`
    }
    if (row.buttonAction === "recheck") return t("Check for Pi updates")
    if (row.buttonLabel === t("Up to date")) return t("Pi is up to date")
    if (row.buttonLabel === t("Checking…")) return t("Checking for updates…")
    return t("Update Pi")
  }
  return OPERATION_TITLES[row.kind]
}

export interface OperationStatusBaseline {
  kind: OperationKind | null
  startedAt: number | null
  finishedAt: number | null
}

/**
 * Decide whether a polled terminal OperationStatus (`succeeded` / `failed`) belongs
 * to the current operation run rather than a stale pre-trigger host status.
 * Compares host-side timestamps only (never browser Date.now() vs host startedAt)
 * so clock skew (>2min) and back-to-back runs within 2 minutes both converge accurately.
 */
export function isFreshTerminalOperationStatus(
  nextStatus: OperationStatus,
  kind: OperationKind,
  seenRunning: boolean,
  baseline: OperationStatusBaseline | null,
): boolean {
  if (nextStatus.kind !== kind) return false
  if (nextStatus.state !== "succeeded" && nextStatus.state !== "failed") return false
  if (seenRunning) return true
  if (!baseline || baseline.kind !== kind) return true
  const baseStart = typeof baseline.startedAt === "number" && baseline.startedAt > 0 ? baseline.startedAt : null
  const baseFinish = typeof baseline.finishedAt === "number" && baseline.finishedAt > 0 ? baseline.finishedAt : null
  const nextStart = typeof nextStatus.startedAt === "number" && nextStatus.startedAt > 0 ? nextStatus.startedAt : null
  const nextFinish = typeof nextStatus.finishedAt === "number" && nextStatus.finishedAt > 0 ? nextStatus.finishedAt : null
  if (baseStart !== null && nextStart !== null && nextStart <= baseStart) {
    if (baseFinish === null || nextFinish === null || nextFinish <= baseFinish) return false
  }
  if (baseFinish !== null && nextFinish !== null && nextFinish <= baseFinish) return false
  return true
}

export interface CompactSystemOpsSummary {
  runningRow: SystemOpRow | null
  failedRow: SystemOpRow | null
  okText: string | null
  warnText: string | null
  mutedText: string | null
}

/** Deduplicated single-line summary rendered beneath the compact system-ops button strip. */
export function compactSystemOpsSummaryOf(
  rows: readonly SystemOpRow[],
  result: OperationResult | null,
): CompactSystemOpsSummary {
  const runningRow = rows.find((row) => row.phaseText !== null) ?? null
  const failedRow = rows.find((row) => row.failed) ?? null
  const okText = result ? `${result.title} · ${result.text}` : null
  const rawWarn = rows.map((row) => row.warningText).find((text): text is string => Boolean(text)) ?? null
  const warnText = rawWarn ? rawWarn.replace(/[；;]+$/, "") : null

  const byKind = new Map(rows.map((row) => [row.kind, row]))
  const mutedParts: string[] = []
  if (!runningRow) {
    const updateRow = byKind.get("update_pi")
    const harnessRow = byKind.get("harness_restart")
    const hostRow = byKind.get("restart_host")
    const compRow = byKind.get("update_components")

    if (updateRow && updateRow.description && (!updateRow.buttonEnabled && updateRow.buttonLabel === t("Unable to update") || updateRow.buttonAction === "recheck")) {
      mutedParts.push(updateRow.description)
    }
    if (harnessRow && !harnessRow.buttonEnabled && harnessRow.description) {
      mutedParts.push(harnessRow.description)
    }
    const isUnsup = (row: SystemOpRow | undefined) =>
      Boolean(
        row &&
          !row.buttonEnabled &&
          (row.unsupportedReason === "unsupervised" || /not running in persistent mode|not supervised/i.test(row.description)),
      )
    const hostUnsup = isUnsup(hostRow)
    const compUnsup = isUnsup(compRow)
    if (hostUnsup && compUnsup) {
      mutedParts.push(t("Not running in daemon mode; remote restart or device agent component updates are not supported yet"))
    } else {
      for (const row of [hostRow, compRow]) {
        if (row && !row.buttonEnabled && row.description && !mutedParts.includes(row.description)) {
          mutedParts.push(row.description)
        }
      }
    }
  }

  return {
    runningRow,
    failedRow,
    okText,
    warnText,
    mutedText: mutedParts.length ? mutedParts.join(" · ") : null,
  }
}
