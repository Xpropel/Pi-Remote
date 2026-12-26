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
  newlyPaired,
  pairBaseline,
} from "@/relay/devices"
import { closePiDialog, PI_UI_IDS, piDialogOf, piLayoutOf, type PiContainerProps } from "./types"
import { t, tpl } from "../../i18n/index.ts"

type Pair = { code: string; expiresAt: number; pairRef?: string; baseline: Record<string, boolean> }

/**
 * Dialog content (mounted only while open: pairing code and revoke arm state belong to this open session and reset on close).
 * Mirrors legacy chat/dialogs.tsx DevicesDialog: admin token is stored locally only (relay.adminToken / setAdminToken, never logged);
 * generate pairing code (pair_create) -> countdown -> switches to "Paired" once the new device appears in roster (pairBaseline / newlyPaired); revoke requires two clicks.
 */
function PairingBody(props: PiContainerProps) {
  const { relay, variant } = props
  const isStatic = usePiStatic()
  const [pair, setPair] = useState<Pair | null>(null)
  const now = useNow(pair ? 1000 : 30_000)
  const [creating, setCreating] = useState(false)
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
  const saved = adminTokenReady(relay.adminToken)
  const ready = saved && !editing
  const { adminToken, createPairCode, devices } = relay
  const generate = async () => {
    if (creating || !ready) return
    setCreating(true)
    setError(null)
    const baseline = pairBaseline(devices)
    try {
      const next = await createPairCode(adminToken, pair?.pairRef)
      if (alive.current) setPair({ ...next, baseline })
    } catch (e) {
      if (alive.current) setError(adminTokenErrorText(e))
    } finally {
      if (alive.current) setCreating(false)
    }
  }
  // Static mode (#/live visual compare) matches gallery layout: generates one code on mount when admin token is already saved
  useEffect(() => {
    if (!isStatic || !adminTokenReady(adminToken)) return
    let live = true
    const baseline = pairBaseline(devices)
    createPairCode(adminToken).then(
      (next) => {
        if (live) setPair({ ...next, baseline })
      },
      (e) => {
        if (live) setError(adminTokenErrorText(e))
      },
    )
    return () => {
      live = false
    }
  }, [isStatic, adminToken, createPairCode, devices])
  const revoke = async (device: PiDevice) => {
    if (revoking || !ready) return
    if (armed !== device.id) {
      setArmed(device.id)
      return
    }
    setRevoking(device.id)
    setError(null)
    try {
      await relay.revokeDevice(device.id, relay.adminToken)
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
  const paired = !pair ? null : pair.pairRef
    ? relay.devices.find(d => d.paired && d.pairRef === pair.pairRef)
    : newlyPaired(pair.baseline, relay.devices) // legacy relay without receipts
  return (
    <PiDevicePairing
      variant={variant}
      devices={sortShellDevices(relay.devices)}
      pair={pair}
      now={now}
      commandPlatform={platform}
      onCommandPlatformChange={setPlatform}
      admin={{
        saved,
        editing: editing || !saved,
        value: editing || !saved ? draft : "",
        onChange: setDraft,
        onEdit: () => {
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
        creating,
        pairedName: paired?.name ?? null,
        pairedHint: COPY.pairDone,
        expiredText: COPY.pairExpired,
        onGenerate: () => void generate(),
        error,
      }}
      revoke={{
        armedId: armed,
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
        <PairingBody {...props} />
      ) : (
        <p className="m-0 text-(length:--cw-text-md) leading-[20px] text-(--cw-text-2)">{t("This server version does not support device pairing and revocation yet (requires protocol v4). Run deploy/attach.sh on the computer you want to connect (Windows: deploy\\attach.cmd) to open the connection window.")}</p>
      )}
    </PiDialog>
  )
}
