import { useEffect, useRef, useState } from "react"
import { PiDevicePairing } from "@/components/pi/shell"
import { PiButton, PiDialog, usePiStatic, type PiDevice } from "@/components/pi/shared"
import { useNow } from "@/pi/hooks/useNow"
import { sortShellDevices } from "@/shell/deviceStripModel"
import {
  ADMIN_TOKEN_COPY,
  adminTokenErrorText,
  adminTokenReady,
  canRevoke,
  COPY,
  errorCode,
  registrationTarget,
} from "@/relay/devices"
import { closePiDialog, PI_UI_IDS, piDialogOf, piLayoutOf, type PiContainerProps } from "./types"
import { t, tpl } from "../../i18n/index.ts"

type Pair = { code: string; expiresAt: number; pairRef: string }

// Only the mounted dialog can display a secret. A new grant, account or
// relay boot also starts a new dialog with no visible code or revoke arm.
function PairingBody(props: PiContainerProps) {
  const { relay, variant } = props
  const isStatic = usePiStatic()
  const [pair, setPair] = useState<Pair | null>(null)
  const ticket = relay.pairingTicket
  const now = useNow(pair || ticket?.expiresAt ? 1000 : 0)
  const [creating, setCreating] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState("")
  const [armed, setArmed] = useState<string | null>(null)
  const [revoking, setRevoking] = useState<string | null>(null)
  const [platform, setPlatform] = useState<"unix" | "windows">("unix")
  // Reset to true on mount: dev StrictMode unmounts then remounts; setting false only in cleanup would leave "Generating..." stuck forever
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const signed = relay.viewerGrant.mode === "signature"
  const saved = signed || adminTokenReady(relay.adminToken)
  const ready = saved && !editing && (isStatic || relay.viewerGrant.mode !== "offline")
  const { adminToken, createPairCode } = relay
  const pairRef = pair?.pairRef ?? ticket?.pairRef
  const paired = pairRef ? relay.devices.find(d => d.paired && d.pairRef === pairRef) : undefined
  const live = !!ticket && !paired && (!ticket.expiresAt || ticket.expiresAt > now)
  const visible = ready && pair && pair.expiresAt > now && !paired ? pair : null
  const run = async (cancel: boolean) => {
    if (creating || !ready || relay.pairingBusy) return
    setCreating(true)
    setMessage(null)
    setError(null)
    setPair(null)
    try {
      if (cancel && pairRef) {
        const removed = await relay.cancelPairCode(pairRef)
        if (alive.current) setMessage(removed ? t("Pairing code cancelled.") : t("This code is no longer active. Check the device list."))
      } else {
        const next = await createPairCode(visible?.pairRef)
        if (alive.current) setPair(next)
      }
    } catch (e) {
      const code = errorCode(e)
      if (alive.current) setError(code === "result_unknown" ? t("No confirmation received. Retry the same request to check its status.")
        : ["already_applied", "pair_invalid"].includes(code) ? t("This code is no longer active. Check the device list.")
        : code === "pair_expired" ? COPY.pairExpired : adminTokenErrorText(e))
    } finally {
      if (alive.current) setCreating(false)
    }
  }
  useEffect(() => {
    if (!isStatic || !adminTokenReady(adminToken)) return
    let mounted = true
    createPairCode().then(
      next => { if (mounted) setPair(next) },
      e => { if (mounted) setError(adminTokenErrorText(e)) },
    )
    return () => { mounted = false }
  }, [isStatic, adminToken, createPairCode])
  const revoke = async (device: PiDevice) => {
    if (revoking || !ready) return
    if (armed !== registrationTarget(relay.viewerGrant.owner, device)) {
      setArmed(registrationTarget(relay.viewerGrant.owner, device))
      return
    }
    setRevoking(device.id)
    setError(null)
    try {
      await relay.revokeDevice(device.id, device.pairRef)
      if (!alive.current) return
      relay.pushNotice({ level: "success", title: tpl`Revoked “${device.name}”. It must be paired again before it can reconnect` })
      if (alive.current) {
        setArmed(null)
        if (pair?.pairRef && pair.pairRef === device.pairRef) setPair(null)
      }
    } catch (e) {
      if (alive.current) setError(adminTokenErrorText(e))
    } finally {
      if (alive.current) setRevoking(null)
    }
  }
  return (
    <PiDevicePairing
      variant={variant}
      devices={sortShellDevices(relay.devices)}
      pair={visible}
      now={now}
      commandPlatform={platform}
      onCommandPlatformChange={setPlatform}
      admin={{
        saved, signed,
        editing: editing || !saved,
        value: editing || !saved ? draft : "",
        onChange: setDraft,
        onEdit: () => {
          setPair(null)
          setArmed(null)
          setDraft("")
          setEditing(true)
        },
        onSave: () => {
          if (!adminTokenReady(draft)) return
          relay.setAdminToken(draft.trim())
          setDraft("")
          setEditing(false)
        },
        onCancel: () => {
          setDraft("")
          setEditing(false)
        },
        hint: ADMIN_TOKEN_COPY.hint,
        required: ADMIN_TOKEN_COPY.required,
      }}
      flow={{
        creating: creating || relay.pairingBusy,
        resume: live && !visible,
        retryCancel: live && !!ticket?.cancelKey,
        status: message || (!visible && !paired && (ticket?.expiresAt ?? Infinity) <= now ? COPY.pairExpired : null),
        onCancelCode: live && pairRef ? () => void run(true) : undefined,
        pairedName: paired?.name ?? null,
        pairedHint: COPY.pairDone,
        expiredText: COPY.pairExpired,
        onGenerate: () => void run(false),
        error,
      }}
      revoke={{
        armedId: armed ? relay.devices.find(d => registrationTarget(relay.viewerGrant.owner, d) === armed)?.id ?? null : null,
        busyId: revoking,
        canRevoke,
        disabled: !ready,
        onRevoke: (device) => void revoke(device),
        explain: COPY.revokeExplain,
      }}
    />
  )
}

/**
 * Devices and pairing (plan §7.1 device-pairing, lane a): devices / canManageDevices / adminToken / createPairCode / revokeDevice;
 * formatPairCode, pairCommands, and pairRemainText live in components/pi/shell/pairing.ts.
 * Opens via piDialogOf(p)?.id === PI_UI_IDS.pairing (used by Settings, device menu, and no-devices "Pair new device").
 * Desktop PiDialog 560 (overlay slot, dimmed); phone full-height sheet (sheet slot); shows unsupported notice if relay lacks device.token. Renders nothing when closed.
 * Uses sheetLayout on phone when the token input is focused (P6.3).
 */
export function PairingContainer(props: PiContainerProps) {
  const { relay, variant } = props
  const open = piDialogOf(props)?.id === PI_UI_IDS.pairing
  if (!open) return null
  const phone = variant === "phone"
  const close = () => closePiDialog(props)
  return (
    <PiDialog
      title={t("Devices and pairing")}
      viewport={piLayoutOf(variant)}
      width={560}
      onOpenChange={(next) => {
        if (!next) close()
      }}
      footer={
        <PiButton variant={variant} className={phone ? "w-full" : undefined} onClick={close}>{t("Done")}</PiButton>
      }
    >
      {relay.canManageDevices ? (
        <PairingBody key={JSON.stringify([relay.viewerGrant.owner, relay.viewerGrant.mode])} {...props} />
      ) : (
        <p className="m-0 text-(length:--cw-text-md) leading-[20px] text-(--cw-text-2)">{t("This server version does not support device pairing and revocation yet (requires protocol v4). Run deploy/attach.sh on the computer you want to connect (Windows: deploy\\attach.cmd) to open the connection window.")}</p>
      )}
    </PiDialog>
  )
}
