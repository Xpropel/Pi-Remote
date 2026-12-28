import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { PiExportDialog, PiForkDialog } from "@/components/pi/composer"
import { PiButton, PiDialog, type PiReturnFocus } from "@/components/pi/shared"
import { PiDeleteDialog, PiRenameDialog } from "@/components/pi/shell"
import { noteSlashCommandUsed } from "@/chat/slashUsage"
import { t, tpl } from "../../i18n/index.ts"
import { currentSessionIntent, reviewedIntent, type SessionIntent } from "../model/sessionActions.ts"
import { bytesLabel, fileBaseName } from "../model/dialogsData.ts"
import { sessionDeleteErrorText } from "../model/sessionMenu.ts"
import { AdminTokenForm } from "../settings/ProfileAccess.tsx"
import { adminTokenErrorText, deviceErrorText, errorCode } from "../../relay/devices.ts"
import type { ExportFormat } from "../../relay/data/sessionFiles.ts"
import { copyToClipboard } from "./cShared"
import { useSessionDownload } from "./useSessionDownload"
import { closePiDialog, PI_UI_IDS, piLayoutOf, type PiContainerProps, type Relay } from "./types"

type FileProps = {
  relay: Relay
  phone: boolean
  intent: SessionIntent
  returnFocus: PiReturnFocus
  onOpenChange: (open: boolean) => void
}

type ExportState =
  | { format: ExportFormat; phase: "ready"; data: Awaited<ReturnType<Relay["exportSessionFile"]>> }
  | { format: ExportFormat; phase: "error"; error: string }

/** A format switch retires the previous read immediately. It must never
 * label or save the prior response as the newly requested format. */
function FileExport({ relay, phone, intent, returnFocus, onOpenChange, review }: FileProps & { review: () => void }) {
  const [format, setFormat] = useState<ExportFormat>("text")
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<ExportState>()
  const read = relay.exportSessionFile
  const { ref } = intent
  useEffect(() => {
    const controller = new AbortController()
    read(ref, format, controller.signal).then(data => {
      if (!controller.signal.aborted) setState({ format, phase: "ready", data })
    }, error => {
      if (controller.signal.aborted) return
      if (errorCode(error) === "revision_conflict") review()
      else setState({ format, phase: "error", error: deviceErrorText(error) })
    })
    return () => controller.abort()
  }, [format, read, ref, attempt, review])

  const view = state?.format === format ? state : undefined
  const data = view?.phase === "ready" ? view.data : undefined
  const base = intent.row.path ? fileBaseName(intent.row.path).replace(/\.jsonl$/i, "") : ref.sessionId
  const ext = format === "jsonl" ? "jsonl" : "txt"
  const download = useSessionDownload(data, `${base}.${ext}`, data?.text, format === "jsonl" ? "application/x-ndjson" : "text/plain")
  return (
    <PiExportDialog
      viewport={phone ? "phone" : "desktop"}
      subtitle={intent.row.title}
      cold
      format={format}
      onFormatChange={next => {
        if (next === format) return
        setState(undefined)
        setFormat(next)
      }}
      text={data?.text}
      chars={data?.chars}
      sizeNote={data ? bytesLabel(data.bytes) : null}
      ext={ext}
      phase={view?.phase ?? "loading"}
      loadError={view?.phase === "error" ? view.error : null}
      onRetry={() => { setState(undefined); setAttempt(n => n + 1) }}
      onCopy={data && (() => void copyToClipboard(data.text).then(ok =>
        relay.notify(ok ? t("Copied") : t("Copy failed. Please select the text manually"), ok ? "warn" : "bad")))}
      {...download}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
    />
  )
}

type Props = PiContainerProps & {
  id: string
  intent: SessionIntent
  returnFocus: PiReturnFocus
  syncDeleteSession: boolean
  deleteReason?: string
  scheduleCount?: number
}

function failureText(error: unknown, deleting: boolean) {
  switch (errorCode(error)) {
    case "admin_required": return adminTokenErrorText(error)
    case "trash_unavailable": return t("Trash is unavailable. The file was not deleted.")
    case "session_running": return t("This session is running. Open it on the computer first.")
    case "already_applied":
    case "result_unknown": return t("Check the session list before trying again. The computer may have already applied this change.")
    default: return deleting ? sessionDeleteErrorText(error) : deviceErrorText(error)
  }
}

export function SessionActionDialog(props: Props) {
  const { id, relay, variant, returnFocus, syncDeleteSession, deleteReason, scheduleCount } = props
  const deleting = id === PI_UI_IDS.delete
  const localOnly = deleting && !syncDeleteSession
  const writing = !localOnly && id !== PI_UI_IDS.export
  const [originalMode] = useState(localOnly)
  const [intent, setIntent] = useState(props.intent)
  const { row, ref, live, trash, point } = intent
  const [review, setReview] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState("")
  const reviewRequired = useCallback(() => setReview(true), [])
  const mounted = useRef(false)
  const lookup = useRef<AbortController | null>(null)
  const phone = variant === "phone"
  const viewport = piLayoutOf(variant)
  const device = relay.devices.find(item => item.id === ref.deviceId)
  const changed = !currentSessionIntent(relay, intent) || originalMode !== localOnly ||
    (deleting && !localOnly && trash !== !!device?.trash)
  useLayoutEffect(() => {
    mounted.current = !changed
    return () => {
      mounted.current = false
      lookup.current?.abort()
    }
  }, [changed])
  const close = () => closePiDialog(props)
  const onOpenChange = (open: boolean) => { if (!open) close() }
  const shell = { viewport, returnFocus, onOpenChange }

  if (changed) {
    return (
      <PiDialog {...shell} title={t("Session changed")} width={360}>
        <p role="alert">{t("The session or deletion options changed. Reopen this dialog to review them.")}</p>
      </PiDialog>
    )
  }

  if (!live && !localOnly && (!ref.fileRevision || review)) {
    const check = async () => {
      if (lookup.current) return
      const controller = new AbortController()
      lookup.current = controller
      setPending(true)
      setFailure("")
      try {
        const latest = await relay.refreshSessionFile(ref, controller.signal)
        if (!mounted.current || controller.signal.aborted) return
        const updated = reviewedIntent(intent, latest)
        if (!updated) throw new Error(t("This session was replaced. Open it again to see the latest copy."))
        setIntent(updated)
        setReview(false)
      } catch (error) {
        if (mounted.current) setFailure(deviceErrorText(error))
      } finally {
        lookup.current = null
        if (mounted.current) setPending(false)
      }
    }
    return (
      <PiDialog {...shell} title={t("Review session")} subtitle={row.title} width={480}
        footer={<PiButton variant={variant} disabled={pending} onClick={() => void check()}>{t("Check latest version")}</PiButton>}>
        <p>{review ? t("The session changed. Review the latest version before continuing.") : t("Wait for the computer to sync this session, then check again.")}</p>
        {failure && <p role="alert">{failure}</p>}
      </PiDialog>
    )
  }

  if (writing && relay.requireAdminForCommands && relay.adminAccess === "required") {
    return (
      <PiDialog {...shell} title={row.title} width={480}>
        <div className={phone ? "profile-access is-phone" : "profile-access"}>
          {failure && <p role="alert">{failure}</p>}
          <AdminTokenForm relay={relay} phone={phone} prompt={t("Admin access is required to change a session.")} />
        </div>
      </PiDialog>
    )
  }

  const run = async (operation: () => Promise<string>) => {
    if (!mounted.current) return
    try {
      const title = await operation()
      if (!mounted.current) return
      relay.pushNotice({ level: "success", title })
      close()
    } catch (error) {
      if (!mounted.current) return
      const code = errorCode(error)
      if (code === "revision_conflict") { setReview(true); return }
      const message = failureText(error, deleting)
      if (code === "admin_required" && relay.adminAccess === "token") {
        setFailure(message)
        relay.setAdminToken("")
        return
      }
      if (code === "cleanup_pending" || code === "result_unknown" || code === "already_applied") {
        relay.notify(message, "warn")
        close()
        return
      }
      throw new Error(message)
    }
  }

  if (id === PI_UI_IDS.rename) {
    return <PiRenameDialog {...shell} title={row.title} onSave={name => run(async () => {
      if (live) await relay.runCommand("set_session_name", { name })
      else await relay.renameSessionFile(ref, name)
      return t("Session name changed")
    })} />
  }

  if (deleting) {
    return (
      <PiDeleteDialog {...shell}
        title={row.title}
        trash={trash}
        targetKey={JSON.stringify([ref.deviceId, ref.sessionId, ref.fileRevision, ref.clearedAt])}
        disabledReason={deleteReason}
        scheduleCount={scheduleCount}
        localOnly={localOnly}
        onConfirm={() => run(async () => {
          if (deleteReason) throw new Error(deleteReason)
          if (localOnly) {
            await relay.hideSession({ deviceId: ref.deviceId, sessionId: ref.sessionId })
            return t("Removed from the current list (session files remain on the device)")
          }
          const data = await relay.deleteSession(ref, trash)
          const where = t("This device")
          return data.method === "trash" ? tpl`Moved to the trash on ${where}` : tpl`Deleted from ${where}`
        })}
      />
    )
  }

  if (id === PI_UI_IDS.fork) {
    const fork = () => {
      if (pending) return
      const selection = relay.captureDraft()
      setPending(true)
      setFailure("")
      void run(async () => {
        const branch = await relay.forkSessionFile(ref, point)
        if (mounted.current && selection.active()) {
          noteSlashCommandUsed("/fork")
          relay.selectListedSession(branch)
        }
        return t("Branched into a new session")
      }).catch(error => {
        if (mounted.current) setFailure(deviceErrorText(error))
      }).finally(() => { if (mounted.current) setPending(false) })
    }
    return <PiForkDialog {...shell} mode="cold" subtitle={row.title}
      file={point ? t("Branch from this message") : row.path ? fileBaseName(row.path) : undefined}
      pendingId={pending ? "cold" : null} error={failure} onColdFork={fork} />
  }

  return <FileExport relay={relay} phone={phone} intent={intent} review={reviewRequired} returnFocus={returnFocus} onOpenChange={onOpenChange} />
}
