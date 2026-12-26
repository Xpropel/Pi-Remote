import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { t, tpl } from "../../../i18n/index.ts"
import { historyRevision } from "../../../relay/data/sessionAccess.ts"
import type { McpRow } from "../../../relay/data/contract.generated.ts"
import type { McpEditIntent, McpTarget } from "../../../relay/data/computerMcp.ts"
import { errorCode } from "../../../relay/devices.ts"
import { useSettings } from "../SettingsContext.tsx"
import { exposures, McpEditor, type McpSelection } from "./McpEditor.tsx"
import { editsProcess, mcpError } from "./mcpEdits.ts"
import { MCP_VISIBLE } from "./mcpWindow.ts"
import { useMcpPage } from "./useMcpPage.ts"
import { settingsTargetOf } from "./settingsWrite.ts"
import { profileRestarts } from "./profileRestarts.ts"
import { settingsSessionKey } from "./useSettingsOperationTarget.ts"
import "./mcp.css"

const origin = {
  global: t("Computer"),
  inherited: t("Inherited"),
  project: t("Project"),
  override: t("Project override"),
}

function ServerRow({ row, disabled, edit, toggle }: {
  row: McpRow; disabled: boolean; edit: () => void; toggle: () => void
}) {
  const { name, enabled, editable } = row
  const timeout = row.timeout ?? 60
  return (
    <li className="mcp-row" data-mcp-name={name}>
      <div className="mcp-description">
        <strong dir="auto">{name}</strong>
        <span>{origin[row.source]} · {enabled ? t("Enabled") : t("Disabled")}{editable && <> · {row.transport === "http" ? "HTTP" : "stdio"} · {tpl`${timeout} s`}</>}</span>
        <span>{editable ? exposures[row.exposure] : t("Review this configuration on the computer.")}</span>
      </div>
      {editable && <div className="mcp-controls">
        <button type="button" className="mcp-action" disabled={disabled}
          aria-label={tpl`Edit ${name}`} onClick={edit}>{t("Edit")}</button>
        <button type="button" className="mcp-switch" role="switch"
          aria-label={tpl`Enable ${name}`} aria-checked={enabled} disabled={disabled} onClick={toggle}>
          <span />
        </button>
      </div>}
    </li>
  )
}

function List({ target, subject }: { target: McpTarget; subject: string }) {
  const { p: { relay } } = useSettings()
  const { mcp, canSealCredentials } = relay
  const result = useMcpPage(mcp, target)
  const { page, offset } = result
  const [selection, setSelection] = useState<McpSelection | null>(null)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ error?: string; note?: string }>({})
  const active = useRef(false)
  const pending = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const writable = relay.adminAccess !== "required"
  const disabled = !writable || !page || result.phase !== "ready" || busy
  const open = (row?: McpRow) => {
    if (disabled || !page) return
    setFeedback({})
    setSelection({ row, revision: page.revision })
  }
  const save = async (name: string, change: McpEditIntent, ifRevision: string) => {
    const current = () => active.current && relay.settingsSession.current()
    if (disabled || !current() || pending.current || ifRevision !== page?.revision) {
      throw new Error(t("The saved MCP servers changed. Review the latest list."))
    }
    pending.current = true
    setBusy(true)
    setFeedback({})
    try {
      const data = await mcp.update({ ...target, name, ifRevision }, change, current)
      if (data.restartRequired) profileRestarts.set(settingsTargetOf(relay, target.deviceId), true)
      if (!current()) return
      setFeedback({ note: data.changed ? t("Saved. Pi will use these settings on its next load.") : t("No changes to save.") })
    } catch (error) {
      if (!current()) return
      if (errorCode(error) === "admin_required" && relay.adminAccess === "token") relay.setAdminToken("")
      throw new Error(mcpError(error, editsProcess(change, page?.servers.find(row => row.name === name))))
    } finally {
      pending.current = false
      if (active.current) setBusy(false)
    }
  }
  const toggle = (row: McpRow) => {
    if (disabled || !page) return
    void save(row.name, { kind: "settings", patch: { enabled: !row.enabled } }, page.revision)
      .catch(error => { if (active.current) setFeedback({ error: error.message }) })
  }
  const count = page?.total ?? 0
  const end = Math.min(count, offset + MCP_VISIBLE)
  return (
    <>
      <div className="mcp-toolbar">
        <input type="search" aria-label={t("Search MCP servers")} placeholder={t("Search MCP servers")} maxLength={100}
          value={result.text} onChange={event => { setFeedback({}); result.setText(event.target.value) }} />
        <button type="button" className="mcp-action" disabled={disabled || !canSealCredentials}
          onClick={() => open()}>{t("Add MCP server")}</button>
      </div>
      {!canSealCredentials && <p className="mcp-note">{t("Private settings require a matching content key on both devices.")}</p>}
      {feedback.note && <p role="status" className="mcp-notice">{feedback.note}</p>}
      {feedback.error && <p role="alert" className="mcp-error">{feedback.error}</p>}
      {result.error && <div role="alert" className="mcp-error">
        <span>{result.error}</span>
        <button type="button" className="mcp-action" onClick={result.reload}>{t("Retry")}</button>
      </div>}
      {page && page.invalidCount > 0 && <p className="mcp-note">{tpl`Review ${page.invalidCount} unsupported entries on the computer.`}</p>}
      {!page && !result.error && <p role="status" className="mcp-note">{t("Loading MCP servers…")}</p>}
      {page && !count && <p className="mcp-note">{result.text.trim() ? t("No results") : t("No MCP servers configured")}</p>}
      {count > 0 && page && (
        <>
          <ul className="mcp-list" aria-busy={result.phase === "loading"}>
            {page.servers.slice(offset, end).map(row => <ServerRow key={row.name} row={row} disabled={disabled}
              edit={() => open(row)} toggle={() => toggle(row)} />)}
          </ul>
          {count > MCP_VISIBLE && <div className="mcp-pages">
            <button type="button" className="mcp-action" disabled={busy || !offset || result.phase !== "ready"}
              onClick={() => result.move(-1)}>{t("Previous")}</button>
            <span role="status">{offset + 1}–{end} / {count}</span>
            <button type="button" className="mcp-action" disabled={busy || end >= count || result.phase !== "ready"}
              onClick={() => result.move(1)}>{result.phase === "loading" ? t("Loading…") : t("Next")}</button>
          </div>}
        </>
      )}
      {selection && <McpEditor selection={selection} subject={subject} workspace={target.workspace}
        stale={!writable || page?.revision !== selection.revision} canSeal={canSealCredentials} busy={busy}
        onSave={(name, change) => save(name, change, selection.revision)} onClose={() => setSelection(null)} />}
    </>
  )
}

function ScopedList({ owner, deviceId, accessRevision, projects, computer }: McpTarget & { projects: readonly string[]; computer: string }) {
  const [workspace, setWorkspace] = useState("")
  const target = useMemo(() => ({
    owner, deviceId, accessRevision, ...(workspace && { workspace }),
  }), [owner, deviceId, accessRevision, workspace])
  const present = !workspace || projects.includes(workspace)
  const subject = workspace ? computer + " · " + workspace : computer + " · " + t("Computer settings")
  return (
    <section className="mcp-servers" data-mcp-servers="" aria-label={t("MCP servers")}>
      <label className="mcp-scope">
        <strong dir="auto">{computer}</strong>
        <select aria-label={t("MCP configuration")} value={workspace} onChange={event => setWorkspace(event.target.value)}>
          <option value="">{t("Computer settings")}</option>
          {!present && <option value={workspace} disabled>{t("Project unavailable")}</option>}
          {projects.map(project => <option value={project} key={project}>{project}</option>)}
        </select>
      </label>
      {workspace && present && <p className="mcp-note">{t("Project settings apply only to trusted sessions.")}</p>}
      {present ? <List key={workspace} subject={subject} target={target} /> :
        <p className="mcp-note">{t("Select an available project.")}</p>}
    </section>
  )
}

export function McpServers() {
  const { p: { relay } } = useSettings()
  const device = relay.selectedDevice
  const revision = historyRevision(device)
  if (!relay.authed || !relay.browserOnline || !device?.online || !revision) return (
    <div className="mcp-servers"><p className="mcp-note">{t("MCP servers are shown after connecting to a host")}</p></div>
  )
  const owner = settingsSessionKey(relay)
  // Remounting also releases a private form on account, authorization or
  // content-key changes. No private field is copied into settings storage.
  const key = JSON.stringify([owner, device.id, revision, device.auth, relay.canSealCredentials, relay.viewerIdentity?.ackFp])
  return <ScopedList key={key} deviceId={device.id} owner={owner} accessRevision={revision}
    projects={device.projects} computer={device.name || device.id} />
}
