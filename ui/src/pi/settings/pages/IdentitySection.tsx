/**
 * Settings > Devices: viewer identity + authorized viewers (design A phase 2).
 *
 * Two groups mounted inside the Devices page:
 * - "Viewer identity": this browser's identity state machine (none ->
 *   not-registered error / waiting for the content key -> ready), the enable
 *   flow with the mandatory unrecoverable-history warning, the passphrase
 *   backup export / import forms (section 6.2 tier 3), and the recovery
 *   actions (re-register, forget this identity) so a refused or unfinished
 *   registration is never a dead end. Both recovery actions are also
 *   offered in the ready state: re-register repairs a drifted roster entry
 *   in place, and forget goes through the same confirmation panel whose
 *   warning states that an unbacked-up ACK copy is lost with the identity.
 * - "Authorized viewers": the account roster from the relay's viewer_list,
 *   with a revoke action whose confirmation states plainly that revocation
 *   removes access only -- the ACK copy stays valid until an ACK rotation.
 *
 * All key material flows through the identity bridge (identityApi.ts); this
 * component never touches IndexedDB or the socket itself. The passphrase and
 * the raw ACK are held only in local variables / form state for the duration
 * of one submit, are cleared immediately afterwards, and are never logged,
 * persisted, or sent anywhere.
 */
import { useRegistrationToken } from "@/pi/settings/pages/RegistrationToken"
import { useCallback, useEffect, useRef, useState } from "react"
import { KeyRound, MonitorSmartphone, ShieldCheck } from "lucide-react"
import { useSettings } from "../SettingsContext"
import { SettingsGroup, SettingsNote, SettingsRow } from "../ui"
import { downloadTextFile } from "./dataTools"
import {
  createIdentityBackup,
  IdentityBackupError,
  openIdentityBackup,
  parseIdentityBackup,
  serializeIdentityBackup,
  BACKUP_PASSPHRASE_MIN_LENGTH,
  type IdentityBackupPackage,
} from "./identityBackup"
import {
  authorizedViewerRowsOf,
  backupStatusTextOf,
  formatFingerprintText,
  identityStateViewOf,
  isSelfViewerRow,
  registrationErrorTextOf,
  viewerStatusTextOf,
  IDENTITY_BACKUP_RECOMMENDATION,
  IDENTITY_ENABLE_INTRO,
  IDENTITY_INSECURE_CONTEXT_NOTE,
  IDENTITY_NOT_REGISTERED_TEXT,
  IDENTITY_PHASE_NOTE,
  IDENTITY_UNRECOVERABLE_WARNING,
  IDENTITY_WAITING_ACK_TEXT,
  VIEWERS_ADMIN_ONLY_TEXT,
  VIEWERS_UNSUPPORTED_TEXT,
  VIEWER_REVOKE_ACK_NOTICE,
  viewerRosterAdminOnlyOf,
  type AuthorizedViewerRow,
  type IdentityStateView,
} from "./identityLogic"
import { loadIdentityBridge, type IdentityBridge } from "./identityApi"
import { lastOnlineTextOf } from "./devicesLogic"
import { t, tpl } from "../../../i18n/index.ts"

type PanelKind = "none" | "enable" | "export" | "import" | "forget"

type RosterState =
  | { phase: "loading" }
  | { phase: "unsupported" }
  | { phase: "admin-only" }
  | { phase: "error"; text: string }
  | { phase: "ready"; rows: AuthorizedViewerRow[] }

function errorTextOf(error: unknown): string {
  if (error instanceof IdentityBackupError) {
    switch (error.code) {
      case "open_failed":
        return t("Incorrect password, or the backup file is corrupted.")
      case "bad_format":
        return t("This is not a valid identity backup file.")
      case "unsupported_version":
        return t("This backup is from a version that is not supported by the current version.")
      case "bad_params":
        return t("Invalid backup parameters; the file may be corrupted.")
      case "weak_passphrase":
        return tpl`Password must be at least ${BACKUP_PASSPHRASE_MIN_LENGTH} characters.`
      case "no_webcrypto":
        return t("WebCrypto is unavailable in this browser, so the backup cannot be processed.")
      default:
        return t("Backup processing failed.")
    }
  }
  return error instanceof Error ? error.message : String(error)
}

export function IdentitySection() {
  const { p, act } = useSettings()
  const relayRef = useRef(p.relay)
  relayRef.current = p.relay
  const [bridge, setBridge] = useState<IdentityBridge | null | undefined>(undefined)
  const [view, setView] = useState<IdentityStateView | null>(null)
  const [stateError, setStateError] = useState<string | null>(null)
  const [roster, setRoster] = useState<RosterState>({ phase: "loading" })
  const [panel, setPanel] = useState<PanelKind>("none")
  const [justEnabled, setJustEnabled] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const now = Date.now()

  const refreshRoster = useCallback(async (active: IdentityBridge) => {
    if (!active.listViewers) {
      setRoster({ phase: "unsupported" })
      return
    }
    try {
      const raw = await active.listViewers()
      setRoster({ phase: "ready", rows: authorizedViewerRowsOf(raw) })
    } catch (error) {
      setRoster(viewerRosterAdminOnlyOf(error) ? { phase: "admin-only" } : { phase: "error", text: errorTextOf(error) })
    }
  }, [])

  const refresh = useCallback(
    async (active: IdentityBridge) => {
      try {
        setView(identityStateViewOf(await active.getState()))
        setStateError(null)
      } catch (error) {
        setStateError(errorTextOf(error))
      }
      await refreshRoster(active)
    },
    [refreshRoster],
  )

  useEffect(() => {
    let cancelled = false
    void loadIdentityBridge(relayRef.current).then((loaded) => {
      if (cancelled) return
      setBridge(loaded)
      if (loaded) void refresh(loaded)
      else setRoster({ phase: "unsupported" })
    })
    return () => {
      cancelled = true
    }
  }, [refresh])

  // A3-F2 / A3-F3: state and roster used to be read only on mount and after
  // this section's own actions. Enabling identity reconnects the socket for
  // key auth, so the immediate post-enable read raced the reconnect and its
  // error stuck for the whole session; an ACK delivered later never updated
  // the page either. Re-read whenever the relay reports a new auth or
  // identity state. The mount load above covers the first signal.
  const relayIdentity = p.relay.viewerIdentity
  const identitySignal = [
    p.relay.authed ? "authed" : "unauthed",
    relayIdentity?.registered ? "registered" : "unregistered",
    relayIdentity?.hasAck ? "ack" : "no-ack",
    relayIdentity?.ackFp ?? "",
    relayIdentity?.keyFp ?? "",
  ].join("|")
  const seenSignalRef = useRef<string | null>(null)
  useEffect(() => {
    if (seenSignalRef.current === null) {
      seenSignalRef.current = identitySignal
      return
    }
    if (seenSignalRef.current === identitySignal) return
    seenSignalRef.current = identitySignal
    if (bridge) void refresh(bridge)
  }, [identitySignal, bridge, refresh])

  const phase = bridge === undefined ? "loading" : bridge === null ? "unavailable" : (view?.phase ?? "none")

  /* ---------------- enable ---------------- */

  const registration = useRegistrationToken(p.relay.adminToken || "", false)
  const [enableAcked, setEnableAcked] = useState(false)
  const enableIdentity = async () => {
    if (!bridge || busy) return
    setBusy("enable")
    try {
      await bridge.enable(registration.token || undefined)
      registration.clear()
      setPanel("none")
      setEnableAcked(false)
      setJustEnabled(true)
      await refresh(bridge)
      act.notify(t("Viewer identity enabled. This browser will use a key to sign in from now on."))
    } catch (error) {
      if (viewerRosterAdminOnlyOf(error)) registration.reject()
      act.notify(tpl`Enable failed: ${errorTextOf(error)}`, "bad")
    } finally {
      setBusy(null)
    }
  }

  /* ---------------- backup export ---------------- */

  const [exportPass, setExportPass] = useState("")
  const [exportPass2, setExportPass2] = useState("")
  const [exportError, setExportError] = useState<string | null>(null)
  const runExport = async () => {
    if (!bridge || busy) return
    setExportError(null)
    if (exportPass.length < BACKUP_PASSPHRASE_MIN_LENGTH) {
      setExportError(tpl`Password must be at least ${BACKUP_PASSPHRASE_MIN_LENGTH} characters.`)
      return
    }
    if (exportPass !== exportPass2) {
      setExportError(t("The passwords do not match."))
      return
    }
    setBusy("export")
    let ack: Uint8Array | null = null
    try {
      ack = await bridge.exportAck()
      if (!ack) {
        setExportError(t("This device has no content key yet, so a backup cannot be created."))
        return
      }
      const pkg = await createIdentityBackup({
        ack,
        passphrase: exportPass,
        meta: { accountId: view?.accountId ?? undefined, viewerId: view?.viewerId ?? undefined },
      })
      const day = new Date(pkg.createdAt).toISOString().slice(0, 10)
      const ok = downloadTextFile(`pi-remote-identity-backup-${day}.json`, serializeIdentityBackup(pkg))
      if (!ok) {
        setExportError(t("The browser blocked the download. Check your download settings and try again."))
        return
      }
      await bridge.markBackedUp(pkg.createdAt, pkg.ackFp)
      setExportPass("")
      setExportPass2("")
      setPanel("none")
      setJustEnabled(false)
      await refresh(bridge)
      act.notify(t("Password-protected backup created and downloaded. Store the file and password separately."))
    } catch (error) {
      setExportError(errorTextOf(error))
    } finally {
      // The exported ACK copy must not linger in this component's memory.
      ack?.fill(0)
      setBusy(null)
    }
  }

  /* ---------------- backup import ---------------- */

  const fileInput = useRef<HTMLInputElement | null>(null)
  const [importPkg, setImportPkg] = useState<IdentityBackupPackage | null>(null)
  const [importName, setImportName] = useState<string | null>(null)
  const [importPass, setImportPass] = useState("")
  const [importError, setImportError] = useState<string | null>(null)
  const pickImportFile = async (file: File | null) => {
    setImportError(null)
    setImportPkg(null)
    setImportName(null)
    if (!file) return
    try {
      const pkg = parseIdentityBackup(await file.text())
      setImportPkg(pkg)
      setImportName(file.name)
    } catch (error) {
      setImportError(errorTextOf(error))
    }
  }
  const runImport = async () => {
    if (!bridge || !importPkg || busy) return
    setImportError(null)
    setBusy("import")
    let opened: { ack: Uint8Array } | null = null
    try {
      opened = await openIdentityBackup(importPkg, importPass)
      await bridge.importAck(opened.ack, view?.ackFp ?? null)
      setImportPass("")
      setImportPkg(null)
      setImportName(null)
      setPanel("none")
      await refresh(bridge)
      act.notify(t("Content key restored from backup"))
    } catch (error) {
      setImportError(errorTextOf(error))
    } finally {
      opened?.ack.fill(0)
      setBusy(null)
    }
  }

  /* ---------------- forget (recovery) ---------------- */

  const runForget = async () => {
    if (!bridge?.forget || busy) return
    setBusy("forget")
    try {
      await bridge.forget()
      setPanel("none")
      setJustEnabled(false)
      await refresh(bridge)
      act.notify(t("Local identity forgotten. Local key and content key copies cleared."))
    } catch (error) {
      act.notify(tpl`Failed to forget local identity: ${errorTextOf(error)}`, "bad")
    } finally {
      setBusy(null)
    }
  }

  /* ---------------- revoke ---------------- */

  const [revokeTarget, setRevokeTarget] = useState<AuthorizedViewerRow | null>(null)
  const runRevoke = async () => {
    if (!bridge?.revokeViewer || !revokeTarget || busy) return
    setBusy("revoke")
    try {
      await bridge.revokeViewer(revokeTarget.viewerId)
      setRevokeTarget(null)
      await refreshRoster(bridge)
      act.notify(tpl`Sign-in access revoked for viewer “${revokeTarget.name}”`)
    } catch (error) {
      act.notify(tpl`Revocation failed: ${errorTextOf(error)}`, "bad")
    } finally {
      setBusy(null)
    }
  }

  /* ---------------- render ---------------- */

  return (
    <>
      <SettingsGroup label={t("Viewer identity")} tooltip={IDENTITY_PHASE_NOTE}>
        {phase === "loading" ? (
          <div className="settings-row">
            <span className="settings-device-empty">{t("Reading local identity status…")}</span>
          </div>
        ) : null}

        {phase === "unavailable" ? (
          <div className="settings-row">
            <span className="settings-device-empty">{t("Identity core is not connected in this version. This feature is not available yet; upgrade to a version with identity core to enable it.")}</span>
          </div>
        ) : null}

        {stateError ? (
          <div className="settings-row">
            <span className="settings-identity-error">{t("Failed to read identity status:")}{stateError}</span>
          </div>
        ) : null}

        {relayIdentity?.keyMismatch && <p role="alert" className="settings-identity-error">{t("Content keys differ. Your saved keys are unchanged. Check the fingerprints in Settings.")}</p>}
        {phase === "none" ? (
          <>
            <SettingsRow title={t("Local viewer identity")} tooltip={IDENTITY_ENABLE_INTRO}>
              <button
                type="button"
                className="settings-device-action"
                disabled={busy !== null || view?.webCryptoSupported === false}
                onClick={() => { registration.clear(); setPanel(panel === "enable" ? "none" : "enable") }}
              >{t("Enable viewer identity")}</button>
            </SettingsRow>
            {view?.webCryptoSupported === false ? <SettingsNote>{IDENTITY_INSECURE_CONTEXT_NOTE}</SettingsNote> : null}
            {view?.webCryptoSupported !== false && panel === "enable" ? (
              <div className="settings-identity-panel" data-settings-identity-panel="enable">
                {registration.field}
                <p className="settings-identity-warning">{IDENTITY_UNRECOVERABLE_WARNING}</p>
                <label className="settings-identity-check">
                  <input type="checkbox" checked={enableAcked} onChange={(event) => setEnableAcked(event.target.checked)} />
                  <span>{t("I understand the risk of losing my encrypted history.")}</span>
                </label>
                <div className="settings-identity-actions">
                  <button type="button" className="settings-device-action" onClick={() => { registration.clear(); setPanel("none") }}>{t("Cancel")}</button>
                  <button
                    type="button"
                    className="settings-device-action is-danger"
                    disabled={!enableAcked || busy !== null || registration.missing}
                    onClick={() => void enableIdentity()}
                  >
                    {busy === "enable" ? t("Generating keys…") : t("Confirm enable")}
                  </button>
                </div>
              </div>
            ) : null}
          </>
        ) : null}

        {phase === "not-registered" || phase === "waiting-ack" || phase === "ready" ? (
          <>
            <div className="settings-device-row" data-settings-identity={phase}>
              <span className="settings-device-icon" aria-hidden="true">
                <ShieldCheck size={19} strokeWidth={1.7} />
              </span>
              <span className="settings-device-meta">
                <span className="settings-device-name">{t("Local viewer identity")}</span>
                <span className="settings-device-status">
                  <span>{t("Identity fingerprint")}</span>
                  <span className="settings-identity-fp">{formatFingerprintText(view?.keyFp)}</span>
                </span>
                {phase === "ready" ? (
                  <span className="settings-device-status">
                    <span>{t("Content key fingerprint")}</span>
                    <span className="settings-identity-fp">{formatFingerprintText(view?.ackFp)}</span>
                    {/* The separator belongs to the backup status after it:
                        keep both in one unbreakable flex item so a wrap
                        moves the whole group to the next line instead of
                        stranding the separator at the end of the
                        fingerprint line. */}
                    <span className="settings-identity-backup">
                      <span className="settings-device-sep">·</span>
                      <span>{backupStatusTextOf(view as IdentityStateView)}</span>
                      {view?.backedUpAt ? <span>{t("(")}{lastOnlineTextOf(view.backedUpAt, now)}{t(")")}</span> : null}
                    </span>
                  </span>
                ) : null}
              </span>
              <span className="settings-device-actions">
                {/* Re-register stays available in the ready state too: a
                    registration that drifted (relay rebuilt, roster lost)
                    must be repairable without forgetting the identity. */}
                {phase === "not-registered" || phase === "ready" ? (
                  <button
                    type="button"
                    className="settings-device-action"
                    disabled={busy !== null || (phase === "not-registered" && registration.missing)}
                    onClick={() => void enableIdentity()}
                  >
                    {busy === "enable" ? t("Registering…") : t("Register again")}
                  </button>
                ) : null}
                {phase === "ready" ? (
                  <button
                    type="button"
                    className="settings-device-action"
                    disabled={busy !== null}
                    onClick={() => setPanel(panel === "export" ? "none" : "export")}
                  >{t("Export backup")}</button>
                ) : null}
                <button
                  type="button"
                  className="settings-device-action"
                  disabled={busy !== null}
                  onClick={() => setPanel(panel === "import" ? "none" : "import")}
                >{t("Import backup")}</button>
                {/* Forget is offered in every live phase, ready included:
                    the shared confirmation panel below carries the
                    ACK-loss warning, so the ready state needs no weaker
                    path to the same destructive action. */}
                {phase === "not-registered" || phase === "waiting-ack" || phase === "ready" ? (
                  <button
                    type="button"
                    className="settings-device-action"
                    disabled={busy !== null || !bridge?.forget}
                    title={bridge?.forget ? undefined : t("This connection does not support forgetting the local identity")}
                    onClick={() => setPanel(panel === "forget" ? "none" : "forget")}
                  >{t("Forget local identity")}</button>
                ) : null}
              </span>
            </div>

            {(phase === "not-registered" || (phase === "ready" && registration.rejected)) && registration.field}
                {phase === "not-registered" && view ? (
              <div className="settings-row">
                <span className="settings-identity-error">
                  {registrationErrorTextOf(view)}
                  {IDENTITY_NOT_REGISTERED_TEXT}
                </span>
              </div>
            ) : null}

            {phase === "waiting-ack" ? (
              <div className="settings-row">
                <span className="settings-identity-waiting">{IDENTITY_WAITING_ACK_TEXT}</span>
              </div>
            ) : null}

            {panel === "forget" ? (
              <div className="settings-identity-panel" data-settings-identity-panel="forget">
                <p>{t("Forgetting the local identity will remove the identity key and content key copy from this browser, returning it to the disabled state. You can then enable it again to generate a completely new key pair.")}</p>
                <p className="settings-identity-warning">{t("Note: If there are no other copies of this content key (a password-protected backup or another device holding it), history encrypted with it can no longer be decrypted. If the relay service roster contains a registration for this device, this action will not affect it; revoke it separately in the roster below if needed.")}</p>
                <div className="settings-identity-actions">
                  <button type="button" className="settings-device-action" onClick={() => setPanel("none")}>{t("Cancel")}</button>
                  <button
                    type="button"
                    className="settings-device-action is-danger"
                    disabled={busy !== null || !bridge?.forget}
                    onClick={() => void runForget()}
                  >
                    {busy === "forget" ? t("Clearing…") : t("Confirm forgetting local identity")}
                  </button>
                </div>
              </div>
            ) : null}

            {justEnabled && phase === "ready" ? (
              <div className="settings-identity-panel" data-settings-identity-panel="backup-recommendation">
                <p>{IDENTITY_BACKUP_RECOMMENDATION}</p>
                <div className="settings-identity-actions">
                  <button type="button" className="settings-device-action" onClick={() => setJustEnabled(false)}>{t("Maybe later")}</button>
                  <button type="button" className="settings-device-action" onClick={() => setPanel("export")}>{t("Create a password-protected backup now")}</button>
                </div>
              </div>
            ) : null}

            {panel === "export" && phase === "ready" ? (
              <div className="settings-identity-panel" data-settings-identity-panel="export">
                <p>{t("Set a password for the backup. The backup file contains only the content key, encrypted with this password; nobody who gets the file can decrypt it without the password. The password itself will not be saved or sent anywhere.")}</p>
                <label className="settings-identity-field">
                  <span>{t("Backup password (at least ")}{BACKUP_PASSPHRASE_MIN_LENGTH}{t(" characters)")}</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={exportPass}
                    onChange={(event) => setExportPass(event.target.value)}
                  />
                </label>
                <label className="settings-identity-field">
                  <span>{t("Enter again")}</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={exportPass2}
                    onChange={(event) => setExportPass2(event.target.value)}
                  />
                </label>
                {exportError ? <p className="settings-identity-error">{exportError}</p> : null}
                <div className="settings-identity-actions">
                  <button type="button" className="settings-device-action" onClick={() => setPanel("none")}>{t("Cancel")}</button>
                  <button
                    type="button"
                    className="settings-device-action"
                    disabled={busy !== null}
                    onClick={() => void runExport()}
                  >
                    {busy === "export" ? t("Generating…") : t("Generate and download backup")}
                  </button>
                </div>
              </div>
            ) : null}

            {panel === "import" ? (
              <div className="settings-identity-panel" data-settings-identity-panel="import">
                <p>{t("Select an identity backup file and enter the password you set for it. The content key will be restored to this device. After a successful restore, the content key fingerprints on this device and in the backup will match.")}{phase === "ready" ? t("Note: This device already has a content key. Importing will replace it.") : ""}
                </p>
                <div className="settings-identity-actions is-start">
                  <button type="button" className="settings-device-action" onClick={() => fileInput.current?.click()}>{t("Choose backup file")}</button>
                  {importName ? <span className="settings-identity-file-name">{importName}</span> : null}
                  {importPkg ? (
                    <span className="settings-identity-fp">{t("Content key fingerprint ")}{formatFingerprintText(importPkg.ackFp)}</span>
                  ) : null}
                </div>
                <label className="settings-identity-field">
                  <span>{t("Backup password")}</span>
                  <input
                    type="password"
                    autoComplete="off"
                    value={importPass}
                    onChange={(event) => setImportPass(event.target.value)}
                  />
                </label>
                {importError ? <p className="settings-identity-error">{importError}</p> : null}
                <div className="settings-identity-actions">
                  <button type="button" className="settings-device-action" onClick={() => setPanel("none")}>{t("Cancel")}</button>
                  <button
                    type="button"
                    className="settings-device-action"
                    disabled={!importPkg || !importPass || busy !== null}
                    onClick={() => void runImport()}
                  >
                    {busy === "import" ? t("Restoring…") : t("Import and restore content key")}
                  </button>
                </div>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".json,application/json"
                  className="settings-identity-file"
                  tabIndex={-1}
                  aria-hidden="true"
                  onChange={(event) => {
                    void pickImportFile(event.target.files?.[0] ?? null)
                    event.target.value = ""
                  }}
                />
              </div>
            ) : null}
          </>
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        label={t("Authorized viewers")}
        tooltip={t("The viewer registry only stores public keys (public data). Private keys and content keys are never sent to the relay.")}
      >
        {roster.phase === "loading" ? (
          <div className="settings-row">
            <span className="settings-device-empty">{t("Reading viewer registry…")}</span>
          </div>
        ) : null}
        {roster.phase === "unsupported" ? (
          <div className="settings-row">
            <span className="settings-device-empty">{VIEWERS_UNSUPPORTED_TEXT}</span>
          </div>
        ) : null}
        {roster.phase === "admin-only" ? (
          <div className="settings-row">
            <span className="settings-device-empty">{VIEWERS_ADMIN_ONLY_TEXT}</span>
          </div>
        ) : null}
        {roster.phase === "error" ? (
          <div className="settings-row">
            <span className="settings-identity-error">{t("Failed to read viewer registry:")}{roster.text}</span>
          </div>
        ) : null}
        {roster.phase === "ready" && roster.rows.length === 0 ? (
          <div className="settings-row">
            <span className="settings-device-empty">{t("No viewer identities have been registered yet")}</span>
          </div>
        ) : null}
        {roster.phase === "ready"
          ? roster.rows.map((row) => {
              const self = view ? isSelfViewerRow(row, view) : false
              return (
                <div className="settings-device-row" key={row.viewerId} data-settings-viewer={row.viewerId}>
                  <span className="settings-device-icon" aria-hidden="true">
                    {row.admin ? <KeyRound size={19} strokeWidth={1.7} /> : <MonitorSmartphone size={19} strokeWidth={1.7} />}
                  </span>
                  <span className="settings-device-meta">
                    <span className="settings-device-name">
                      {row.name}
                      {self ? <span className="settings-device-default">{t("Current browser")}</span> : null}
                    </span>
                    <span className="settings-device-status">
                      <span>{viewerStatusTextOf(row, now)}</span>
                      <span className="settings-device-sep">·</span>
                      <span className="settings-identity-fp">{formatFingerprintText(row.keyFp)}</span>
                    </span>
                  </span>
                  <span className="settings-device-actions">
                    {!row.revoked && !self ? (
                      <button
                        type="button"
                        className="settings-device-action is-danger"
                        disabled={busy !== null || !bridge?.revokeViewer}
                        title={bridge?.revokeViewer ? undefined : t("The current connection does not support revoking viewers")}
                        onClick={() => setRevokeTarget(row)}
                      >{t("Revoke")}</button>
                    ) : null}
                  </span>
                </div>
              )
            })
          : null}
        {revokeTarget ? (
          <div className="settings-identity-panel" data-settings-identity-panel="revoke">
            <p>{t("Revoke viewer “")}{revokeTarget.name}{t("”? It will no longer be able to log in to this account.")}</p>
            <p className="settings-identity-warning">{VIEWER_REVOKE_ACK_NOTICE}</p>
            <div className="settings-identity-actions">
              <button type="button" className="settings-device-action" onClick={() => setRevokeTarget(null)}>{t("Cancel")}</button>
              <button
                type="button"
                className="settings-device-action is-danger"
                disabled={busy !== null}
                onClick={() => void runRevoke()}
              >
                {busy === "revoke" ? t("Revoking…") : t("Confirm revocation")}
              </button>
            </div>
          </div>
        ) : null}
      </SettingsGroup>
    </>
  )
}
