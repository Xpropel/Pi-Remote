import { useCallback } from "react"
import type { PiContainerProps } from "../containers/types.ts"
import { useSessionSidebar } from "../hooks/useSessionSidebar.ts"
import type { PiSidebarTheme } from "../sidebar/types.ts"

export type MobileSidebarDataInput = { theme: PiSidebarTheme; archiveView: boolean; listHome: boolean }

/** The phone owns gestures and navigation. Its sessions, visibility and
 * search results are shared with the desktop surface. */
export function useMobileSidebarData(p: PiContainerProps, input: MobileSidebarDataInput) {
  const sidebar = useSessionSidebar(p, input)
  const { data: { groups }, localStore } = sidebar
  const { archiveView } = input
  const { pins, toggleArchive, togglePin, toggleFolder, setGroupsCollapsed, revealFolder, clearScope } = localStore
  const toggleGroup = useCallback((groupId: string) => {
    const shown = archiveView ? undefined : groups.find(group => group.id === groupId && group.kind === "workspace")
    toggleFolder(groupId, shown?.collapsed)
  }, [archiveView, groups, toggleFolder])
  // Forward the stable action directly. A wrapper closing over p shares
  // a scope with toggleGroup and retains that render's full transcript.
  const { toggleExpanded } = p.act
  return {
    ...sidebar, pins, togglePin, toggleArchive, toggleGroup, setGroupsCollapsed, revealFolder, toggleExpanded, clearLocal: clearScope,
  }
}
