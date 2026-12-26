/**
 * Mobile Settings - Approval & Execution (compact mobile layout).
 *
 *   (*) When to ask / scope / high-risk unlock / allowlist: synced live to current session (set_approval_policy);
 *   (*) Project trust default: writes defaultProjectTrust via profile.update; current project trust read via get_state;
 *   (*) Available tools: real `get_active_tools` / `get_all_tools` -> `set_active_tools`,
 *       scoped to current session (same bridge as ToolsDialog); writes device defaultTools when no session is open.
 *       Shows empty state / "Available after connecting to a host" when tool list cannot be read.
 */
import { useMemo, useState } from "react"
import { X } from "lucide-react"
import { commandsReady, usePrefsWriter, useSettingsPrefs } from "@/pi/containers/cShared"
import { toolRowsOf } from "@/pi/model/dialogsData"
import { switchDisplayStateOf } from "@/pi/model/switchSync"
import { useSettings } from "../../SettingsContext.tsx"
import { hostCommandsReady, useHostCommand } from "../data.ts"
import {
  APPROVAL_TOOLS_NOTE,
  APPROVAL_TRUST_NOTE,
  approvalAskModeOf,
  approvalDefaultToolRowsOf,
  toggledToolSet,
  validateAllowlistCommand,
} from "../../pages/approvalData.ts"
import {
  defaultProjectTrustPatch,
  defaultToolsPatch,
  effectiveProjectTrustOf,
  effectiveSettingsArrayOf,
} from "../../pages/settingsWrite.ts"
import { readOnlyHintOf, useSettingsDocument, useSettingsWriter } from "../../pages/settingsWriteHooks.ts"
import { MobileSettingsWriteNote } from "../../pages/settingsWriteFeedback.tsx"
import {
  MobileActionRow,
  MobileEmpty,
  MobileGroup,
  MobileNote,
  MobileOptionList,
  MobilePageBody,
  MobileRow,
  MobileSwitch,
} from "../atoms.tsx"
import { t, tpl } from "../../../../i18n/index.ts"

const ASK_OPTIONS = [
  { value: "ask", title: t("Ask every time"), description: t("Ask for confirmation before commands and tool calls") },
  { value: "allowlist", title: t("Auto-approve allowlisted commands"), description: t("Run allowlisted commands directly; ask about all others") },
  { value: "never", title: t("Never ask"), description: t("Run everything directly. High risk; only recommended in trusted environments") },
] as const

const TRUST_OPTIONS = [
  { value: "ask", title: t("Ask before opening a new project") },
  { value: "always", title: t("Always trust") },
  { value: "never", title: t("Never trust") },
] as const

const SCOPE_OPTIONS = [
  { value: "read-only", title: t("Read-only"), description: t("Can read but not make changes") },
  { value: "workspace", title: t("Can edit within workspace"), description: t("Can edit files in the current workspace") },
  { value: "full", title: t("Full access"), description: t("Can edit any file on the device · unlock below first") },
] as const

/** Common built-in pi tools -> localized display labels; unknown tools shown verbatim. */
const TOOL_LABEL: Record<string, string> = {
  read: t("Read file"),
  bash: t("Run command"),
  edit: t("Edit file"),
  write: t("Write file"),
  grep: t("Search files"),
  ls: t("File list"),
  find: t("Find files"),
  codemode: t("Script tool codemode"),
  tool_search: t("Tool search"),
}

export function ApprovalPage() {
  const { p, prefs, act } = useSettings()
  const { relay } = p
  const ready = hostCommandsReady(relay)
  const roomReady = commandsReady(relay) && relay.browserOnline
  const settingsDoc = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay, settingsDoc)
  const conversation = useSettingsPrefs(p)
  const writeConversation = usePrefsWriter(p)
  const switchesPending = relay.switchSyncView.mode === "pending" && Boolean(relay.roomId)
  const identityRequired = switchDisplayStateOf(relay.switchSyncView, relay.viewerIdentity) === "identity-required"
  const activeQuery = useHostCommand(relay, "get_active_tools", roomReady, relay.roomId)
  const allQuery = useHostCommand(relay, "get_all_tools", roomReady, relay.roomId)
  const stateQuery = useHostCommand(relay, "get_state", roomReady, relay.roomId)
  const state = stateQuery.data && typeof stateQuery.data === "object" ? (stateQuery.data as Record<string, unknown>) : {}
  const view = toolRowsOf(activeQuery.data, allQuery.phase === "ready" ? allQuery.data : null)
  const [picked, setPicked] = useState<string[] | null>(null)
  const [saving, setSaving] = useState(false)
  const [addingCommand, setAddingCommand] = useState(false)
  const [newCommand, setNewCommand] = useState("")
  const [commandError, setCommandError] = useState<string | null>(null)

  const defaultTools = useMemo(
    () => effectiveSettingsArrayOf(settingsDoc.data, writer.applied, "defaultTools"),
    [settingsDoc.data, writer.applied],
  )
  const defaultToolView = useMemo(() => approvalDefaultToolRowsOf(defaultTools), [defaultTools])

  const hostRows = view.rows
  const rows = hostRows.map((row) => row.name)
  const selected = picked ?? view.enabled
  const live = hostRows.length > 0 && roomReady
  const defaultWritable = !live && writer.canWrite && settingsDoc.phase === "ready" && writer.saving === null
  const projectTrusted = typeof state.projectTrusted === "boolean" ? state.projectTrusted : null
  const defaultTrust = effectiveProjectTrustOf(settingsDoc.data, writer.applied)
  const defaultTrustLabel = TRUST_OPTIONS.find((option) => option.value === defaultTrust)?.title ?? t("Unknown")
  const writeHint = readOnlyHintOf(settingsDoc, writer)
  const trustWriteDisabled = !writer.canWrite || settingsDoc.phase !== "ready" || writer.saving !== null
  const toolsEmpty = !ready
    ? t("Available tools will appear after connecting to a host")
    : activeQuery.phase === "loading" || allQuery.phase === "loading"
      ? t("Loading available tools…")
      : activeQuery.phase === "error" || allQuery.phase === "error"
        ? t("Failed to load available tools. You can reopen Settings later")
        : t("No tools are currently available")

  const askMode = approvalAskModeOf(conversation.approvalGate, prefs.approvalUseAllowlist)
  const askSwitchDisabled = switchesPending || identityRequired
  const askOptions = useMemo(
    () =>
      ASK_OPTIONS.map((option) => ({
        ...option,
        disabled: option.value === "never" && !prefs.approvalUnlockHighRisk,
      })),
    [prefs.approvalUnlockHighRisk],
  )
  const effectiveScope = prefs.approvalScope === "full" && !prefs.approvalUnlockHighRisk ? "workspace" : prefs.approvalScope
  const scopeOptions = useMemo(
    () =>
      SCOPE_OPTIONS.map((option) => ({
        ...option,
        disabled: option.value === "full" && !prefs.approvalUnlockHighRisk,
      })),
    [prefs.approvalUnlockHighRisk],
  )

  const handleAskChange = (value: "ask" | "allowlist" | "never") => {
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

  const toggle = (name: string) => {
    if (!live || saving) return
    const next = selected.includes(name) ? selected.filter((item) => item !== name) : [...selected, name]
    setPicked(next)
    setSaving(true)
    relay.runCommand("set_active_tools", { tools: next }).then(
      (data) => {
        setSaving(false)
        const confirmed = (data as { tools?: unknown } | null)?.tools
        if (Array.isArray(confirmed)) setPicked(confirmed.filter((item): item is string => typeof item === "string"))
        act.notify(next.length ? tpl`${next.length} tools enabled for the current session` : t("Tools cleared for the current session"))
      },
      (error: unknown) => {
        setSaving(false)
        setPicked(selected)
        act.notify(tpl`Failed to save tools: ${error instanceof Error ? error.message : t("Unknown error")}`, "bad")
      },
    )
  }

  return (
    <MobilePageBody page="approval">
      <MobileGroup
        label={t("When to ask")}
        tooltip={t("Controls the approval policy for tool calls in the current session in real time. To switch to “Never ask,” first enable the high-risk unlock below.")}
        footnote={
          identityRequired
            ? t("Enable browser identity in “Devices” before you can remotely toggle the approval gate.")
            : switchesPending
              ? t("Syncing the current session’s approval gate status with the device…")
              : undefined
        }
      >
        <MobileOptionList
          label={t("When to ask")}
          value={askMode}
          options={askOptions}
          disabled={askSwitchDisabled}
          onChange={handleAskChange}
        />
      </MobileGroup>

      <MobileGroup
        label={t("Project trust")}
        tooltip={APPROVAL_TRUST_NOTE}
        footnote={
          projectTrusted === null
            ? tpl`Default policy for new projects: ${defaultTrustLabel}`
            : tpl`Current project: ${projectTrusted ? t("Trusted") : t("Untrusted")} · Default: ${defaultTrustLabel}`
        }
      >
        <MobileOptionList
          label={t("Project trust")}
          value={defaultTrust}
          options={TRUST_OPTIONS}
          disabled={trustWriteDisabled}
          onChange={(value) => {
            void writer.save("defaultProjectTrust", defaultProjectTrustPatch(value))
          }}
        />
      </MobileGroup>
      <MobileSettingsWriteNote feedback={writer.feedback} fallback={writeHint} />

      <MobileGroup
        label={t("What can it access?")}
        tooltip={t("Restrict which files the current session can read and write. To switch to “Full access,” first enable the high-risk unlock below.")}
      >
        <MobileOptionList
          label={t("Activity range")}
          value={effectiveScope}
          options={scopeOptions}
          onChange={(value) => {
            if (value === "read-only" || value === "workspace" || (value === "full" && prefs.approvalUnlockHighRisk)) {
              act.setPref("approvalScope", value)
            }
          }}
        />
      </MobileGroup>

      <MobileGroup label={t("High-risk unlock")}>
        <MobileRow
          title={t("Allow “Full Access” and “Never Ask”")}
          tooltip={t("Accidental-tap safety lock: Enable this to allow selecting the high-risk “Full Access” or “Never Ask” options above.")}
        >
          <MobileSwitch label={t("High-risk unlock")} checked={prefs.approvalUnlockHighRisk} onChange={handleUnlockChange} />
        </MobileRow>
      </MobileGroup>

      <MobileGroup
        label={t("Auto-approve command list")}
        tooltip={t("When “Auto-approve commands on the list” is selected above, matching commands are allowed directly; only single commands or wildcard prefixes are supported. Pipes and command chaining are prohibited.")}
      >
        {prefs.approvalAllowlist.length === 0 ? (
          <MobileRow title={t("No auto-approve commands added yet")} description={t("Only takes effect when “Auto-approve commands on the list” is selected above")} />
        ) : (
          prefs.approvalAllowlist.map((command) => (
            <MobileRow key={command} title={command}>
              <button
                type="button"
                className="sm-inline-btn"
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
            </MobileRow>
          ))
        )}
        {addingCommand ? (
          <MobileRow
            title={t("Add command")}
            description={commandError ?? t("Enter a command prefix or wildcard pattern, such as git status or npm run *")}
          >
            <span className="sm-inline-controls">
              <input
                type="text"
                className="settings-modal-input"
                style={{ width: 150 }}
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
                placeholder="git status"
                aria-label={t("Add auto-approve command")}
              />
              <button type="button" className="sm-inline-btn" onClick={submitAddCommand}>{t("Add")}</button>
              <button
                type="button"
                className="sm-inline-btn"
                onClick={() => {
                  setAddingCommand(false)
                  setNewCommand("")
                  setCommandError(null)
                }}
              >{t("Close")}</button>
            </span>
          </MobileRow>
        ) : (
          <MobileActionRow
            title={t("Add command")}
            onClick={() => {
              setAddingCommand(true)
              setCommandError(null)
            }}
          />
        )}
      </MobileGroup>

      <MobileGroup
        label={t("Available tools")}
        tooltip={
          live
            ? APPROVAL_TOOLS_NOTE
            : defaultWritable
              ? t("No session is currently open. This setting will be applied to the tools available by default in new sessions (defaultTools).")
              : APPROVAL_TOOLS_NOTE
        }
      >
        {live ? (
          rows.map((name) => (
            <MobileRow key={name} title={TOOL_LABEL[name] ?? name} status="existing">
              <MobileSwitch
                label={tpl`${TOOL_LABEL[name] ?? name} (current session)`}
                checked={selected.includes(name)}
                disabled={!live || saving}
                onChange={() => toggle(name)}
              />
            </MobileRow>
          ))
        ) : defaultWritable ? (
          defaultToolView.rows.map((row) => (
            <MobileRow key={row.id} title={row.label} status="existing">
              <MobileSwitch
                label={tpl`${row.label} (new session default)`}
                checked={row.enabled}
                disabled={!defaultWritable}
                onChange={() => {
                  if (!row.toolName) return
                  const next = toggledToolSet(defaultToolView.enabled, row.toolName, !row.enabled)
                  void writer.save("defaultTools", defaultToolsPatch(next))
                }}
              />
            </MobileRow>
          ))
        ) : (
          <MobileEmpty title={t("Available tools")} body={toolsEmpty} />
        )}
      </MobileGroup>

      {activeQuery.phase === "error" && activeQuery.error ? <MobileNote>{t("Failed to read tools:")}{activeQuery.error}</MobileNote> : null}
    </MobilePageBody>
  )
}
