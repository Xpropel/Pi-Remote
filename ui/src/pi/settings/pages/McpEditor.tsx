import { useState } from "react"
import { t, tpl } from "../../../i18n/index.ts"
import type { McpRow } from "../../../relay/data/contract.generated.ts"
import type { McpEditIntent } from "../../../relay/data/computerMcp.ts"
import { SettingsModal } from "../ConfigModals.tsx"
import { inheritsSettings, mcpForm, mcpIntent, type McpForm, type Variable } from "./mcpEdits.ts"

export type McpSelection = { row?: McpRow; revision: string }
type EditorProps = {
  selection: McpSelection
  subject: string
  workspace?: string
  canSeal: boolean
  stale: boolean
  busy: boolean
  onClose: () => void
  onSave: (name: string, change: McpEditIntent) => Promise<void>
}

export const exposures = {
  codemode: t("codemode (recommended · on-demand code)"),
  deferred: t("deferred (on-demand search)"),
  direct: t("direct (full injection)"),
  hidden: t("hidden (save config only)"),
}

type EditFields = { form: McpForm; patch: (patch: Partial<McpForm>) => void; row?: McpRow }

function Variables({ form, patch, row }: EditFields) {
  const headers = form.transport === "http"
  const count = (headers ? row?.headerCount : row?.envCount) ?? 0
  const items = form.variables
  const change = (i: number, values: Partial<Variable>) => {
    patch({ variables: items.map((entry, index) => i === index ? { ...entry, ...values } : entry) })
  }
  return (
    <fieldset className="mcp-variables">
      <legend>{headers ? t("Request headers") : t("Environment variables")}</legend>
      {count > 0 && (
        <label className="settings-modal-check">
          <input type="checkbox" checked={form.clearVariables} disabled={items.length > 0}
            onChange={event => patch({ clearVariables: event.target.checked })} />
          <span>{tpl`Clear all ${count} saved entries`}</span>
        </label>
      )}
      {items.map((entry, i) => (
        <div key={i} className="mcp-variable">
          <input autoComplete="off" spellCheck={false} className="settings-modal-input" placeholder={t("Name")}
            aria-label={tpl`Entry ${i + 1} name`} value={entry.key} maxLength={120}
            onChange={event => change(i, { key: event.target.value })} />
          {!entry.remove && (
            <input type="password" autoComplete="new-password" spellCheck={false} className="settings-modal-input"
              aria-label={tpl`Entry ${i + 1} value`} placeholder={t("Value")} maxLength={2000} value={entry.value}
              onChange={event => change(i, { value: event.target.value })} />
          )}
          {count > 0 && (
            <label className="settings-modal-check">
              <input type="checkbox" checked={entry.remove}
                onChange={event => change(i, { remove: event.target.checked, value: "" })} />
              <span>{t("Delete this key")}</span>
            </label>
          )}
          <button type="button" className="settings-modal-btn settings-modal-btn--ghost"
            onClick={() => patch({ variables: items.filter((_, index) => i !== index) })}>{t("Discard")}</button>
        </div>
      ))}
      <button type="button" className="settings-modal-btn settings-modal-btn--ghost"
        disabled={form.clearVariables || items.length >= 64}
        onClick={() => patch({ variables: [...items, { key: "", value: "", remove: false }] })}>
        {headers ? t("Add or change a header") : t("Add or change a variable")}
      </button>
    </fieldset>
  )
}

function ConnectionFields({ form, patch, row }: EditFields) {
  const stdio = form.transport === "stdio"
  return (
    <div className="mcp-connection">
      {row && <p className="mcp-note">{t("Private values stay on the computer. Leave fields blank to keep them unchanged.")}</p>}
      {row?.hasManagedAuth ? <p className="mcp-note">{t("This credential is managed on the computer. Review it there before changing the endpoint.")}</p> : (
        <>
          {stdio ? (
            <>
              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Startup command")}</span>
                <input className="settings-modal-input settings-modal-mono" value={form.command} autoComplete="off" spellCheck={false}
                  maxLength={500} onChange={event => patch({ command: event.target.value })} />
              </label>
              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Arguments, one per line")}</span>
                <textarea rows={2} className="settings-modal-textarea settings-modal-mono" value={form.args}
                  autoComplete="off" spellCheck={false} disabled={form.clearArgs}
                  onChange={event => patch({ args: event.target.value })} />
              </label>
              {row?.hasArgs && (
                <label className="settings-modal-check">
                  <input type="checkbox" checked={form.clearArgs} disabled={!!form.args}
                    onChange={event => patch({ clearArgs: event.target.checked })} />
                  <span>{t("Clear saved arguments")}</span>
                </label>
              )}
            </>
          ) : (
            <label className="settings-modal-field">
              <span className="settings-modal-label">{t("Server URL")}</span>
              <input className="settings-modal-input settings-modal-mono" value={form.url} type="url" autoComplete="off"
                spellCheck={false} maxLength={2000} onChange={event => patch({ url: event.target.value })} />
            </label>
          )}
          <Variables form={form} patch={patch} row={row} />
        </>
      )}
      <label className="settings-modal-field">
        <span className="settings-modal-label">{t("Description (optional)")}</span>
        <input className="settings-modal-input" value={form.description} autoComplete="off" maxLength={500}
          disabled={form.clearDescription} onChange={event => patch({ description: event.target.value })} />
      </label>
      {row?.hasDescription && (
        <label className="settings-modal-check">
          <input type="checkbox" checked={form.clearDescription} disabled={!!form.description.trim()}
            onChange={event => patch({ clearDescription: event.target.checked })} />
          <span>{t("Clear saved description")}</span>
        </label>
      )}
    </div>
  )
}

export function McpEditor({ selection, subject, workspace, canSeal, stale, busy, onSave, onClose }: EditorProps) {
  const { row } = selection
  const inherited = inheritsSettings(row)
  const privateFields = canSeal && !inherited
  const [form, setForm] = useState(() => mcpForm(row))
  const [review, setReview] = useState<"replace" | "remove" | null>(null)
  const [error, setError] = useState("")
  const patch = (next: Partial<McpForm>) => {
    setReview(null)
    setError("")
    setForm(current => ({ ...current, ...next }))
  }
  const submit = async (remove = false) => {
    if (stale || busy) return
    setError("")
    try {
      const change = remove ? { kind: "remove" as const } : mcpIntent(form, row)
      if (change.kind !== "settings" && !review) {
        setReview(remove ? "remove" : "replace")
        return
      }
      await onSave(row?.name ?? form.name.trim(), change)
      onClose()
    } catch (reason) {
      setReview(null)
      setError(reason instanceof Error ? reason.message : t("Check the MCP server settings."))
    }
  }
  const removing = review === "remove"
  const description = removing
    ? row?.shadowsGlobal || row?.source === "override"
      ? t("Removing these project settings restores the computer settings for this server.")
      : t("Remove this server from the selected configuration file?")
    : form.transport === "stdio"
      ? t("When enabled, Pi can run this command with the saved arguments and environment on the computer.")
      : t("When enabled, Pi can contact this server using the saved headers.")
  return (
    <SettingsModal open title={row ? tpl`Configure MCP server · ${row.name}` : t("Add MCP server")}
      subtitle={subject} busy={busy} onClose={onClose}>
      <form className="settings-modal-form" data-mcp-editor="" noValidate autoComplete="off"
        onSubmit={event => { event.preventDefault(); if (!removing) void submit() }}>
        <div className="settings-modal-body">
          <fieldset className="mcp-fields" disabled={busy || stale || !!review}>
            <div className="settings-modal-row2">
              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Server name *")}</span>
                <input className="settings-modal-input settings-modal-mono" value={form.name} maxLength={120}
                  autoComplete="off" spellCheck={false} readOnly={!privateFields || row?.hasManagedAuth}
                  onChange={event => patch({ name: event.target.value })} />
              </label>
              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Transport")}</span>
                <select className="settings-modal-select" value={form.transport} disabled={!!row}
                  onChange={event => patch({ transport: event.target.value === "http" ? "http" : "stdio",
                    variables: [], command: "", args: "", url: "" })}>
                  <option value="stdio">{t("stdio (local command)")}</option>
                  <option value="http">{t("http (Streamable HTTP)")}</option>
                </select>
              </label>
            </div>
            <div className="settings-modal-row2">
              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Status")}</span>
                <select className="settings-modal-select" value={form.enabled}
                  onChange={event => patch({ enabled: event.target.value as McpForm["enabled"] })}>
                  <option value="on">{t("Enabled")}</option>
                  <option value="off">{t("Disabled")}</option>
                  {row?.source === "override" && <option value="inherit">{t("Use computer setting")}</option>}
                </select>
              </label>
              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Tool exposure tier")}</span>
                <select className="settings-modal-select" value={form.exposure}
                  onChange={event => patch({ exposure: event.target.value as McpForm["exposure"] })}>
                  {Object.entries(exposures).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
                  {row?.source === "override" && <option value="inherit">{t("Use computer setting")}</option>}
                </select>
              </label>
            </div>
            {!inherited && <label className="settings-modal-field">
              <span className="settings-modal-label">{t("Timeout (seconds)")}</span>
              <input className="settings-modal-input" type="text" inputMode="numeric" placeholder="60"
                value={form.timeout} onChange={event => patch({ timeout: event.target.value })} />
            </label>}
            {inherited && <p className="mcp-note">{t("Only status and tool exposure can override computer settings here.")}</p>}
            {!inherited && !privateFields && <p className="mcp-note">{t("Private settings require a matching content key on both devices.")}</p>}
            {privateFields && (!row
              ? <ConnectionFields form={form} patch={patch} />
              : <details className="mcp-details">
                  <summary>{t("Change private settings")}</summary>
                  <ConnectionFields form={form} row={row} patch={patch} />
                </details>)}
            {!row && workspace && <p className="mcp-note">{t("A project server with the same name replaces the computer definition in trusted sessions.")}</p>}
          </fieldset>
        </div>
        {review && !stale && <p className="mcp-confirm" role="status">{description}</p>}
        {(error || stale) && <p className="settings-modal-error" role="alert">
          {error || t("The saved MCP servers changed. Review the latest list.")}
        </p>}
        <div className="settings-modal-foot">
          {row && row.source !== "inherited" && !review && (
            <button type="button" className="settings-modal-btn settings-modal-btn--danger"
              disabled={busy || stale} onClick={() => void submit(true)}>
              {row.source === "override" ? t("Remove override") : t("Delete server")}
            </button>
          )}
          <span className="settings-modal-spacer" />
          <button type="button" className="settings-modal-btn settings-modal-btn--ghost" disabled={busy}
            onClick={() => review && !stale ? setReview(null) : onClose()}>{review && !stale ? t("Back") : t("Cancel")}</button>
          {removing
            ? <button type="button" className="settings-modal-btn settings-modal-btn--danger"
                disabled={busy || stale} onClick={() => void submit(true)}>{t("Confirm delete server?")}</button>
            : <button type="submit" className="settings-modal-btn settings-modal-btn--primary" disabled={busy || stale}>
                {busy ? t("Saving…") : review ? t("Confirm changes") : t("Save")}
              </button>}
        </div>
      </form>
    </SettingsModal>
  )
}
