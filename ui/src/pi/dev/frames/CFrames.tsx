import type { ReactNode } from "react"
import { CONVO_DONE, NOW } from "@/pi/dev/fixtures/gallery/b"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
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
import type { CVariant } from "@/components/pi/composer/styles"

/**
 * Frame wrapper for Section C screens (layout only, excluding Section C's own widgets):
 * desktop = sidebar + top bar + body + dock; phone = chat page.
 * Background transcript reuses PiTranscript + CONVO_DONE exported from Section B (last turn of r-s1, design §6.4).
 */

/** Title and device for the active session r-s1 (looked up from shared mock) */
export function sessionHead(roomId: string): { title: string; platform?: string; device?: string } {
  const s = mockSession(roomId)
  const d = mockDevice(s?.deviceId)
  return { title: s?.title ?? roomId, platform: d?.platform, device: d?.name }
}

/** Background conversation stream: completed turn of r-s1, pinned to bottom */
export function CTranscript({ variant }: { variant: CVariant }) {
  return <PiTranscript items={CONVO_DONE} variant={variant} now={NOW} />
}

export interface CDesktopProps {
  /** Active session: selected in sidebar, shown in top bar; omitted = no session selected (new session page) */
  roomId?: string
  children?: ReactNode
  dock?: ReactNode
  overlay?: ReactNode
  notice?: ReactNode
  /** Hide top bar (new session and settings render their own) */
  noTopBar?: boolean
  navSelected?: "new" | "search" | null
  footerPressed?: "options" | "settings"
}

/** 1440: sidebar (all devices, attention group) + top bar (title + device icon) + body + dock */
export function CDesktop({ roomId, children, dock, overlay, notice, noTopBar, navSelected, footerPressed }: CDesktopProps) {
  const head = roomId ? sessionHead(roomId) : null
  return (
    <PiDesktopShell
      sidebar={
        <PiSidebar
          variant="expanded"
          groups={piSessionGroups()}
          attention={MOCK_ATTENTION}
          selectedId={roomId}
          link={piLinkSummary(MOCK_LINK)}
          navSelected={navSelected}
          footerPressed={footerPressed}
          now={MOCK_NOW}
          devices={MOCK_DEVICES}
        />
      }
      topBar={head && !noTopBar ? <PiTopBar variant="desktop" title={head.title} platform={head.platform} /> : undefined}
      notice={notice}
      dock={dock}
      overlay={overlay}
    >
      {children}
    </PiDesktopShell>
  )
}

export interface CPhoneChatProps {
  roomId: string
  children?: ReactNode
  dock?: ReactNode
  sheet?: ReactNode
  keyboardOpen?: boolean
  /** Defaults to pinned to bottom */
  scrollTop?: number | "bottom"
}

/** 390 chat page: ‹ Back (with attention count from other sessions) + title + device icon + …; stream pinned to bottom; dock with 16px horizontal padding */
export function CPhoneChat({ roomId, children, dock, sheet, keyboardOpen, scrollTop = "bottom" }: CPhoneChatProps) {
  const head = sessionHead(roomId)
  return (
    <PiPhonePage
      topBar={
        <PiTopBar variant="phone-chat" title={head.title} platform={head.platform} backCount={piOtherAttentionCount(roomId)} />
      }
      dock={dock != null ? <div className="px-4 pt-2">{dock}</div> : undefined}
      sheet={sheet}
      keyboardOpen={keyboardOpen}
      scrollTop={scrollTop}
    >
      {children}
    </PiPhonePage>
  )
}
