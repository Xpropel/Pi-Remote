/**
 * Settings > Approval & Execution (design book section 5, v3 final).
 *
 * Implementation status:
 *   ● When to ask / Scope / High-risk unlock / Exempt commands: synced live to current session (set_approval_policy);
 *   ● Default project trust: writes defaultProjectTrust via profile.update (ask first / always trust / never trust);
 *     current project trust status reads get_state.projectTrusted and renders separately;
 *   ● Available tools: reads get_active_tools + get_all_tools, writes set_active_tools immediately on change,
 *     **scoped to current session**; edits device default defaultTools when no session is open.
 */
import { useMemo, useState, type ReactNode } from "react"
import { X } from "lucide-react"
import { commandErrorText, commandsReady, usePrefsWriter, useRelayCommand, useSettingsPrefs } from "@/pi/containers/cShared"
import { switchDisplayStateOf } from "@/pi/model/switchSync"
import { useSettings } from "../SettingsContext"
import { settingsItemInert } from "../types"
import {
  APPROVAL_ASK_OPTIONS,
  APPROVAL_SCOPE_OPTIONS,
  APPROVAL_TOOLS_EMPTY_HINT,
  APPROVAL_TOOLS_NOTE,
  APPROVAL_TRUST_NOTE,
  APPROVAL_TRUST_OPTIONS,
  APPROVAL_TRUST_STATE_LABELS,
  APPROVAL_UNLOCK_LABEL,
  approvalAskModeOf,
  approvalDefaultToolRowsOf,
  approvalToolRowsOf,
  projectTrustOf,
  toggledToolSet,
  toolsFromResponse,
  validateAllowlistCommand,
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
  SettingsActionRow,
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
  const { p, prefs, act } = useSettings()
  const { relay } = p
  const ready = commandsReady(relay) && relay.browserOnline
  const roomKey = relay.roomId ?? ""
  const settingsDoc = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay, settingsDoc)
  const conversation = useSettingsPrefs(p)
  const writeConversation = usePrefsWriter(p)
  const switchesPending = relay.switchSyncView.mode === "pending" && Boolean(relay.roomId)
  const identityRequired = switchDisplayStateOf(relay.switchSyncView, relay.viewerIdentity) === "identity-required"
  const activeQuery = useRelayCommand(relay.runCommand, ready ? "get_active_tools" : null, undefined, roomKey)
  const allQuery = useRelayCommand(relay.runCommand, ready ? "get_all_tools" : null, undefined, roomKey)
  const stateQuery = useRelayCommand(relay.runCommand, ready ? "get_state" : null, undefined, roomKey)

  const defaultTools = useMemo(
    () => effectiveSettingsArrayOf(settingsDoc.data, writer.applied, "defaultTools"),
    [settingsDoc.data, writer.applied],
  )
  const registryReady = allQuery.phase === "ready"
  const canEditRoomTools = ready && activeQuery.phase === "ready" && registryReady
  const canEditDefaultTools = !canEditRoomTools && writer.canWrite && settingsDoc.phase === "ready" && writer.saving === null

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
  const [addingCommand, setAddingCommand] = useState(false)
  const [newCommand, setNewCommand] = useState("")
  const [commandError, setCommandError] = useState<string | null>(null)
  const toolsKey = `${roomKey}|${toolView.enabled.join(",")}`
  const enabled = canEditRoomTools && pending?.key === toolsKey ? pending.tools : toolView.enabled

  const askMode = approvalAskModeOf(conversation.approvalGate, prefs.approvalUseAllowlist)
  const askSwitchDisabled = switchesPending || identityRequired
  const askOptions = useMemo(
    () =>
      APPROVAL_ASK_OPTIONS.map((option) => ({
        ...option,
        disabled: option.value === "never" && !prefs.approvalUnlockHighRisk,
      })),
    [prefs.approvalUnlockHighRisk],
  )
  const effectiveScope = prefs.approvalScope === "full" && !prefs.approvalUnlockHighRisk ? "workspace" : prefs.approvalScope
  const scopeOptions = useMemo(
    () =>
      APPROVAL_SCOPE_OPTIONS.map((option) => ({
        ...option,
        disabled: option.value === "full" && !prefs.approvalUnlockHighRisk,
      })),
    [prefs.approvalUnlockHighRisk],
  )

  const handleAskChange = (value: string) => {
    if (askSwitchDisabled) return
    if (value === "ask") {
      act.setPref("approvalUseAllowlist", false)
      if (!conversation.approvalGate) writeConversation({ approvalGate: true })
    } else if (value === "allowlist") {
      act.setPref("approvalUseAllowlist", true)
      if (!conversation.approvalGate) writeConversation({ approvalGate: true })
    } else if (value === "never") {
      if (!prefs.approvalUnlockHighRisk) return
      act.setPref("approvalUseAllowlist", false)
      if (conversation.approvalGate) writeConversation({ approvalGate: false })
    }
  }

  const handleUnlockChange = (checked: boolean) => {
    act.setPref("approvalUnlockHighRisk", checked)
    if (!checked) {
      if (prefs.approvalScope === "full") act.setPref("approvalScope", "workspace")
      if (!conversation.approvalGate && !askSwitchDisabled) writeConversation({ approvalGate: true })
    }
  }

  const submitAddCommand = () => {
    const checked = validateAllowlistCommand(newCommand)
    if (!checked.ok) {
      setCommandError(checked.error)
      return
    }
    if (!prefs.approvalAllowlist.includes(checked.value)) {
      act.setPref("approvalAllowlist", [...prefs.approvalAllowlist, checked.value])
    }
    setNewCommand("")
    setCommandError(null)
    setAddingCommand(false)
  }

  const toggleTool = (row: ApprovalToolRow) => {
    if (!row.toolName) return
    if (canEditRoomTools) {
      if (saving) return
      const name = row.toolName
      const next = toggledToolSet(enabled, name, !enabled.includes(name))
      setPending({ key: toolsKey, tools: next })
      setSaving(row.id)
      relay.runCommand("set_active_tools", { tools: next }).then(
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
  const askNote = identityRequired
    ? t("Enable browser identity in “Devices” before you can remotely toggle the approval gate.")
    : switchesPending
      ? t("Syncing the current session’s approval gate status with the device…")
      : undefined

  return (
    <div className="settings-page" data-settings-page="approval">
      <SettingsPageTitle
        title={t("Approval & execution")}
        tooltip={t("Enforce execution boundaries through the extended tool_call permission gate and project trust; when to ask, scope, and the approval-free list stay in sync with the current session in real time.")}
      />

      {/* ● When to ask (live-synced with approval gate toggle + exempt list flag) */}
      <ApprovalGroup
        label={t("When to ask")}
        tooltip={t("Controls the approval policy for tool calls in the current session in real time. To switch to “Never ask,” first enable the high-risk unlock below.")}
        first
        note={askNote}
      >
        <ChoiceGroup
          label={t("When to ask")}
          value={askMode}
          options={askOptions}
          disabled={askSwitchDisabled}
          onChange={handleAskChange}
        />
      </ApprovalGroup>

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

      {/* ● Activity scope live-synced with set_approval_policy */}
      <ApprovalGroup
        label={t("What can it access?")}
        tooltip={t("Restrict which files the current session can read and write. To switch to “Full access,” first enable the high-risk unlock below.")}
      >
        <ChoiceGroup
          label={t("What can it access?")}
          value={effectiveScope}
          options={scopeOptions}
          onChange={(value) => {
            if (value === "read-only" || value === "workspace" || (value === "full" && prefs.approvalUnlockHighRisk)) {
              act.setPref("approvalScope", value)
            }
          }}
        />
      </ApprovalGroup>

      {/* ● High-risk unlock */}
      <ApprovalGroup label={t("High-risk unlock")}>
        <SettingsRow
          title={APPROVAL_UNLOCK_LABEL}
          tooltip={t("Accidental-tap safety lock: Enable this to allow selecting the high-risk “Full Access” or “Never Ask” options above.")}
        >
          <SettingsSwitch
            label={APPROVAL_UNLOCK_LABEL}
            checked={prefs.approvalUnlockHighRisk}
            onChange={handleUnlockChange}
          />
        </SettingsRow>
      </ApprovalGroup>

      {/* ● Exempt commands list */}
      <ApprovalGroup
        label={t("Auto-approve command list")}
        tooltip={t("When “Auto-approve commands on the list” is selected above, matching commands are allowed directly; only single commands or wildcard prefixes are supported. Pipes and command chaining are prohibited.")}
      >
        {prefs.approvalAllowlist.length === 0 ? (
          <SettingsRow title={t("No auto-approve commands added yet")} description={t("Only takes effect when “Auto-approve commands on the list” is selected above")} />
        ) : (
          prefs.approvalAllowlist.map((command) => (
            <SettingsRow key={command} title={<span className="settings-mono">{command}</span>}>
              <button
                type="button"
                className="settings-inline-btn"
                aria-label={tpl`Remove ${command}`}
                onClick={() =>
                  act.setPref(
                    "approvalAllowlist",
                    prefs.approvalAllowlist.filter((item) => item !== command),
                  )
                }
              >
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </button>
            </SettingsRow>
          ))
        )}
        {addingCommand ? (
          <div className="settings-row settings-row--stack">
            <div style={{ display: "flex", alignItems: "center", gap: 8, width: "100%" }}>
              <input
                type="text"
                className="settings-modal-input settings-mono"
                style={{ flex: 1, minWidth: 0 }}
                value={newCommand}
                onChange={(event) => {
                  setNewCommand(event.target.value)
                  setCommandError(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault()
                    submitAddCommand()
                  }
                }}
                placeholder={t("For example, git status or npm run test")}
                aria-label={t("Add auto-approve command")}
                autoFocus
              />
              <button type="button" className="settings-inline-btn" onClick={submitAddCommand}>{t("Add")}</button>
              <button
                type="button"
                className="settings-inline-btn"
                onClick={() => {
                  setAddingCommand(false)
                  setNewCommand("")
                  setCommandError(null)
                }}
              >{t("Close")}</button>
            </div>
            {commandError ? <p className="settings-row-description">{commandError}</p> : null}
          </div>
        ) : (
          <SettingsActionRow
            title={t("Add command")}
            onClick={() => {
              setAddingCommand(true)
              setCommandError(null)
            }}
          />
        )}
      </ApprovalGroup>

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
            ? saving !== null || !row.available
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
