/**
 * Settings > Extensions.
 *
 *   ● MCP list, connection status, tool exposure level: read via get_mcp_servers, written to device mcp.json via
 *     toggle_mcp_server / upsert_mcp_server / delete_mcp_server;
 *   ● Skills / prompt templates list and "manual only" badges: rendered from get_commands;
 *   ● Skill slash-commands master toggle: writes enableSkillCommands via settings_set;
 *   ◐ Per-skill toggles, template toggles, extension toggles, add skill / template / extension / package: remain read-only.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { commandErrorText } from "@/pi/containers/cShared"
import { useSettings } from "../SettingsContext"
import type { SettingsItemStatus } from "../types"
import {
  ExtensionResourceModal,
  McpServerModal,
  SettingsActionRow,
  SettingsHoverTitle,
  SettingsPageTitle,
  SettingsRow,
  SettingsStatusBadge,
  SettingsStatusDot,
  SettingsSwitch,
  type McpConfigServer,
  type UpsertMcpServerPayload,
} from "../ui"
import {
  BUILTIN_EXTENSION_SPECS,
  addPackageEntry,
  addResourceEntry,
  customResourceRowsOf,
  hostCommandsOf,
  isResourceEnabled,
  mcpServersOf,
  mcpStatusTextOf,
  mcpToneOf,
  packageRowsOf,
  promptDisplayNameOf,
  promptsOf,
  removePackageEntry,
  removeResourceEntry,
  skillDisplayNameOf,
  skillsOf,
  togglePackageEntry,
  toggleResourceEntry,
  type ExtensionResourceKind,
} from "./extensionsLogic"
import {
  SETTINGS_RESTART_APPLIED_TEXT,
  SETTINGS_WRITE_OK_TEXT,
  effectiveRawPackagesOf,
  effectiveSettingsArrayOf,
  effectiveSettingsBoolOf,
  extensionsPatch,
  packagesPatch,
  promptsPatch,
  settingsCommandsReady,
  settingsRunCommand,
  skillCommandsPatch,
  skillsPatch,
} from "./settingsWrite.ts"
import {
  readOnlyHintOf,
  useSettingsCommand,
  useSettingsDocument,
  useSettingsWriter,
  type SettingsWriteFeedback,
} from "./settingsWriteHooks.ts"
import { SettingsWriteNote } from "./settingsWriteFeedback.tsx"
import { useSettingsPiRestart } from "./useSettingsPiRestart.tsx"
import "./extensions.css"
import { t, tpl } from "../../../i18n/index.ts"

/** When all rows share one status, show the badge on the section title rather than repeating it on every row (matches Approval page). */
function StatusGroup({
  label,
  tooltip,
  status,
  first = false,
  children,
}: {
  label: string
  tooltip?: string
  status?: SettingsItemStatus
  first?: boolean
  children: ReactNode
}) {
  return (
    <section className={first ? "settings-group settings-group--first" : "settings-group"}>
      <h2 className="settings-group-label settings-ext-group-label">
        <SettingsHoverTitle tooltip={tooltip}>{label}</SettingsHoverTitle>
        <SettingsStatusBadge status={status} />
      </h2>
      <div className="settings-card">{children}</div>
    </section>
  )
}

function EmptyRow({ children }: { children: ReactNode }) {
  return (
    <div className="settings-row settings-row--note">
      <span className="settings-ext-note">{children}</span>
    </div>
  )
}

export function ExtensionsPage() {
  const { p, act } = useSettings()
  const { relay } = p
  const ready = settingsCommandsReady(relay) && relay.browserOnline
  const targetKey = `${relay.selectedDeviceId ?? ""}:${relay.roomId ?? ""}`
  const settingsDoc = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay)
  const restart = useSettingsPiRestart(relay, act.notify)
  const commands = useSettingsCommand(relay, "get_commands", ready, targetKey)
  const mcp = useSettingsCommand(relay, "get_mcp_servers", ready, targetKey)

  const [mcpFeedback, setMcpFeedback] = useState<SettingsWriteFeedback | null>(null)
  const [togglingMcp, setTogglingMcp] = useState<string | null>(null)
  const [mcpModal, setMcpModal] = useState<{ open: boolean; initial: McpConfigServer | null }>({
    open: false,
    initial: null,
  })
  const [resourceModal, setResourceModal] = useState<ExtensionResourceKind | null>(null)

  useEffect(() => {
    if (restart.phase === "succeeded") {
      setMcpFeedback((prev) =>
        prev && prev.text === SETTINGS_WRITE_OK_TEXT
          ? { id: prev.id, tone: "ok", text: SETTINGS_RESTART_APPLIED_TEXT }
          : prev,
      )
    }
  }, [restart.phase])

  const commandList = useMemo(() => hostCommandsOf(commands.data), [commands.data])
  const skills = useMemo(() => skillsOf(commandList), [commandList])
  const prompts = useMemo(() => promptsOf(commandList), [commandList])
  const mcpServers = useMemo(() => mcpServersOf(mcp.data), [mcp.data])
  const skillCommandsEnabled = effectiveSettingsBoolOf(settingsDoc.data, writer.applied, "enableSkillCommands")
  const skillsConfig = useMemo(
    () => effectiveSettingsArrayOf(settingsDoc.data, writer.applied, "skills"),
    [settingsDoc.data, writer.applied],
  )
  const promptsConfig = useMemo(
    () => effectiveSettingsArrayOf(settingsDoc.data, writer.applied, "prompts"),
    [settingsDoc.data, writer.applied],
  )
  const extensionsConfig = useMemo(
    () => effectiveSettingsArrayOf(settingsDoc.data, writer.applied, "extensions"),
    [settingsDoc.data, writer.applied],
  )
  const packagesConfig = useMemo(
    () => effectiveRawPackagesOf(settingsDoc.data, writer.applied),
    [settingsDoc.data, writer.applied],
  )
  const customSkills = useMemo(
    () =>
      customResourceRowsOf(
        skillsConfig,
        skills.flatMap((s) => (s.sourcePath ? [s.sourcePath, s.name, skillDisplayNameOf(s.name)] : [s.name, skillDisplayNameOf(s.name)])),
      ),
    [skillsConfig, skills],
  )
  const customPrompts = useMemo(
    () =>
      customResourceRowsOf(
        promptsConfig,
        prompts.flatMap((p) => {
          const clean = p.name.replace(/^\/+/, "")
          return p.sourcePath ? [p.sourcePath, clean] : [clean]
        }),
      ),
    [promptsConfig, prompts],
  )
  const customExtensions = useMemo(
    () => customResourceRowsOf(extensionsConfig, ["pi-remote", "remote"]),
    [extensionsConfig],
  )
  const packageRows = useMemo(() => packageRowsOf(packagesConfig), [packagesConfig])
  const writeHint = readOnlyHintOf(settingsDoc, writer)
  const writeDisabled = !writer.canWrite || settingsDoc.phase !== "ready" || writer.saving !== null

  const skillsEmpty = !ready
    ? t("Show skills list after connecting to host")
    : commands.phase === "loading"
      ? t("Reading skills list…")
      : commands.phase === "error"
        ? t("Failed to read skills list. You can reopen settings later.")
        : t("No skills found yet")
  const promptsEmpty = !ready
    ? t("Show prompt templates after connecting to host")
    : commands.phase === "loading"
      ? t("Reading prompt templates…")
      : commands.phase === "error"
        ? t("Failed to load prompt templates. Try reopening Settings later.")
        : t("No prompt templates found")
  const mcpEmpty = !ready
    ? t("MCP servers are shown after connecting to a host")
    : mcp.phase === "loading"
      ? t("Loading MCP servers…")
      : mcp.phase === "error"
        ? t("Failed to load the MCP manifest. Try reopening Settings later.")
        : t("No MCP servers configured")

  const markMcpSaved = () => {
    restart.resetFeedback()
    setMcpFeedback({
      id: "mcp",
      tone: "ok",
      text: SETTINGS_WRITE_OK_TEXT,
      hint: t("MCP configuration has been written to mcp.json. New tools and connection settings take effect immediately after restarting Pi."),
    })
  }

  const toggleMcp = (name: string, enabled: boolean) => {
    if (!ready || togglingMcp) return
    setTogglingMcp(name)
    void settingsRunCommand(relay, "toggle_mcp_server", { name, enabled }).then(
      () => {
        setTogglingMcp(null)
        mcp.reload()
        markMcpSaved()
        act.notify(t("MCP server “{1}” {0}", [enabled ? t("Enabled") : t("Disabled"), name]))
      },
      (error: unknown) => {
        setTogglingMcp(null)
        act.notify(tpl`Save failed: ${commandErrorText(error)}`, "bad")
      },
    )
  }

  const handleSaveMcp = async (payload: UpsertMcpServerPayload) => {
    try {
      await settingsRunCommand(relay, "upsert_mcp_server", payload)
      mcp.reload()
      markMcpSaved()
      act.notify(tpl`Saved MCP server “${payload.name}”`)
    } catch (error) {
      throw new Error(commandErrorText(error))
    }
  }

  const handleDeleteMcp = async (name: string) => {
    try {
      await settingsRunCommand(relay, "delete_mcp_server", { name })
      mcp.reload()
      markMcpSaved()
      act.notify(tpl`Deleted MCP server “${name}”`)
    } catch (error) {
      throw new Error(commandErrorText(error))
    }
  }

  const handleAddResource = async (kind: ExtensionResourceKind, source: string) => {
    let ok = false
    if (kind === "skill") {
      const next = addResourceEntry(skillsConfig, source)
      if (!next) return false
      ok = await writer.save("skills", skillsPatch(next))
    } else if (kind === "prompt") {
      const next = addResourceEntry(promptsConfig, source)
      if (!next) return false
      ok = await writer.save("prompts", promptsPatch(next))
    } else if (kind === "extension") {
      const next = addResourceEntry(extensionsConfig, source)
      if (!next) return false
      ok = await writer.save("extensions", extensionsPatch(next))
    } else if (kind === "package") {
      const next = addPackageEntry(packagesConfig, source)
      if (!next) return false
      ok = await writer.save("packages", packagesPatch(next))
    }
    if (!ok) throw new Error(t("Save failed. Check that the device is online and see the page message."))
    act.notify(tpl`Added “${source}”. Takes effect after restarting Pi.`)
    return true
  }

  return (
    <div className="settings-page settings-extensions" data-settings-page="extensions">
      <SettingsPageTitle title={t("Extensions")} />

      <StatusGroup label={t("Skills")} first>
        <SettingsRow
          title={t("Skill slash commands")}
          tooltip={t("Register skills as /skill:name commands; when disabled, you can still invoke them by typing them manually")}
        >
          <SettingsSwitch
            label={t("Skill slash commands")}
            checked={skillCommandsEnabled === true}
            disabled={writeDisabled || skillCommandsEnabled === null}
            onChange={(checked) => {
              void writer.save("enableSkillCommands", skillCommandsPatch(checked))
            }}
          />
        </SettingsRow>
        {skills.length === 0 && customSkills.length === 0 ? (
          <EmptyRow>{skillsEmpty}</EmptyRow>
        ) : (
          <>
            {skills.map((skill) => {
              const shortName = skillDisplayNameOf(skill.name)
              const target = skill.sourcePath || shortName
              const candidates = skill.sourcePath ? [skill.sourcePath, skill.name, shortName] : [skill.name, shortName]
              const enabled = isResourceEnabled(skillsConfig, candidates, true)
              return (
                <SettingsRow
                  key={`skill:${skill.name}`}
                  title={
                    <>
                      {shortName}
                      {skill.manualOnly ? <span className="settings-ext-tag">{t("Manual invocation only")}</span> : null}
                    </>
                  }
                  description={skill.description || undefined}
                >
                  <SettingsSwitch
                    label={shortName}
                    checked={enabled}
                    disabled={writeDisabled}
                    onChange={(checked) => {
                      const next = toggleResourceEntry(skillsConfig, target, checked, true, candidates)
                      void writer.save("skills", skillsPatch(next))
                    }}
                  />
                </SettingsRow>
              )
            })}
            {customSkills.map((row) => (
              <SettingsRow key={`skill-cfg:${row.target}`} title={<span className="settings-ext-mono">{row.target}</span>}>
                <span className="settings-ext-controls">
                  <button
                    type="button"
                    className="settings-inline-btn"
                    disabled={writeDisabled}
                    onClick={() => {
                      const next = removeResourceEntry(skillsConfig, row.target)
                      void writer.save("skills", skillsPatch(next))
                    }}
                  >{t("Remove")}</button>
                  <SettingsSwitch
                    label={row.target}
                    checked={row.enabled}
                    disabled={writeDisabled}
                    onChange={(checked) => {
                      const next = toggleResourceEntry(skillsConfig, row.target, checked, true, [row.target])
                      void writer.save("skills", skillsPatch(next))
                    }}
                  />
                </span>
              </SettingsRow>
            ))}
          </>
        )}
        <SettingsActionRow
          title={t("Add skill")}
          disabled={writeDisabled}
          onClick={() => setResourceModal("skill")}
        />
      </StatusGroup>
      <SettingsWriteNote feedback={writer.feedback} fallback={writeHint} />

      <StatusGroup label={t("MCP servers")} tooltip={t("Connect external tools and data sources via startup commands or service endpoints")}>
        {mcpServers.length === 0 ? (
          <EmptyRow>{mcpEmpty}</EmptyRow>
        ) : (
          mcpServers.map((server) => (
            <SettingsRow
              key={`mcp:${server.name}`}
              title={<span className="settings-ext-mono">{server.name}</span>}
              description={
                <span className="settings-ext-inline">
                  <SettingsStatusDot tone={mcpToneOf(server)} />
                  <span>{mcpStatusTextOf(server)}</span>
                </span>
              }
            >
              <span className="settings-ext-controls">
                <button
                  type="button"
                  className="settings-inline-btn"
                  disabled={!ready || togglingMcp !== null}
                  onClick={() => setMcpModal({ open: true, initial: server })}
                >{t("Edit")}</button>
                <SettingsSwitch
                  label={tpl`Enable ${server.name}`}
                  checked={server.enabled}
                  disabled={!ready || togglingMcp !== null}
                  onChange={(checked) => toggleMcp(server.name, checked)}
                />
              </span>
            </SettingsRow>
          ))
        )}
        <SettingsActionRow
          title={t("Add MCP server")}
          disabled={!ready || togglingMcp !== null}
          onClick={() => setMcpModal({ open: true, initial: null })}
        />
      </StatusGroup>
      <SettingsWriteNote feedback={mcpFeedback} />

      <StatusGroup label={t("Prompt templates")}>
        {prompts.length === 0 && customPrompts.length === 0 ? (
          <EmptyRow>{promptsEmpty}</EmptyRow>
        ) : (
          <>
            {prompts.map((prompt) => {
              const shortName = prompt.name.replace(/^\/+/, "")
              const target = prompt.sourcePath || shortName
              const candidates = prompt.sourcePath ? [prompt.sourcePath, shortName] : [shortName]
              const enabled = isResourceEnabled(promptsConfig, candidates, true)
              return (
                <SettingsRow
                  key={`prompt:${prompt.name}`}
                  title={<span className="settings-ext-mono">{promptDisplayNameOf(prompt.name)}</span>}
                  description={prompt.description || undefined}
                >
                  <SettingsSwitch
                    label={tpl`${promptDisplayNameOf(prompt.name)} enabled`}
                    checked={enabled}
                    disabled={writeDisabled}
                    onChange={(checked) => {
                      const next = toggleResourceEntry(promptsConfig, target, checked, true, candidates)
                      void writer.save("prompts", promptsPatch(next))
                    }}
                  />
                </SettingsRow>
              )
            })}
            {customPrompts.map((row) => (
              <SettingsRow key={`prompt-cfg:${row.target}`} title={<span className="settings-ext-mono">{row.target}</span>}>
                <span className="settings-ext-controls">
                  <button
                    type="button"
                    className="settings-inline-btn"
                    disabled={writeDisabled}
                    onClick={() => {
                      const next = removeResourceEntry(promptsConfig, row.target)
                      void writer.save("prompts", promptsPatch(next))
                    }}
                  >{t("Remove")}</button>
                  <SettingsSwitch
                    label={row.target}
                    checked={row.enabled}
                    disabled={writeDisabled}
                    onChange={(checked) => {
                      const next = toggleResourceEntry(promptsConfig, row.target, checked, true, [row.target])
                      void writer.save("prompts", promptsPatch(next))
                    }}
                  />
                </span>
              </SettingsRow>
            ))}
          </>
        )}
        <SettingsActionRow
          title={t("Add prompt")}
          disabled={writeDisabled}
          onClick={() => setResourceModal("prompt")}
        />
      </StatusGroup>

      <StatusGroup label={t("Extension core")} tooltip={t("Extensions have full system permissions. Only install them from trusted sources.")}>
        <SettingsRow title={t("pi-remote remote")}>
          <span className="settings-value">{t("Built-in · Running")}</span>
        </SettingsRow>
        {customExtensions.map((row) => (
          <SettingsRow key={`ext-cfg:${row.target}`} title={<span className="settings-ext-mono">{row.target}</span>}>
            <span className="settings-ext-controls">
              <button
                type="button"
                className="settings-inline-btn"
                disabled={writeDisabled}
                onClick={() => {
                  const next = removeResourceEntry(extensionsConfig, row.target)
                  void writer.save("extensions", extensionsPatch(next))
                }}
              >{t("Remove")}</button>
              <SettingsSwitch
                label={row.target}
                checked={row.enabled}
                disabled={writeDisabled}
                onChange={(checked) => {
                  const next = toggleResourceEntry(extensionsConfig, row.target, checked, true, [row.target])
                  void writer.save("extensions", extensionsPatch(next))
                }}
              />
            </span>
          </SettingsRow>
        ))}
        <div className="settings-row settings-row--subhead">
          <span className="settings-ext-subhead">{t("Built-in")}</span>
        </div>
        {BUILTIN_EXTENSION_SPECS.map((spec) => {
          const enabled = isResourceEnabled(extensionsConfig, [spec.target, spec.id], spec.defaultEnabled)
          return (
            <SettingsRow
              key={spec.id}
              title={
                <>
                  {spec.label}
                  <span className="settings-ext-tag">{t("Built-in")}</span>
                </>
              }
            >
              <SettingsSwitch
                label={spec.label}
                checked={enabled}
                disabled={writeDisabled}
                onChange={(checked) => {
                  const next = toggleResourceEntry(
                    extensionsConfig,
                    spec.target,
                    checked,
                    spec.defaultEnabled,
                    [spec.target, spec.id],
                  )
                  void writer.save("extensions", extensionsPatch(next))
                }}
              />
            </SettingsRow>
          )
        })}
        <SettingsActionRow
          title={t("Add extension")}
          disabled={writeDisabled}
          onClick={() => setResourceModal("extension")}
        />
      </StatusGroup>

      <StatusGroup label={t("Pi packages")} tooltip={t("Install extensions, skills, and templates as a package from npm, git, or a local folder")}>
        {packageRows.length === 0 ? (
          <EmptyRow>{t("No packages installed")}</EmptyRow>
        ) : (
          packageRows.map((pkg) => (
            <SettingsRow key={pkg.key} title={<span className="settings-ext-mono">{pkg.source}</span>}>
              <span className="settings-ext-controls">
                <button
                  type="button"
                  className="settings-inline-btn"
                  disabled={writeDisabled}
                  onClick={() => {
                    const next = removePackageEntry(packagesConfig, pkg.index)
                    void writer.save("packages", packagesPatch(next))
                  }}
                >{t("Remove")}</button>
                <SettingsSwitch
                  label={pkg.source}
                  checked={pkg.enabled}
                  disabled={writeDisabled}
                  onChange={(checked) => {
                    const next = togglePackageEntry(packagesConfig, pkg.index, checked)
                    void writer.save("packages", packagesPatch(next))
                  }}
                />
              </span>
            </SettingsRow>
          ))
        )}
        <SettingsActionRow
          title={t("Add package")}
          disabled={writeDisabled}
          onClick={() => setResourceModal("package")}
        />
      </StatusGroup>

      <McpServerModal
        open={mcpModal.open}
        initialServer={mcpModal.initial}
        onClose={() => setMcpModal({ open: false, initial: null })}
        onSave={handleSaveMcp}
        onDelete={mcpModal.initial ? handleDeleteMcp : undefined}
      />

      <ExtensionResourceModal
        open={resourceModal !== null}
        kind={resourceModal}
        onClose={() => setResourceModal(null)}
        onAdd={handleAddResource}
      />
    </div>
  )
}
