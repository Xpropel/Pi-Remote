/**
 * Mobile Settings · Extensions (compact mobile layout).
 *
 *   ● Skills master switch: writes enableSkillCommands via settings_set;
 *   ● MCP servers: reads via get_mcp_servers, writes mcp.json via toggle_mcp_server / upsert_mcp_server / delete_mcp_server;
 *   ◐ Per-skill / template toggles / extensions & built-ins / add resource: remain read-only + "Requires extension bridge";
 *   ● Skills list, "manual only" badge, prompt templates list: read-only display.
 */
import { useEffect, useMemo, useState } from "react"
import { commandErrorText } from "@/pi/containers/cShared"
import { useSettings } from "../../SettingsContext.tsx"
import { hostCommandsReady, useHostCommand } from "../data.ts"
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
} from "../../pages/extensionsLogic.ts"
import {
  SETTINGS_RESTART_APPLIED_TEXT,
  SETTINGS_WRITE_OK_TEXT,
  effectiveRawPackagesOf,
  effectiveSettingsArrayOf,
  effectiveSettingsBoolOf,
  extensionsPatch,
  packagesPatch,
  promptsPatch,
  settingsRunCommand,
  skillCommandsPatch,
  skillsPatch,
} from "../../pages/settingsWrite.ts"
import {
  readOnlyHintOf,
  useSettingsDocument,
  useSettingsWriter,
  type SettingsWriteFeedback,
} from "../../pages/settingsWriteHooks.ts"
import { MobileSettingsWriteNote } from "../../pages/settingsWriteFeedback.tsx"
import { useSettingsPiRestart } from "../../pages/useSettingsPiRestart.tsx"
import {
  ExtensionResourceModal,
  McpServerModal,
  type McpConfigServer,
  type UpsertMcpServerPayload,
} from "../../ui.tsx"
import {
  MobileActionRow,
  MobileEmpty,
  MobileGroup,
  MobilePageBody,
  MobileRow,
  MobileStatusLine,
  MobileSwitch,
  MobileSwitchRow,
  MobileTag,
} from "../atoms.tsx"
import { t, tpl } from "../../../../i18n/index.ts"

/** Host get_commands returns command IDs; design mock shows localized skill names (maps known IDs, keeps unknown verbatim). */
const SKILL_LABEL: Record<string, string> = {
  "code-review": t("Code review"),
  literature: t("Literature search"),
  "web-fetch": t("Web scraping"),
}

export function ExtensionsPage() {
  const { p, act } = useSettings()
  const { relay } = p
  const ready = hostCommandsReady(relay)
  const targetKey = `${relay.selectedDeviceId ?? ""}:${relay.roomId ?? ""}`
  const settingsDoc = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay)
  const restart = useSettingsPiRestart(relay, act.notify)
  const mcpQuery = useHostCommand(relay, "get_mcp_servers", ready, targetKey)
  const commandsQuery = useHostCommand(relay, "get_commands", ready, targetKey)
  const commandList = useMemo(() => hostCommandsOf(commandsQuery.data), [commandsQuery.data])
  const skillCommands = useMemo(() => skillsOf(commandList), [commandList])
  const promptCommands = useMemo(() => promptsOf(commandList), [commandList])
  const mcpServers = useMemo(() => mcpServersOf(mcpQuery.data), [mcpQuery.data])
  const skillGate = effectiveSettingsBoolOf(settingsDoc.data, writer.applied, "enableSkillCommands")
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
        skillCommands.flatMap((s) =>
          s.sourcePath ? [s.sourcePath, s.name, skillDisplayNameOf(s.name)] : [s.name, skillDisplayNameOf(s.name)],
        ),
      ),
    [skillsConfig, skillCommands],
  )
  const customPrompts = useMemo(
    () =>
      customResourceRowsOf(
        promptsConfig,
        promptCommands.flatMap((cmd) => {
          const clean = cmd.name.replace(/^\/+/, "")
          return cmd.sourcePath ? [cmd.sourcePath, clean] : [clean]
        }),
      ),
    [promptsConfig, promptCommands],
  )
  const customExtensions = useMemo(
    () => customResourceRowsOf(extensionsConfig, ["pi-remote", "remote"]),
    [extensionsConfig],
  )
  const packageRows = useMemo(() => packageRowsOf(packagesConfig), [packagesConfig])
  const writeHint = readOnlyHintOf(settingsDoc, writer)
  const writeDisabled = !writer.canWrite || settingsDoc.phase !== "ready" || writer.saving !== null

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

  const skills = skillCommands.map((command) => {
    const shortName = skillDisplayNameOf(command.name)
    const target = command.sourcePath || shortName
    const candidates = command.sourcePath ? [command.sourcePath, command.name, shortName] : [command.name, shortName]
    return {
      key: command.name,
      name: SKILL_LABEL[shortName] ?? shortName,
      description: command.description,
      manualOnly: command.manualOnly,
      target,
      candidates,
      on: isResourceEnabled(skillsConfig, candidates, true),
    }
  })
  const prompts = promptCommands.map((command) => {
    const clean = command.name.replace(/^\/+/, "")
    const target = command.sourcePath || clean
    const candidates = command.sourcePath ? [command.sourcePath, clean] : [clean]
    return {
      key: command.name,
      name: promptDisplayNameOf(command.name),
      description: command.description,
      target,
      candidates,
      on: isResourceEnabled(promptsConfig, candidates, true),
    }
  })
  const skillsEmpty = !ready
    ? t("Show skills list after connecting to host")
    : commandsQuery.phase === "loading"
      ? t("Reading skills list…")
      : commandsQuery.phase === "error"
        ? t("Failed to read skills list. You can reopen settings later.")
        : t("No skills found yet")
  const promptsEmpty = !ready
    ? t("Show prompt templates after connecting to host")
    : commandsQuery.phase === "loading"
      ? t("Reading prompt templates…")
      : commandsQuery.phase === "error"
        ? t("Failed to load prompt templates. Try reopening Settings later.")
        : t("No prompt templates found")
  const mcpEmpty = !ready
    ? t("MCP servers are shown after connecting to a host")
    : mcpQuery.phase === "loading"
      ? t("Loading MCP servers…")
      : mcpQuery.phase === "error"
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
        mcpQuery.reload()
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
      mcpQuery.reload()
      markMcpSaved()
      act.notify(tpl`Saved MCP server “${payload.name}”`)
    } catch (error) {
      throw new Error(commandErrorText(error))
    }
  }

  const handleDeleteMcp = async (name: string) => {
    try {
      await settingsRunCommand(relay, "delete_mcp_server", { name })
      mcpQuery.reload()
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
    <MobilePageBody page="extensions">
      <MobileGroup label={t("Skills")}>
        <MobileSwitchRow
          title={t("Skill slash commands")}
          tooltip={t("Register skills as /skill:name commands; when disabled, you can still invoke them by typing them manually")}
          checked={skillGate === true}
          disabled={writeDisabled || skillGate === null}
          onChange={(checked) => {
            void writer.save("enableSkillCommands", skillCommandsPatch(checked))
          }}
        />
        {skills.length === 0 && customSkills.length === 0 ? (
          <MobileEmpty title={t("Skill list")} body={skillsEmpty} />
        ) : (
          <>
            {skills.map((skill) => (
              <MobileRow
                key={skill.key}
                title={
                  <>
                    {skill.name}
                    {skill.manualOnly ? <MobileTag>{t("Manual invocation only")}</MobileTag> : null}
                  </>
                }
                description={skill.description}
              >
                <MobileSwitch
                  label={skill.name}
                  checked={skill.on}
                  disabled={writeDisabled}
                  onChange={(checked) => {
                    const next = toggleResourceEntry(skillsConfig, skill.target, checked, true, skill.candidates)
                    void writer.save("skills", skillsPatch(next))
                  }}
                />
              </MobileRow>
            ))}
            {customSkills.map((row) => (
              <MobileRow
                key={`skill-cfg:${row.target}`}
                title={row.target}
                description={
                  <span className="sm-inline-controls">
                    <button
                      type="button"
                      className="sm-inline-btn"
                      disabled={writeDisabled}
                      onClick={() => {
                        const next = removeResourceEntry(skillsConfig, row.target)
                        void writer.save("skills", skillsPatch(next))
                      }}
                    >{t("Remove")}</button>
                  </span>
                }
              >
                <MobileSwitch
                  label={row.target}
                  checked={row.enabled}
                  disabled={writeDisabled}
                  onChange={(checked) => {
                    const next = toggleResourceEntry(skillsConfig, row.target, checked, true, [row.target])
                    void writer.save("skills", skillsPatch(next))
                  }}
                />
              </MobileRow>
            ))}
          </>
        )}
        <MobileActionRow
          title={t("Add skill")}
          disabled={writeDisabled}
          onClick={() => setResourceModal("skill")}
        />
      </MobileGroup>

      <MobileGroup label={t("MCP servers")} tooltip={t("Connect external tools and data sources via startup commands or service endpoints")}>
        {mcpServers.length === 0 ? (
          <MobileEmpty title={t("MCP servers")} body={mcpEmpty} />
        ) : (
          mcpServers.map((server) => (
            <MobileRow
              key={server.name}
              title={server.name}
              description={
                <span className="sm-inline-controls">
                  <MobileStatusLine tone={mcpToneOf(server)}>{mcpStatusTextOf(server)}</MobileStatusLine>
                  <button
                    type="button"
                    className="sm-inline-btn"
                    disabled={!ready || togglingMcp !== null}
                    onClick={() => setMcpModal({ open: true, initial: server })}
                  >{t("Edit")}</button>
                </span>
              }
            >
              <MobileSwitch
                label={tpl`Enable ${server.name}`}
                checked={server.enabled}
                disabled={!ready || togglingMcp !== null}
                onChange={(checked) => toggleMcp(server.name, checked)}
              />
            </MobileRow>
          ))
        )}
        <MobileActionRow
          title={t("Add MCP server")}
          disabled={!ready || togglingMcp !== null}
          onClick={() => setMcpModal({ open: true, initial: null })}
        />
      </MobileGroup>
      <MobileSettingsWriteNote feedback={mcpFeedback} />

      <MobileGroup label={t("Prompt templates")}>
        {prompts.length === 0 && customPrompts.length === 0 ? (
          <MobileEmpty title={t("Prompt templates")} body={promptsEmpty} />
        ) : (
          <>
            {prompts.map((prompt) => (
              <MobileRow key={prompt.key} title={prompt.name} description={prompt.description}>
                <MobileSwitch
                  label={prompt.name}
                  checked={prompt.on}
                  disabled={writeDisabled}
                  onChange={(checked) => {
                    const next = toggleResourceEntry(promptsConfig, prompt.target, checked, true, prompt.candidates)
                    void writer.save("prompts", promptsPatch(next))
                  }}
                />
              </MobileRow>
            ))}
            {customPrompts.map((row) => (
              <MobileRow
                key={`prompt-cfg:${row.target}`}
                title={row.target}
                description={
                  <span className="sm-inline-controls">
                    <button
                      type="button"
                      className="sm-inline-btn"
                      disabled={writeDisabled}
                      onClick={() => {
                        const next = removeResourceEntry(promptsConfig, row.target)
                        void writer.save("prompts", promptsPatch(next))
                      }}
                    >{t("Remove")}</button>
                  </span>
                }
              >
                <MobileSwitch
                  label={row.target}
                  checked={row.enabled}
                  disabled={writeDisabled}
                  onChange={(checked) => {
                    const next = toggleResourceEntry(promptsConfig, row.target, checked, true, [row.target])
                    void writer.save("prompts", promptsPatch(next))
                  }}
                />
              </MobileRow>
            ))}
          </>
        )}
        <MobileActionRow
          title={t("Add prompt")}
          disabled={writeDisabled}
          onClick={() => setResourceModal("prompt")}
        />
      </MobileGroup>

      <MobileGroup label={t("Extension core")} tooltip={t("Extensions have full system permissions. Only install them from trusted sources.")}>
        <MobileRow title={t("pi-remote remote")} status="existing">
          <span className="sm-value">{t("Built-in")}</span>
        </MobileRow>
        {customExtensions.map((row) => (
          <MobileRow
            key={`ext-cfg:${row.target}`}
            title={row.target}
            description={
              <span className="sm-inline-controls">
                <button
                  type="button"
                  className="sm-inline-btn"
                  disabled={writeDisabled}
                  onClick={() => {
                    const next = removeResourceEntry(extensionsConfig, row.target)
                    void writer.save("extensions", extensionsPatch(next))
                  }}
                >{t("Remove")}</button>
              </span>
            }
          >
            <MobileSwitch
              label={row.target}
              checked={row.enabled}
              disabled={writeDisabled}
              onChange={(checked) => {
                const next = toggleResourceEntry(extensionsConfig, row.target, checked, true, [row.target])
                void writer.save("extensions", extensionsPatch(next))
              }}
            />
          </MobileRow>
        ))}
        {BUILTIN_EXTENSION_SPECS.map((spec) => {
          const enabled = isResourceEnabled(extensionsConfig, [spec.target, spec.id], spec.defaultEnabled)
          return (
            <MobileRow
              key={spec.id}
              title={
                <>
                  {spec.label}
                  <MobileTag>{t("Built-in")}</MobileTag>
                </>
              }
            >
              <MobileSwitch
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
            </MobileRow>
          )
        })}
        <MobileActionRow
          title={t("Add extension")}
          disabled={writeDisabled}
          onClick={() => setResourceModal("extension")}
        />
      </MobileGroup>

      <MobileGroup label={t("Pi packages")} tooltip={t("Install extensions, skills, and templates as a package from npm, git, or a local folder")}>
        {packageRows.length === 0 ? (
          <MobileEmpty title={t("Pi packages")} body={t("No packages installed (install a package from npm, git, or a local folder)")} />
        ) : (
          packageRows.map((pkg) => (
            <MobileRow
              key={pkg.key}
              title={pkg.source}
              description={
                <span className="sm-inline-controls">
                  <button
                    type="button"
                    className="sm-inline-btn"
                    disabled={writeDisabled}
                    onClick={() => {
                      const next = removePackageEntry(packagesConfig, pkg.index)
                      void writer.save("packages", packagesPatch(next))
                    }}
                  >{t("Remove")}</button>
                </span>
              }
            >
              <MobileSwitch
                label={pkg.source}
                checked={pkg.enabled}
                disabled={writeDisabled}
                onChange={(checked) => {
                  const next = togglePackageEntry(packagesConfig, pkg.index, checked)
                  void writer.save("packages", packagesPatch(next))
                }}
              />
            </MobileRow>
          ))
        )}
        <MobileActionRow
          title={t("Add package")}
          disabled={writeDisabled}
          onClick={() => setResourceModal("package")}
        />
      </MobileGroup>

      <MobileSettingsWriteNote feedback={writer.feedback} fallback={writeHint} />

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
    </MobilePageBody>
  )
}
