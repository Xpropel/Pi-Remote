import type { PiTheme } from "@/components/pi/shared/viewport"
import type { SidebarDrawerControl } from "@/pi/hooks/useSidebarDrawer"
import type { PiContainerProps } from "./types"
import { CursorUnifiedSidebar } from "./CursorUnifiedSidebar"

/**
 * Cursor desktop sidebar container (P11): sole active product implementation = shared UnifiedSidebar (style=cursor, 272).
 * Legacy `components/pi/shared/PiSidebar` is kept only for dev gallery static screens; mobile list view is hosted by `MobileNavShell`.
 * No more phone branch / PhoneAccountFooter here (Cursor mobile shell phone branch was removed).
 * theme = host-resolved theme (sidebar updates on the same frame without waiting for <html> attribute sync).
 * drawer = tablet overlay control (DesktopApp passes only at 768-1023): follows drawer state instead of desktop prefs.
 */
export function SidebarContainer(props: PiContainerProps & { theme?: PiTheme; drawer?: SidebarDrawerControl }) {
  const { theme, drawer, ...p } = props
  return <CursorUnifiedSidebar p={p} theme={theme} drawer={drawer} />
}
