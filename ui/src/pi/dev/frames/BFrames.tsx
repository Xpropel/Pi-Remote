import type { ReactNode } from "react"
import {
  MOCK_ATTENTION,
  MOCK_DEVICES,
  MOCK_LINK,
  MOCK_NOW,
  mockDevice,
  mockSession,
  piLinkSummary,
  piOtherAttentionCount,
  piSessionGroups,
} from "@/pi/dev/fixtures/gallery/shared"
import {
  PiDesktopShell,
  PiPhonePage,
  PiSidebar,
  PiTopBar,
} from "@/components/pi/shared"

/** Session title and device platform (looked up in shared mock; falls back to roomId) */
export function sessionHead(roomId: string): { title: string; platform?: string; device?: string } {
  const s = mockSession(roomId)
  const d = mockDevice(s?.deviceId)
  return { title: s?.title ?? roomId, platform: d?.platform, device: d?.name }
}

export interface BDesktopProps {
  /** Active session (selected in sidebar, titled in top bar) */
  roomId: string
  children: ReactNode
  dock?: ReactNode
  pane?: ReactNode
  overlay?: ReactNode
  statusLine?: ReactNode
  notice?: ReactNode
}

/**
 * Opening a session clears its done / error attention (§5); "waiting" stays until answered.
 */
export function attentionFor(roomId: string) {
  return MOCK_ATTENTION.filter((a) => !(a.roomId === roomId && a.kind !== "waiting"))
}

/** 1440: sidebar (all devices, Needs Attention group) + top bar (title + device icon) + body + dock (+ right pane) */
export function BDesktop({ roomId, children, dock, pane, overlay, statusLine, notice }: BDesktopProps) {
  const head = sessionHead(roomId)
  const attention = attentionFor(roomId)
  return (
    <PiDesktopShell
      sidebar={
        <PiSidebar
          variant="expanded"
          groups={piSessionGroups({ attention })}
          attention={attention}
          selectedId={roomId}
          link={piLinkSummary(MOCK_LINK)}
          now={MOCK_NOW}
          devices={MOCK_DEVICES}
        />
      }
      topBar={<PiTopBar variant="desktop" title={head.title} platform={head.platform} paneOpen={pane != null} />}
      statusLine={statusLine}
      notice={notice}
      dock={dock}
      pane={pane}
      overlay={overlay}
    >
      {children}
    </PiDesktopShell>
  )
}

export interface BPhoneChatProps {
  roomId: string
  children: ReactNode
  dock?: ReactNode
  sheet?: ReactNode
  statusLine?: ReactNode
  /** Defaults to bottom */
  scrollTop?: number | "bottom"
}

/** 390 chat page: < Back (with attention count for other sessions) + title + device icon + ...; stream scrolled to bottom; dock padded 16px horizontally */
export function BPhoneChat({ roomId, children, dock, sheet, statusLine, scrollTop = "bottom" }: BPhoneChatProps) {
  const head = sessionHead(roomId)
  return (
    <PiPhonePage
      topBar={
        <PiTopBar
          variant="phone-chat"
          title={head.title}
          platform={head.platform}
          backCount={piOtherAttentionCount(roomId)}
        />
      }
      statusLine={statusLine}
      dock={dock != null ? <div className="px-4 pt-2">{dock}</div> : undefined}
      sheet={sheet}
      scrollTop={scrollTop}
    >
      {children}
    </PiPhonePage>
  )
}

/**
 * 390 pushed page (terminal / changes / file): < + switchable page title; toolbar row (PiTerminalToolbar / PiFileToolbar) goes into
 * PiPhonePage.subHeader pinned below the top bar so it doesn't scroll away (M-10); body flows in the page's sole scroll container (§4.5)
 */
export function BPhonePushed({ title, subHeader, children }: { title: ReactNode; subHeader?: ReactNode; children: ReactNode }) {
  return (
    <PiPhonePage
      topBar={<PiTopBar variant="phone-page" title={title} className="border-b border-(--cw-divider)" />}
      subHeader={subHeader}
    >
      {children}
    </PiPhonePage>
  )
}
