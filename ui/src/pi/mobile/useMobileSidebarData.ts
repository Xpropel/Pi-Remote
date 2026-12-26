import { useCallback } from "react"
import type { PiContainerProps } from "../containers/types.ts"
import { useSessionSidebar } from "../hooks/useSessionSidebar.ts"
import type { PiSidebarTheme } from "../sidebar/types.ts"

export type MobileSidebarDataInput = { theme: PiSidebarTheme; archiveView: boolean; listHome: boolean }

/** The phone owns gestures and navigation. Its sessions, visibility and
 * search results are shared with the desktop surface. */
export function useMobileSidebarData(p: PiContainerProps, input: MobileSidebarDataInput) {
  const sidebar = useSessionSidebar(p, input)
  const { data, localStore } = sidebar
  const { pins, toggleArchive, togglePin, toggleFolder, setGroupsCollapsed, revealFolder, clearScope } = localStore
  const toggleGroup = useCallback((groupId: string) => {
    const shown = input.archiveView ? undefined : data.groups.find(group => group.id === groupId && group.kind === "workspace")
    toggleFolder(groupId, shown?.collapsed)
  }, [input.archiveView, data.groups, toggleFolder])
  const toggleExpanded = useCallback((groupId: string) => p.act.toggleExpanded(groupId), [p.act])
  return {
    ...sidebar, pins, togglePin, toggleArchive, toggleGroup, setGroupsCollapsed, revealFolder, toggleExpanded, clearLocal: clearScope,
  }
}
