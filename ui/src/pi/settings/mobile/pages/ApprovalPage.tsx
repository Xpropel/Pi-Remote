/**
 * Mobile Settings - Approval & Execution (compact mobile layout).
 *
 *   Session policy is read from Pi and changed only on explicit save.
 *   (*) Project trust default: writes defaultProjectTrust via profile.update; current project trust read via get_state;
 *   (*) Available tools: real `get_active_tools` / `get_all_tools` -> `set_active_tools`,
 *       scoped to current session (same bridge as ToolsDialog); writes device defaultTools when no session is open.
 *       Shows empty state / "Available after connecting to a host" when tool list cannot be read.
 */
import { useMemo, useState } from "react"
import { commandsReady } from "@/pi/containers/cShared"
import { toolRowsOf } from "@/pi/model/dialogsData"
import { SessionPolicy } from "../../pages/SessionPolicy"
import { useSettings } from "../../SettingsContext.tsx"
import { hostCommandsReady, useHostCommand } from "../data.ts"
import {
  APPROVAL_TOOLS_NOTE,
  APPROVAL_TRUST_NOTE,
  approvalDefaultToolRowsOf,
  toggledToolSet,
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
  MobileEmpty,
  MobileGroup,
  MobileNote,
  MobileOptionList,
  MobilePageBody,
  MobileRow,
  MobileSwitch,
} from "../atoms.tsx"
import { t, tpl } from "../../../../i18n/index.ts"

const TRUST_OPTIONS = [
  { value: "ask", title: t("Ask before opening a new project") },
  { value: "always", title: t("Always trust") },
  { value: "never", title: t("Never trust") },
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
  const { p, act } = useSettings()
  const { relay } = p
  const ready = hostCommandsReady(relay)
  const roomReady = commandsReady(relay) && relay.browserOnline
  const settingsDoc = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay, settingsDoc)
  const activeQuery = useHostCommand(relay, "get_active_tools", roomReady, relay.roomId)
  const allQuery = useHostCommand(relay, "get_all_tools", roomReady, relay.roomId)
  const stateQuery = useHostCommand(relay, "get_state", roomReady, relay.roomId)
  const state = stateQuery.data && typeof stateQuery.data === "object" ? (stateQuery.data as Record<string, unknown>) : {}
  const view = toolRowsOf(activeQuery.data, allQuery.phase === "ready" ? allQuery.data : null)
  const [picked, setPicked] = useState<string[] | null>(null)
  const [saving, setSaving] = useState(false)
  const defaultTools = useMemo(
    () => effectiveSettingsArrayOf(settingsDoc.data, writer.applied, "defaultTools"),
    [settingsDoc.data, writer.applied],
  )
  const defaultToolView = useMemo(() => approvalDefaultToolRowsOf(defaultTools), [defaultTools])

  const hostRows = view.rows
  const rows = hostRows.map((row) => row.name)
  const selected = picked ?? view.enabled
  const live = hostRows.length > 0 && roomReady
  const defaultWritable = !relay.roomId && writer.canWrite && settingsDoc.phase === "ready" && writer.saving === null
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

  const toggle = (name: string) => {
    if (!live || saving || relay.adminAccess === "required") return
    const next = selected.includes(name) ? selected.filter((item) => item !== name) : [...selected, name]
    setPicked(next)
    setSaving(true)
    relay.runCommand("set_active_tools", { tools: next }, relay.roomId).then(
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
      <SessionPolicy />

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
                disabled={!live || saving || relay.adminAccess === "required"}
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
