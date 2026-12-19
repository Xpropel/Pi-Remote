import { PiDesktopShell, PiPhonePage } from "@/components/pi/shared"
import type { PiLayout } from "@/components/pi/shared/viewport"
import { composerBlockOf } from "@/pi/model/composerButton"
import { usePiShellShortcuts } from "@/pi/hooks/usePiShellShortcuts"
import { PlayADialogs, PlayASheets, PlayPhoneFooter, PlaySidebar, PlayTopBar } from "./a"
import { PlayBOverlays, PlayBSheets, PlayPane, PlayTranscript } from "./b"
import { PlayCOverlays, PlayCSheets, PlayDock, PlayNewSession, PlaySettings } from "./c"
import { usePlayUi, type PlayPreset, type PlaySlotProps } from "./state"

/**
 * Shell for #/play (P4, R2/p4-lanes.md §4): shell-level state + keyboard shortcuts, with all content supplied by each lane's play/<lane>.tsx.
 * Shortcuts (desktop): Shift+Cmd+O new session, Cmd+K command palette, Cmd+B sidebar expanded <-> rail, Cmd+. right pane, Cmd+, settings;
 * Esc layering: menu -> overlay -> stop generating (usePiShellShortcuts, canStop derived from composerBlockOf).
 * Owned by p4-base; individual lanes should not edit this file — request new slots via R2/lane-requests/p4-<lane>.md.
 */
export function PlayApp({ screen, preset, viewport }: { screen: string; preset: PlayPreset; viewport: PiLayout }) {
  const phone = viewport === "phone"
  const [ui, act] = usePlayUi(screen, preset)
  const block = composerBlockOf(ui.running ? "S3" : "S0", null)
  usePiShellShortcuts({
    enabled: !phone,
    canStop: ui.view === "session" && (block.button.variant === "stop" || block.button.ghostStop),
    onStop: act.stop,
    onNewSession: act.newSession,
    onCommandPalette: () => act.setPaletteOpen(true),
    onToggleSidebar: act.toggleSidebar,
    onTogglePane: act.togglePane,
    onOpenSettings: act.openSettings,
  })
  const p: PlaySlotProps = { ui, act, variant: phone ? "phone" : "desktop" }

  if (phone) {
    const sheets = (
      <>
        <PlayASheets {...p} />
        <PlayBSheets {...p} />
        <PlayCSheets {...p} />
      </>
    )
    if (ui.view === "new") return <PlayNewSession {...p} />
    if (ui.view === "settings") return <PlaySettings {...p} />
    if (ui.phonePage === "list") {
      return (
        <div data-pi-play-shell="phone-list" className="contents">
          <PiPhonePage topBar={<PlayTopBar {...p} />} footer={<PlayPhoneFooter {...p} />} sheet={sheets}>
            <PlaySidebar {...p} />
          </PiPhonePage>
        </div>
      )
    }
    return (
      <div data-pi-play-shell="phone-chat" className="contents">
        <PiPhonePage
          topBar={<PlayTopBar {...p} />}
          dock={
            <div className="px-4 pt-2">
              <PlayDock {...p} />
            </div>
          }
          sheet={sheets}
          scrollTop="bottom"
        >
          <PlayTranscript {...p} />
        </PiPhonePage>
      </div>
    )
  }

  const session = ui.view === "session"
  return (
    <div data-pi-play-shell="desktop" data-last-action={ui.lastAction ?? undefined} className="contents">
      <PiDesktopShell
        sidebar={<PlaySidebar {...p} />}
        topBar={session ? <PlayTopBar {...p} /> : undefined}
        dock={session ? <PlayDock {...p} /> : undefined}
        pane={session && ui.pane ? <PlayPane {...p} /> : undefined}
        overlay={
          <>
            <PlayADialogs {...p} />
            <PlayBOverlays {...p} />
            <PlayCOverlays {...p} />
          </>
        }
      >
        {session ? <PlayTranscript {...p} /> : ui.view === "new" ? <PlayNewSession {...p} /> : <PlaySettings {...p} />}
      </PiDesktopShell>
    </div>
  )
}
