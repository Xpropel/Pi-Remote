import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { X } from "lucide-react"
import { t, tpl } from "../../../i18n/index.ts"
import { commandsReady } from "@/pi/containers/cShared"
import { switchDisplayStateOf } from "@/pi/model/switchSync"
import type { Relay } from "@/relay/useRelay"
import { RoomPolicyEditor, policyEdited, samePolicy, type PolicyDraft } from "@/relay/data/roomPolicy"
import { useSettings } from "../SettingsContext"
import { SettingsSwitch } from "../ui"
import { MobileSwitch } from "../mobile/atoms"
import { APPROVAL_SCOPE_OPTIONS, validateAllowlistCommand } from "./approvalData"
import "./sessionPolicy.css"

/** Unlike project trust and the default tool set, this policy belongs
 * to a running Pi session. Never fall back to the selected computer. */
export function SessionPolicy() {
  const { p: { relay } } = useSettings()
  const room = relay.rooms.find(row => row.id === relay.roomId)
  const address = JSON.stringify([relay.viewerGrant.owner, relay.historyEpoch, relay.draftKey, relay.roomId,
    room?.deviceId, room?.accessRevision, room?.clearedAt, room?.hostRevision])
  return <PolicyPanel key={address} address={address} />
}

function useRoomPolicy(address: string, relay: Relay, ready: boolean) {
  const [editor] = useState(() => new RoomPolicyEditor())
  const view = useSyncExternalStore(editor.subscribe, editor.snapshot, editor.snapshot)
  const live = useRef(relay)
  const grant = relay.viewerGrant
  const room = relay.roomId
  useLayoutEffect(() => { live.current = relay })
  useLayoutEffect(() => {
    if (!ready) return
    const current = () => live.current.settingsSession.current() && live.current.roomId === room &&
      live.current.viewerGrant === grant && commandsReady(live.current) && live.current.browserOnline
    return editor.connect({
      address, grant, current,
      read: () => live.current.runCommand("get_approval_policy", {}, room),
      save: update => live.current.runCommand("set_approval_policy", update, room),
      denied: () => {
        if (current() && live.current.adminAccess === "token") live.current.setAdminToken("")
      },
    })
  }, [ready, room, address, grant, editor])
  return { editor, state: ready && grant === view.grant ? view : null }
}

function CurrentPolicy({ policy }: { policy: PolicyDraft }) {
  return (
    <div className="policy-current">
      <strong>{t("Current policy")}</strong>
      <span>{APPROVAL_SCOPE_OPTIONS.find(option => option.value === policy.scope)?.label}</span>
      {policy.allowlist.length === 0 ? <span>{t("No auto-approve commands added yet")}</span> :
        <ul>{policy.allowlist.map(item => <li key={item}><code>{item}</code></li>)}</ul>}
    </div>
  )
}

function PolicyPanel({ address }: { address: string }) {
  const { p: { relay, variant }, prefs } = useSettings()
  const room = relay.rooms.find(row => row.id === relay.roomId)
  const ready = !!room?.online && commandsReady(relay) && relay.browserOnline &&
    (!relay.roomCryptoStatus || relay.roomCryptoStatus === "ready")
  const { editor, state } = useRoomPolicy(address, relay, ready)
  const [consent, setConsent] = useState<Relay["viewerGrant"] | null>(null)
  const unlocked = consent === relay.viewerGrant
  const [pattern, typePattern] = useState("")
  const [problem, setProblem] = useState("")
  const Switch = variant === "phone" ? MobileSwitch : SettingsSwitch
  const status = switchDisplayStateOf(relay.switchSyncView, relay.viewerIdentity)
  const gate = relay.switchSyncView.approvalGateEnabled
  const phase = state?.phase
  const draft = state?.draft
  const confirmed = state?.confirmed
  const editable = relay.adminAccess !== "required" && (phase === "ready" || phase === "saved")
  const dirty = !!state && policyEdited(state)
  const review = phase === "conflict" || phase === "unknown" || phase === "review"
  const local: PolicyDraft = {
    scope: prefs.approvalScope,
    allowlist: prefs.approvalUseAllowlist ? prefs.approvalAllowlist : [],
  }
  const canImport = (local.scope !== "workspace" || local.allowlist.length > 0) &&
    local.allowlist.every(item => validateAllowlistCommand(item).ok)
  const update = (next: PolicyDraft) => {
    if (!editable || !editor.edit(next)) return
    setProblem("")
  }
  const add = () => {
    if (!draft || !editable) return
    const checked = validateAllowlistCommand(pattern)
    if (!checked.ok) return setProblem(checked.error)
    if (draft.allowlist.includes(checked.value)) return setProblem(t("This command is already on the list."))
    if (draft.allowlist.length >= 64) return setProblem(t("The list can contain up to 64 commands."))
    update({ ...draft, allowlist: [...draft.allowlist, checked.value] })
    typePattern("")
  }
  const title = t("Session policy")
  return (
    <section className="session-policy" data-session-policy={ready ? phase ?? "loading" : "offline"} aria-label={title}>
      <div className="policy-line">
        <h2>{title}</h2>
        {ready && <button type="button" disabled={phase === "loading" || phase === "saving" || !state}
          onClick={() => void editor.read()}>{review ? t("Read latest policy") : phase === "unavailable" ? t("Retry") : t("Refresh")}</button>}
      </div>
      {room && <strong className="policy-room">{room.name || room.label || room.id}</strong>}
      {!ready ? <p role="status">{t("Open a running session to review its approval policy.")}</p> :
        !state || phase === "loading" ? <p role="status">{t("Loading…")}</p> :
        phase === "unavailable" || !draft || !confirmed ? <p role="alert">{t("Unable to read the session policy.")}</p> : (
          <>
            <div className="policy-line">
              <strong>{t("Tool execution approval gate")}</strong>
              {status === "device" && gate != null && (
                <Switch label={t("Tool execution approval gate")} checked={gate} disabled={!editable || (gate && !unlocked)}
                  onChange={checked => relay.updateSwitches({ approvalGate: checked })} />
              )}
            </div>
            <p>{status === "identity-required" ? t("Enable browser identity in “Devices” before you can remotely toggle the approval gate.") :
              status !== "device" || gate == null ? t("Syncing the current session’s approval gate status with the device…") :
                t("The gate changes immediately. Save the access scope and command rules separately.")}</p>
            <div className="policy-line">
              <span>{t("Unlock full access and allow turning off the approval gate")}</span>
              <Switch label={t("High-risk unlock")} checked={unlocked} disabled={!editable} onChange={value => setConsent(value ? relay.viewerGrant : null)} />
            </div>

            {review && <div role="alert">
              {phase === "unknown" ? t("Approval settings were not confirmed. Check them before continuing.") :
                t("The policy changed on the computer. Review it before saving your draft.")}
            </div>}
            {phase === "review" && (
              <>
                <CurrentPolicy policy={confirmed} />
                <div className="policy-line">
                  <button type="button" onClick={() => editor.resolve("current")}>{t("Use current policy")}</button>
                  <button type="button" onClick={() => editor.resolve("draft")}>{t("Keep my draft")}</button>
                </div>
              </>
            )}
            {dirty && <strong>{t("Your draft")}</strong>}
            <fieldset disabled={!editable}>
              <legend>{t("What can it access?")}</legend>
              {APPROVAL_SCOPE_OPTIONS.map(option => (
                <label key={option.value}>
                  <input type="radio" name="policy-scope" value={option.value} aria-label={option.label}
                    checked={draft.scope === option.value} disabled={option.value === "full" && !unlocked}
                    onChange={() => update({ ...draft, scope: option.value })} />
                  <span>{option.label}<small>{option.description}</small></span>
                </label>
              ))}
            </fieldset>
            <strong>{t("Auto-approve command list")}</strong>
            <p>{t("Command exceptions apply only to this session and cannot override read-only access.")}</p>
            {!draft.allowlist.length ? <p>{t("No auto-approve commands added yet")}</p> : (
              <ul className="policy-rules">
                {draft.allowlist.map(command => (
                  <li key={command} className="policy-line">
                    <code>{command}</code>
                    <button type="button" disabled={!editable} aria-label={tpl`Remove ${command}`}
                      onClick={() => update({ ...draft, allowlist: draft.allowlist.filter(item => item !== command) })}>
                      <X size={15} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <form className="policy-line" onSubmit={event => { event.preventDefault(); add() }}>
              <input type="text" value={pattern} disabled={!editable} autoComplete="off" autoCapitalize="off"
                autoCorrect="off" spellCheck={false} aria-label={t("Add auto-approve command")}
                placeholder={t("For example, git status or npm run test")}
                onPaste={event => {
                  // Single-line inputs would silently join pasted lines.
                  const text = event.clipboardData.getData("text/plain")
                  if (text.includes("\n") || text.includes("\r")) {
                    event.preventDefault()
                    setProblem(t("Command pattern cannot contain control characters or line breaks"))
                  }
                }}
                onChange={event => { typePattern(event.target.value); setProblem("") }} />
              <button type="submit" disabled={!editable || !pattern}>{t("Add")}</button>
            </form>
            {problem && <p role="alert">{problem}</p>}
            {canImport && !dirty && !samePolicy(local, draft) && (
              <button type="button" disabled={!editable || !!pattern}
                onClick={() => update(local)}>{t("Use saved browser settings as draft")}</button>
            )}
            {dirty && pattern && <p>{t("Add the command or clear the field before saving.")}</p>}
            <div className="policy-line policy-save">
              {dirty && editable ? <button type="button" onClick={() => update(confirmed)}>{t("Cancel")}</button> :
                phase === "saved" ? <span role="status">{t("Saved")}</span> : null}
              <button type="button" data-policy-save="" disabled={!editable || !dirty || !!pattern || (draft.scope === "full" && !unlocked)}
                onClick={() => void editor.save()}>{phase === "saving" ? t("Saving…") : t("Save session policy")}</button>
            </div>
          </>
        )}
    </section>
  )
}
