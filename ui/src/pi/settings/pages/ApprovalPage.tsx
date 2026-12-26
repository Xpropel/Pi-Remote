/**
 * Settings > Approval & Execution (design book section 5, v3 final).
 *
 * Implementation status:
 *   Session policy is read from Pi and changed only on explicit save.
 *   ● Default project trust: writes defaultProjectTrust via profile.update (ask first / always trust / never trust);
 *     current project trust status reads get_state.projectTrusted and renders separately;
 *   ● Available tools: reads get_active_tools + get_all_tools, writes set_active_tools immediately on change,
 *     **scoped to current session**; edits device default defaultTools when no session is open.
 */
import { useMemo, useState, type ReactNode } from "react"
import { commandErrorText, commandsReady, useRelayCommand } from "@/pi/containers/cShared"
import { SessionPolicy } from "./SessionPolicy"
import { useSettings } from "../SettingsContext"
import { settingsItemInert } from "../types"
import {
  APPROVAL_TOOLS_EMPTY_HINT,
  APPROVAL_TOOLS_NOTE,
  APPROVAL_TRUST_NOTE,
  APPROVAL_TRUST_OPTIONS,
  APPROVAL_TRUST_STATE_LABELS,
  approvalDefaultToolRowsOf,
  approvalToolRowsOf,
  projectTrustOf,
  toggledToolSet,
  toolsFromResponse,
  type ApprovalToolRow,
} from "./approvalData"
import {
  defaultProjectTrustPatch,
  defaultToolsPatch,
  effectiveProjectTrustOf,
  effectiveSettingsArrayOf,
} from "./settingsWrite.ts"
import { readOnlyHintOf, useSettingsDocument, useSettingsWriter } from "./settingsWriteHooks.ts"
import { SettingsWriteNote } from "./settingsWriteFeedback.tsx"
import {
  SettingsHoverTitle,
  SettingsNote,
  SettingsPageTitle,
  SettingsRow,
  SettingsStatusBadge,
  SettingsSwitch,
} from "../ui"
import { t, tpl } from "../../../i18n/index.ts"

/** Group header with status badge (SettingsGroup has no badge slot; local helper reusing its classes). */
function ApprovalGroup({
  label,
  tooltip,
  status,
  first = false,
  note,
  children,
}: {
  label: string
  tooltip?: string
  status?: "bridge" | "reserved"
  first?: boolean
  note?: ReactNode
  children: ReactNode
}) {
  return (
    <section className={first ? "settings-group settings-group--first" : "settings-group"}>
      <h2 className="settings-group-label settings-group-label--badge">
        <SettingsHoverTitle tooltip={tooltip}>{label}</SettingsHoverTitle>
        <SettingsStatusBadge status={status} />
      </h2>
      <div className="settings-card">{children}</div>
      {note ? <p className="settings-group-description">{note}</p> : null}
    </section>
  )
}

interface ChoiceOption {
  value: string
  label: string
  description?: string
  note?: string
  warn?: boolean
  disabled?: boolean
}

/**
 * Vertical radio option with description (design .ropt.d). Dimmed uniformly by `status` when group is ◐ / ◌;
 * reuses .settings-radio / .settings-radio-ring, adding only multi-line layout here.
 */
function ChoiceGroup({
  label,
  status,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string
  status?: "bridge" | "reserved"
  value: string
  options: readonly ChoiceOption[]
  onChange?: (value: string) => void
  disabled?: boolean
}) {
  const inert = settingsItemInert(status, disabled)
  return (
    <div
      className="settings-row settings-row--stack"
      data-settings-status={status}
      data-settings-inert={inert ? "true" : undefined}
      aria-disabled={inert || undefined}
    >
      <div className="settings-radio-group" role="radiogroup" aria-label={label} inert={inert || undefined}>
        {options.map((option) => {
          const on = option.value === value
          const optOff = inert || option.disabled === true
          const multiline = Boolean(option.description || option.note)
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={optOff}
              className={`settings-radio${on ? " is-on" : ""}${multiline ? " settings-radio--multiline" : ""}`}
              onClick={() => {
                if (!optOff) onChange?.(option.value)
              }}
            >
              <span className="settings-radio-ring" aria-hidden="true" />
              <span className="settings-radio-text">
                <span className="settings-radio-title">{option.label}</span>
                {option.description ? <span className="settings-row-description">{option.description}</span> : null}
                {option.note ? (
                  <span className={option.warn ? "settings-row-description settings-radio-warn" : "settings-row-description"}>
                    {option.note}
                  </span>
                ) : null}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** Subtle trailing tag (design .tag: "Off by default"). */
function TagChip({ children }: { children: ReactNode }) {
  return <span className="settings-tag">{children}</span>
}

function ToolTitle({ row }: { row: ApprovalToolRow }) {
  return (
    <span className="settings-inline-title">
      <span>{row.label}</span>
      {row.mono ? <span className="settings-mono">{row.displayName}</span> : null}
      {row.note ? <TagChip>{row.note}</TagChip> : null}
    </span>
  )
}

export function ApprovalPage() {
  const { p, act } = useSettings()
  const { relay } = p
  const ready = commandsReady(relay) && relay.browserOnline
  const roomKey = relay.roomId ?? ""
  const settingsDoc = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay, settingsDoc)
  const activeQuery = useRelayCommand(relay.runCommand, ready ? "get_active_tools" : null, undefined, roomKey)
  const allQuery = useRelayCommand(relay.runCommand, ready ? "get_all_tools" : null, undefined, roomKey)
  const stateQuery = useRelayCommand(relay.runCommand, ready ? "get_state" : null, undefined, roomKey)

  const defaultTools = useMemo(
    () => effectiveSettingsArrayOf(settingsDoc.data, writer.applied, "defaultTools"),
    [settingsDoc.data, writer.applied],
  )
  const registryReady = allQuery.phase === "ready"
  const canEditRoomTools = ready && activeQuery.phase === "ready" && registryReady
  const canEditDefaultTools = !relay.roomId && writer.canWrite && settingsDoc.phase === "ready" && writer.saving === null

  const toolView = useMemo(
    () =>
      canEditRoomTools
        ? approvalToolRowsOf(activeQuery.data, allQuery.data)
        : approvalDefaultToolRowsOf(defaultTools),
    [canEditRoomTools, activeQuery.data, allQuery.data, defaultTools],
  )
  const trust = projectTrustOf(stateQuery.data)

  // Immediate effect: optimistic update, rollback and toast on write failure; unchanged key = same host list.
  const [pending, setPending] = useState<{ key: string; tools: string[] } | null>(null)
  const [saving, setSaving] = useState<string | null>(null)
  const toolsKey = `${roomKey}|${toolView.enabled.join(",")}`
  const enabled = canEditRoomTools && pending?.key === toolsKey ? pending.tools : toolView.enabled

  const toggleTool = (row: ApprovalToolRow) => {
    if (!row.toolName || relay.adminAccess === "required") return
    if (canEditRoomTools) {
      if (saving) return
      const name = row.toolName
      const next = toggledToolSet(enabled, name, !enabled.includes(name))
      setPending({ key: toolsKey, tools: next })
      setSaving(row.id)
      relay.runCommand("set_active_tools", { tools: next }, roomKey).then(
        (data) => {
          setPending({ key: toolsKey, tools: toolsFromResponse(data, next) })
          setSaving(null)
        },
        (error: unknown) => {
          setPending(null)
          setSaving(null)
          act.notify(tpl`Save failed: ${commandErrorText(error)}`, "bad")
        },
      )
      return
    }
    if (!canEditDefaultTools) return
    const next = toggledToolSet(toolView.enabled, row.toolName, !row.enabled)
    void writer.save("defaultTools", defaultToolsPatch(next))
  }

  const defaultTrust = effectiveProjectTrustOf(settingsDoc.data, writer.applied)
  const defaultTrustLabel = APPROVAL_TRUST_OPTIONS.find((option) => option.value === defaultTrust)?.label ?? t("Unknown")
  const writeHint = readOnlyHintOf(settingsDoc, writer)
  const trustWriteDisabled = !writer.canWrite || settingsDoc.phase !== "ready" || writer.saving !== null
  const trustNote = tpl`Current project: ${APPROVAL_TRUST_STATE_LABELS[trust]} · New project default policy: ${defaultTrustLabel}`

  return (
    <div className="settings-page" data-settings-page="approval">
      <SettingsPageTitle title={t("Approval & execution")} />
      <SessionPolicy />

      {/* ● Default project trust policy (writes defaultProjectTrust); current project state remains read-only */}
      <ApprovalGroup label={t("Project trust")} tooltip={APPROVAL_TRUST_NOTE} note={trustNote}>
        <ChoiceGroup
          label={t("Project trust")}
          value={defaultTrust ?? ""}
          options={APPROVAL_TRUST_OPTIONS}
          disabled={trustWriteDisabled}
          onChange={(value) => {
            void writer.save("defaultProjectTrust", defaultProjectTrustPatch(value))
          }}
        />
      </ApprovalGroup>
      <SettingsWriteNote feedback={writer.feedback} fallback={writeHint} />

      {/* ● Available tools: edits current session when open, otherwise device default defaultTools */}
      <ApprovalGroup
        label={t("Available tools")}
        tooltip={
          canEditRoomTools
            ? APPROVAL_TOOLS_NOTE
            : canEditDefaultTools
              ? t("No session is currently open. The toggle will update the device's default available tools (defaultTools); it only applies to new sessions.")
              : APPROVAL_TOOLS_NOTE
        }
      >
        {toolView.rows.map((row) => {
          const on = canEditRoomTools ? row.toolName !== null && enabled.includes(row.toolName) : row.enabled
          const lock = canEditRoomTools
            ? relay.adminAccess === "required" || saving !== null || !row.available
            : !canEditDefaultTools || !row.available
          const scopeLabel = canEditRoomTools ? t("Current session") : t("Default for new sessions")
          return (
            <SettingsRow
              key={row.id}
              title={<ToolTitle row={row} />}
              description={canEditRoomTools && !row.available ? t("This tool is not registered on this device") : undefined}
            >
              <SettingsSwitch
                label={tpl`${row.label} (${scopeLabel})`}
                checked={on}
                disabled={lock}
                onChange={() => toggleTool(row)}
              />
            </SettingsRow>
          )
        })}
      </ApprovalGroup>
      {canEditRoomTools || canEditDefaultTools ? null : <SettingsNote>{APPROVAL_TOOLS_EMPTY_HINT}</SettingsNote>}
    </div>
  )
}
