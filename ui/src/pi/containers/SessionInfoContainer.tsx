import { useEffect, useMemo, useState } from "react"
import { GhostIconButton } from "@/components/kit"
import { Ellipsis, PanelRight } from "@/components/kit/icons"
import { PiSessionInfoCard } from "@/components/pi/shell"
import { PiButton, PiIconButton, PiMenu, PiSheet, PiTopBar, usePiStatic } from "@/components/pi/shared"
import { gitBranchOf, gitBranchText, sessionModelLine, type PiGitBranch } from "@/pi/model/sessionInfo"
import { PI_SHORTCUT_KEYS, piPlatformOf } from "@/pi/model/shortcuts"
import { otherAttentionCount, sidebarDataOf } from "@/pi/model/sidebarSource"
import { useNow } from "@/pi/hooks/useNow"
import { attentionRoomTitle } from "@/relay/attention"
import { roomActivityAt, sessionEncryptionOf } from "@/relay/devices"
import { roomStatusLine } from "@/relay/roomStatus"
import { selectedRow, sessionIntent } from "../model/sessionActions.ts"
import { A_SESSION_MENU, SessionRowMenu } from "./SessionMenuContainer"
import { openPiDialog, PI_UI_IDS, type PiContainerProps } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/** Session info: phone title-tap sheet (ui.sheet); desktop static mode (#/live parity) pins title hover card open (ui.menu). */
export const A_SESSION_INFO = "a:session-info"

/**
 * `get_git_branch` (G11: extension cmdGetGitBranch returns { branch, repoRoot, detached }, verified against extension/pi-remote-sync.ts).
 * Queries only when session is loaded and pi is online; re-queries on session switch and after each turn (branch may change locally). Null hides the branch row.
 */
function useGitBranch(p: PiContainerProps, enabled: boolean): PiGitBranch | null {
  const { relay } = p
  const room = relay.draftKey
  const ask = enabled && !!room && !!relay.roomId && relay.authed && relay.online && !relay.lazySession
  const seq = relay.turnEnd?.seq ?? 0
  const run = relay.runCommand
  const [got, setGot] = useState<{ room: string; branch: PiGitBranch | null } | null>(null)
  useEffect(() => {
    if (!ask) return
    let alive = true
    run("get_git_branch").then(
      (reply) => {
        if (alive) setGot({ room, branch: gitBranchOf(reply) })
      },
      () => {
        if (alive) setGot({ room, branch: null })
      },
    )
    return () => {
      alive = false
    }
  }, [ask, room, seq, run])
  return ask && got?.room === room ? got.branch : null
}

/** Active session title, device, and attention state (shared by top bar, session info, and phone chat top bar). */
export function useSessionHead(p: PiContainerProps) {
  const { devices, rooms, sessionsByDevice, roomId, dialogs, uiPrompt, turnEnd, roomTurnEnds, selectedDevice, sessionDirectory } = p.relay
  const data = useMemo(
    () => sidebarDataOf({ devices, rooms, sessionsByDevice, roomId, dialogs, uiPrompt, turnEnd, roomTurnEnds, selectedDevice }, sessionDirectory),
    [sessionDirectory, devices, rooms, sessionsByDevice, roomId, dialogs, uiPrompt, turnEnd, roomTurnEnds, selectedDevice],
  )
  const owner = p.relay.lazySession?.deviceId ?? selectedDevice?.id
  const room = rooms.find(r => r.id === roomId && (!owner || r.deviceId === owner)) ?? null
  const row = data.sessions.find(x => x.id === roomId && (!owner || x.deviceId === owner))
  const deviceId = owner ?? room?.deviceId ?? row?.deviceId ?? null
  const device = data.devices.find((d) => d.id === deviceId) ?? null
  const title = roomId ? (row?.title ?? attentionRoomTitle(room)) : ""
  const encryption = roomId
    ? sessionEncryptionOf({
        enc: room?.enc,
        encReason: room?.encReason,
        cryptoStatus: p.relay.roomCryptoStatus,
        live: p.relay.authed && p.relay.online && !p.relay.lazySession,
        hasTranscript: p.relay.transcript.items.length > 0,
      })
    : null
  return { data, encryption, room, row, device, title, cwd: row?.cwd || room?.cwd || "" }
}

/** Session info card (rows inside desktop hover card / phone sheet). */
function InfoCard({ p, head, branch, variant }: { p: PiContainerProps; head: ReturnType<typeof useSessionHead>; branch: PiGitBranch | null; variant: "desktop" | "phone" }) {
  const { relay } = p
  // Design D §2.2: status line shares roomStatusLine with sidebar; omit lastTurnEnd for the active room (considered read).
  // 30s tick lives only while the card is mounted inside the popover, adding no global timer.
  const now = useNow(30_000)
  const room = head.room
  const statusLine = room
    ? roomStatusLine(
        {
          online: room.online,
          busy: room.busy,
          waiting: room.waiting ?? null,
          waitingPrompt: room.waitingPrompt ?? null,
          lastTurnEnd: null,
          lastEvent: room.lastEvent ?? null,
          lastActivity: roomActivityAt(room),
        },
        now,
      ).text
    : null
  return (
    <PiSessionInfoCard
      variant={variant}
      title={head.title}
      device={head.device}
      branch={gitBranchText(branch)}
      cwd={head.cwd}
      model={sessionModelLine(relay.modelMeta, relay.model, relay.thinkingLevel)}
      usage={relay.usage ?? {}}
      // In relay, room id equals session id.
      sessionId={relay.roomId}
      statusLine={statusLine}
      encryption={head.encryption}
      onUsage={() => openPiDialog(p, { id: PI_UI_IDS.usage })}
    />
  )
}

/**
 * Session info (plan §7.1 session-info, lane a): usage / modelMeta / thinkingLevel / rooms & roomId (cwd, device) / runCommand.
 * model/sessionInfo.ts: cache hit = cacheRead / (input + cacheRead), model line, get_git_branch result (G11); rows without data are omitted.
 * Context ring / "show token count only when window untrusted" live in PiSessionInfoCard (contextUsage rules).
 *
 * SessionInfoContainer: session top bar. Desktop PiTopBar (title hover card = session info; trailing "..." = session menu + "Copy working directory" (B04),
 * split button = Cmd+.). Phone PiTopBar phone-chat (back to list + other sessions' attention count, title opens SessionInfoSheet, "..." opens session menu sheet).
 * Renders an empty top bar when no session is open.
 */
export function SessionInfoContainer(props: PiContainerProps) {
  const { relay, ui, act, variant } = props
  const isStatic = usePiStatic()
  const head = useSessionHead(props)
  // Only desktop hover card fetches branch immediately (phone queries when SessionInfoSheet opens); skip while device is offline (channel rejects).
  const branch = useGitBranch(props, variant === "desktop" && (!!head.device?.online || !relay.deviceMode))
  if (variant === "phone") {
    return (
      <PiTopBar
        variant="phone-chat"
        title={head.title}
        platform={head.device?.platform}
        encryption={head.encryption}
        backCount={otherAttentionCount(head.data.attention, relay.roomId, head.device?.id ?? null)}
        onBack={() => act.setPhonePage("list")}
        onTitleClick={relay.roomId ? () => act.openSheet({ id: A_SESSION_INFO }) : undefined}
        actions={
          <PiIconButton
            label={t("Session menu")}
            icon={<Ellipsis />}
            data-pi-session-more=""
            onClick={relay.roomId && head.row ? () => {
              const row = selectedRow(relay, relay.roomId)
              if (row) act.openSheet({ id: A_SESSION_MENU, arg: row.id, session: sessionIntent(relay, row) })
            } : undefined}
          />
        }
      />
    )
  }
  if (!relay.roomId) return <PiTopBar variant="desktop" showActions={false} />
  const paneOpen = ui.pane != null
  const paneKeys = PI_SHORTCUT_KEYS["toggle-pane"][piPlatformOf(typeof navigator === "undefined" ? null : navigator)]
  return (
    <PiTopBar
      variant="desktop"
      title={head.title}
      platform={head.device?.platform}
      encryption={head.encryption}
      hoverCard={<InfoCard p={props} head={head} branch={branch} variant="desktop" />}
      // Static mode: session-info screen pins hover card open; interactive uses Radix HoverCard on hover.
      {...(isStatic ? { hoverCardOpen: ui.menu?.id === A_SESSION_INFO } : {})}
      paneOpen={paneOpen}
      onTogglePane={act.togglePane}
      actions={
        <>
          {/* Top bar "..." (B04): current session menu + "Copy working directory"; static renders button only. */}
          <PiMenu kind="dropdown" side="bottom" align="end" trigger={<GhostIconButton label={t("Session menu")} title={t("Session menu")} aria-haspopup="menu" icon={<Ellipsis />} />}>
            {head.row ? <SessionRowMenu {...props} rowId={relay.roomId} copyCwd /> : null}
          </PiMenu>
          <GhostIconButton
            data-pi-pane-toggle=""
            label={t("Right panel")}
            title={tpl`Right panel ${paneKeys}`}
            icon={<PanelRight />}
            forced={paneOpen ? "pressed" : undefined}
            onClick={act.togglePane}
            aria-pressed={isStatic ? undefined : paneOpen}
          />
        </>
      }
    />
  )
}

/**
 * Phone session info sheet opened by tapping title (PhoneApp sheet slot, design B06): same rows (44px) + outlined "Rename" / black "Usage details". Hidden when closed.
 */
export function SessionInfoSheet(props: PiContainerProps) {
  const { relay, ui, act } = props
  const head = useSessionHead(props)
  const open = ui.sheet?.id === A_SESSION_INFO && !!relay.roomId
  const branch = useGitBranch(props, open && (!!head.device?.online || !relay.deviceMode))
  if (!open) return null
  return (
    <PiSheet
      title={t("Session info")}
      onOpenChange={(open) => {
        if (!open) act.closeSheet()
      }}
      footer={
        <>
          <PiButton kind="outline" variant="phone" className="flex-1" onClick={() => openPiDialog(props, { id: PI_UI_IDS.rename, arg: relay.roomId })}>{t("Rename")}</PiButton>
          <PiButton variant="phone" className="flex-1" onClick={() => openPiDialog(props, { id: PI_UI_IDS.usage })}>{t("Usage details")}</PiButton>
        </>
      }
    >
      <InfoCard p={props} head={head} branch={branch} variant="phone" />
    </PiSheet>
  )
}
