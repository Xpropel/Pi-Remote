import type { ReactNode } from "react"
import {
  MOCK_ATTENTION,
  MOCK_DEVICES,
  MOCK_LINK,
  MOCK_NOW,
  mockDevice,
  mockSession,
  piAttentionOnOpen,
  piLinkSummary,
  piOtherAttentionCount,
  piSessionGroups,
} from "@/pi/dev/fixtures/gallery/shared"
import {
  PiAccountFooter,
  PiDesktopShell,
  PiPhonePage,
  PiSidebar,
  PiTopBar,
  type PiAttentionItem,
  type PiDevice,
  type PiLinkSummary,
  type PiSessionGroup,
} from "@/components/pi/shared"

/** Session title and device (looked up in shared mock) */
export function aHead(roomId: string | undefined): { title?: string; platform?: string; device?: PiDevice } {
  const s = roomId ? mockSession(roomId) : undefined
  const device = mockDevice(s?.deviceId)
  return { title: s?.title, platform: device?.platform, device }
}

/** Shared options for left sidebar / phone list (defaults: all devices, MOCK_ATTENTION, connected) */
export interface ASidebarOptions {
  selectedId?: string
  hoverId?: string
  contextId?: string
  groups?: PiSessionGroup[]
  /** Omitted = MOCK_ATTENTION; on desktop with an active session, clears its done/error entries via piAttentionOnOpen (same as BFrames) */
  attention?: PiAttentionItem[]
  link?: PiLinkSummary
  /** Replaces the grouped list body (e.g. search results) */
  sidebarBody?: ReactNode
  loading?: boolean
  listNote?: string
  footerPressed?: "options" | "settings"
  navSelected?: "new" | "search" | null
  filter?: string | null
  devices?: PiDevice[]
}

export interface ADesktopProps extends ASidebarOptions {
  /** Omitted = title + device icon for current session (selectedId) */
  topBar?: ReactNode
  statusLine?: ReactNode
  notice?: ReactNode
  children?: ReactNode
  dock?: ReactNode
  overlay?: ReactNode
}

/** 1440: PiDesktopShell + PiSidebar(expanded) + PiTopBar(desktop) */
export function ADesktop({
  selectedId,
  hoverId,
  contextId,
  groups,
  attention: attentionProp,
  link,
  sidebarBody,
  loading,
  listNote,
  footerPressed,
  navSelected,
  filter,
  devices = MOCK_DEVICES,
  topBar,
  statusLine,
  notice,
  children,
  dock,
  overlay,
}: ADesktopProps) {
  const head = aHead(selectedId)
  // Opening a session clears its done / error attention items (design §5); row markers and the Needs Attention group share the same list
  const attention = attentionProp ?? piAttentionOnOpen(selectedId, MOCK_ATTENTION)
  return (
    <PiDesktopShell
      sidebar={
        <PiSidebar
          variant="expanded"
          groups={groups ?? piSessionGroups({ devices, attention })}
          attention={attention}
          selectedId={selectedId}
          hoverId={hoverId}
          contextId={contextId}
          filter={filter}
          body={sidebarBody}
          loading={loading}
          listNote={listNote}
          link={link ?? piLinkSummary(MOCK_LINK, devices)}
          footerPressed={footerPressed}
          navSelected={navSelected}
          now={MOCK_NOW}
          devices={devices}
        />
      }
      topBar={topBar ?? <PiTopBar variant="desktop" title={head.title} platform={head.platform} />}
      statusLine={statusLine}
      notice={notice}
      dock={dock}
      overlay={overlay}
    >
      {children}
    </PiDesktopShell>
  )
}

/** Top bar when main pane has no session: blank 44px bar (no title or trailing actions) */
export function AEmptyTopBar() {
  return <PiTopBar variant="desktop" showActions={false} />
}

export interface APhoneListProps extends ASidebarOptions {
  /** Omitted = phone list top bar (PiMark + Pi-Remote, search / new on the right) */
  topBar?: ReactNode
  statusLine?: ReactNode
  notice?: ReactNode
  sheet?: ReactNode
  /** Replaces the entire list body (centered empty block for no-devices) */
  children?: ReactNode
  contentClassName?: string
  /** Account footer: omitted = PiAccountFooter(phone); null = none (search mode) */
  footer?: ReactNode | null
}

/** 390 list page: PiPhonePage + PiTopBar(phone-list) + PiSidebar(phone) + PiAccountFooter(phone) */
export function APhoneList({
  selectedId,
  hoverId,
  contextId,
  groups,
  attention = MOCK_ATTENTION,
  link,
  sidebarBody,
  loading,
  listNote,
  footerPressed,
  filter,
  devices = MOCK_DEVICES,
  topBar,
  statusLine,
  notice,
  sheet,
  children,
  contentClassName,
  footer,
}: APhoneListProps) {
  const summary = link ?? piLinkSummary(MOCK_LINK, devices)
  return (
    <PiPhonePage
      topBar={topBar ?? <PiTopBar variant="phone-list" />}
      statusLine={statusLine}
      notice={notice}
      footer={footer === undefined ? <PiAccountFooter link={summary} variant="phone" pressed={footerPressed} /> : footer}
      sheet={sheet}
      contentClassName={contentClassName}
    >
      {children ?? (
        <PiSidebar
          variant="phone"
          groups={groups ?? piSessionGroups({ devices, attention })}
          attention={attention}
          selectedId={selectedId}
          hoverId={hoverId}
          contextId={contextId}
          filter={filter}
          body={sidebarBody}
          loading={loading}
          listNote={listNote}
          link={summary}
          now={MOCK_NOW}
          devices={devices}
        />
      )}
    </PiPhonePage>
  )
}

export interface APhoneChatProps {
  roomId: string
  attention?: PiAttentionItem[]
  statusLine?: ReactNode
  notice?: ReactNode
  sheet?: ReactNode
  children?: ReactNode
  dock?: ReactNode
}

/** 390 chat page: < Back (attention count for other sessions) + title + device icon + ...; stream scrolled to bottom; dock padded 16px horizontally */
export function APhoneChat({ roomId, attention = MOCK_ATTENTION, statusLine, notice, sheet, children, dock }: APhoneChatProps) {
  const head = aHead(roomId)
  return (
    <PiPhonePage
      topBar={
        <PiTopBar
          variant="phone-chat"
          title={head.title}
          platform={head.platform}
          backCount={piOtherAttentionCount(roomId, attention, head.device?.id)}
        />
      }
      statusLine={statusLine}
      notice={notice}
      dock={dock != null ? <div className="px-4 pt-2">{dock}</div> : undefined}
      sheet={sheet}
      scrollTop="bottom"
    >
      {children}
    </PiPhonePage>
  )
}
