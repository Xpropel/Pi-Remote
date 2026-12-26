import { useLayoutEffect, useRef, useState, type ChangeEvent } from "react"
import { t } from "../../../i18n/index.ts"
import { isAndroidNative, isIosNative, nativeSaveFile, nativeShareFile } from "../../../platform/android.ts"
import { CLIENT_VERSION } from "../../../relay/protocol.ts"
import { useSettings } from "../SettingsContext.tsx"
import { settingsPrefsEqual } from "../model.ts"
import type { SettingsPrefs } from "../types.ts"
import { SettingsActionBar, SettingsActionButton } from "../ui.tsx"
import { MobileActionBar, MobileActionButton } from "../mobile/atoms.tsx"
import {
  CACHE_HINT, MAX_IMPORT_BYTES, buildDataExport, cacheNotice, clearCacheStorage, downloadTextFile, parseSettingsImport,
  type DataExportFile, type PortablePrefs,
} from "./dataTools.ts"
import { EXPORT_CHARS, branchForExport, indexForExport, preferenceChanges, transferTarget } from "./privacyData.ts"
import "./privacy.css"

export function PrivacyStorage() {
  const { p: { relay } } = useSettings()
  const { live } = transferTarget(relay)
  const persistence = relay.transcriptPersistence
  return (
    <dl className="privacy-storage">
      <div>
        <dt>{t("Session history")}</dt>
        <dd>{t("Session files stay on the computer running Pi.")}</dd>
      </div>
      <div>
        <dt>{t("Current session")}</dt>
        <dd data-message-protection={live?.enc === true ? "sealed" : live?.enc === false ? "plaintext" : "unknown"}>
          {live?.enc === true ? t("This session uses end-to-end encryption for messages.") :
            live?.enc === false ? t("The relay can read messages in this session.") :
              t("Open a live session to verify message encryption.")}
        </dd>
      </div>
      <div>
        <dt>{t("Relay server")}</dt>
        <dd>
          <span data-message-storage={persistence === true ? "disk" : persistence === false ? "memory" : "unknown"}>
            {persistence === true ? t("The relay currently saves message copies to disk.") :
              persistence === false ? t("The relay keeps messages in memory. Older disk copies may still exist.") :
                t("The relay has not reported whether it saves messages to disk.")}
          </span>{" "}
          {t("The relay may keep session names, folders, previews, usage totals and delivery receipts.")}
        </dd>
      </div>
      <div>
        <dt>{t("Scheduled messages")}</dt>
        <dd>{t("Scheduled prompts are stored as plain text on the relay. They are unavailable for encrypted sessions.")}</dd>
      </div>
      <div>
        <dt>{t("This browser")}</dt>
        <dd>{t("Text drafts can remain after sign-out. Image drafts stay in this tab. Queued text is stored for this login.")}</dd>
      </div>
    </dl>
  )
}

type Ticket = { id: number; owner: string; current: () => boolean }
type ExportChoice = { settings: boolean; index: boolean; conversation: boolean }
type Panel =
  | { kind: "export"; ticket: Ticket; include: ExportChoice }
  | { kind: "import"; ticket: Ticket; reviewed: SettingsPrefs; patch: PortablePrefs; omitted: boolean }

async function saveFile(file: DataExportFile) {
  const input = { name: file.fileName, data: file.text, mimeType: file.mime, encoding: "utf8" as const }
  if (isAndroidNative()) return (await nativeSaveFile(input))?.saved === true
  if (isIosNative()) return (await nativeShareFile(input)).ok
  return downloadTextFile(file.fileName, file.text, file.mime)
}

/** One review, one destination and one submission. A completed request
 * cannot overtake cancellation, navigation or a new file picker. */
export function PrivacyActions() {
  const { p, prefs, act } = useSettings()
  const { relay } = p
  const phone = p.variant === "phone"
  const Bar = phone ? MobileActionBar : SettingsActionBar
  const Button = phone ? MobileActionButton : SettingsActionButton
  const target = transferTarget(relay)
  const picker = useRef<HTMLInputElement>(null)
  const review = useRef<HTMLDivElement>(null)
  const generation = useRef(0)
  const reading = useRef<Ticket | null>(null)
  const [panel, setPanel] = useState<Panel | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const ticketId = panel?.ticket.id
  useLayoutEffect(() => () => { generation.current++ }, [])
  useLayoutEffect(() => {
    if (ticketId == null) return
    review.current?.focus({ preventScroll: true })
    review.current?.scrollIntoView({ block: "nearest" })
  }, [ticketId])

  const close = () => {
    generation.current++
    reading.current = null
    setBusy(false)
    setPanel(null)
    setError("")
  }
  const begin = (): Ticket => {
    close()
    // A previous success toast can cover the new confirmation on phones.
    act.notify("")
    return { id: generation.current, owner: target.owner, current: relay.captureTransfer() }
  }
  const changed = t("The connection, computer or session changed. Start again.")
  const current = (ticket: Ticket) => {
    if (ticket.id !== generation.current) return false
    if (ticket.current()) return true
    close()
    act.notify(changed, "warn")
    return false
  }
  const startExport = () => setPanel({
    kind: "export", ticket: begin(), include: { settings: false, index: false, conversation: false },
  })
  const chooseFile = () => {
    reading.current = begin()
    picker.current?.click()
  }
  const importFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    const ticket = reading.current
    reading.current = null
    if (!file || !ticket || !current(ticket)) return
    if (file.size > MAX_IMPORT_BYTES) return act.notify(t("File is too large to import as a settings file"), "warn")
    try {
      const text = await file.text()
      if (!current(ticket)) return
      const result = parseSettingsImport(text, prefs)
      if (!result.ok) return act.notify(result.error, "warn")
      setPanel({ kind: "import", ticket, reviewed: prefs, patch: result.prefs, omitted: result.omitted })
    } catch {
      if (current(ticket)) act.notify(t("Failed to read settings file"), "warn")
    }
  }
  const changes = panel?.kind === "import" ? preferenceChanges(panel.reviewed, panel.patch) : []
  const stale = panel && panel.ticket.owner !== target.owner ? changed :
    panel?.kind === "import" && !settingsPrefsEqual(panel.reviewed, prefs)
      ? t("Preferences changed during review. Open the file again.") : null
  const apply = () => {
    if (panel?.kind !== "import" || !changes.length || stale || !current(panel.ticket)) return
    if (!act.mergePrefs(panel.patch, panel.reviewed)) return
    close()
    act.notify(t("Local settings imported"))
  }

  const selected = panel?.kind === "export" ? panel.include : null
  const choose = (part: keyof ExportChoice, checked: boolean) => {
    if (panel?.kind === "export" && !busy) setPanel({ ...panel, include: { ...panel.include, [part]: checked } })
  }
  const canDownload = selected && (selected.settings || selected.index || selected.conversation) &&
    (!selected.index || target.index) && (!selected.conversation || target.body)
  const download = async () => {
    if (panel?.kind !== "export" || !canDownload || stale || busy || !current(panel.ticket)) return
    const { ticket, include } = panel
    const sessions = include.index ? indexForExport(relay) : undefined
    if (sessions && !sessions.length) return setError(changed)
    setBusy(true)
    setError("")
    let ready = !include.conversation
    try {
      let sessionText: string | undefined
      let sessionTruncated = false
      if (include.conversation) {
        const raw = await relay.runCommand("export_session", { maxChars: EXPORT_CHARS })
        if (!current(ticket)) return
        const view = branchForExport(raw)
        if (!view) throw new Error()
        sessionText = view.text
        sessionTruncated = view.truncated
        ready = true
      }
      const file = buildDataExport({
        prefs: include.settings ? prefs : undefined, sessions, sessionText, sessionTruncated, appVersion: CLIENT_VERSION,
      })
      if (!current(ticket)) return
      const saved = await saveFile(file)
      if (!current(ticket)) return
      if (!saved) return setError(t("Unable to download export file"))
      close()
      if (sessionTruncated) act.notify(t("Session text was shortened. Use the original Pi file for the full history."), "warn")
      else act.notify(t("Data export started."))
    } catch {
      if (current(ticket)) setError(ready ? t("Unable to download export file") : t("Could not export the current session. No file was downloaded."))
    } finally {
      if (ticket.id === generation.current) setBusy(false)
    }
  }
  const showHidden = () => {
    const result = relay.showHiddenSessions(relay.selectedDeviceId || "")
    if (result === null) act.notify(t("Could not save hidden sessions. Check browser storage."), "bad")
    else act.notify(result ? t("Hidden sessions restored to the list.") : t("This device has no hidden sessions."))
  }
  const clearCache = () => {
    const removed = clearCacheStorage()
    act.notify(cacheNotice(removed), removed === null ? "warn" : undefined)
  }
  const choice = (part: keyof ExportChoice, label: string, hint: string, available: boolean) => (
    <label className="privacy-choice">
      <input type="checkbox" aria-label={label} disabled={!available || busy} checked={!!selected?.[part]}
        onChange={event => choose(part, event.target.checked)} />
      <span><b>{label}</b><small>{hint}</small></span>
    </label>
  )
  return (
    <>
      <Bar>
        <Button title={t("Export my data")} disabled={busy} onClick={startExport} ariaExpanded={panel?.kind === "export"} />
        <Button title={t("Import settings")} disabled={busy} onClick={chooseFile} ariaExpanded={panel?.kind === "import"} />
      </Bar>
      <input ref={picker} type="file" accept=".json,application/json" aria-label={t("Select settings file")}
        className="settings-privacy-file" onChange={event => void importFile(event)} />
      {panel && (
        <div ref={review} tabIndex={-1} className="privacy-transfer" role="region"
          aria-label={panel.kind === "export" ? t("Export my data") : t("Review settings")}
          data-privacy-transfer={panel.kind} data-settings-local-escape="" aria-busy={busy}
          onKeyDown={event => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing) return
            event.preventDefault()
            event.stopPropagation()
            close()
          }}>
          {stale ? <p role="alert">{stale}</p> : panel.kind === "export" ? (
            <>
              <strong>{t("Choose what to export.")}</strong>
              <p className="privacy-warning">{t("This file is not encrypted. Anyone with a copy can read the selected data.")}</p>
              {choice("settings", t("Local settings"), t("Sign-in details, computer access and approval rules are excluded."), true)}
              {choice("index", t("Session list"), t("Includes names, IDs and dates for up to 2,000 loaded sessions on the selected computer."), target.index)}
              {choice("conversation", t("Current session text"), target.body
                ? t("Conversation text from the active branch, including tool output. Limited to 500,000 characters.")
                : t("Select a device first, then open an active session."), target.body)}
              {(selected?.conversation || selected?.index) && (
                <p className="privacy-subject">
                  {relay.selectedDevice?.name}
                  {selected.conversation && target.live && !prefs.privacyMode && <span>{target.live.name || target.live.id}</span>}
                </p>
              )}
            </>
          ) : (
            <>
              <strong>{t("Review settings")}</strong>
              <p>{changes.length ? t("Only these local preferences will change. Conversations are not imported.") : t("No preferences would change.")}</p>
              {panel.omitted && <p>{t("Some fields were skipped. Device-specific settings and permissions stay unchanged.")}</p>}
              {changes.length > 0 && (
                <ul className="privacy-changes" tabIndex={0}>
                  {changes.map(({ id, label, before, after }) => (
                    <li key={id}>
                      <span>{label}</span>
                      <span><del>{before}</del> → <b>{after}</b></span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          {error && !stale && <p role="alert">{error}</p>}
          <div className="privacy-buttons">
            <Button title={t("Cancel")} onClick={close} />
            {!stale && (panel.kind === "export"
              ? <Button title={busy ? t("Exporting…") : t("Download selected data")} tone="primary"
                  disabled={busy || !canDownload} onClick={() => void download()} />
              : <Button title={t("Apply settings")} tone="primary" disabled={!changes.length} onClick={apply} />)}
          </div>
        </div>
      )}
      <Bar title={t("Session list")}>
        <Button title={t("Show hidden sessions")}
          hint={t("Restore sessions hidden in this browser for the selected device. Archived sessions stay archived.")}
          disabled={!relay.selectedDeviceId} onClick={showHidden} />
      </Bar>
      <Bar title={t("Local cache")} description={CACHE_HINT}>
        <Button title={t("Clear cache")} hint={CACHE_HINT} onClick={clearCache} />
      </Bar>
    </>
  )
}
