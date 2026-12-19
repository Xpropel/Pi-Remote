import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiFolderBrowser } from "@/components/pi/composer/PiFolderBrowser"
import { emptyFolderBrowserState } from "@/pi/model/folderBrowser"
import { BrowserStage } from "./_frame"

// Gallery screens must export both piScreen metadata and a default component; suppress react-refresh warning so new screens stay within lint budget (P9 §6.1 cap 117)
// (30+ existing gallery screens already carry this warning).
// eslint-disable-next-line react/only-export-components
export const piScreen: PiScreenMeta = {
  id: "folder-browser",
  area: "c",
  title: "Folder browser (P9 C, dev screen)",
  states: ["Normal: breadcrumbs + parent row + subfolder list + show hidden folders toggle", "Loading (Spinner + Loading...)", "Truncated (first 500 only)"],
  notes:
    "P9 C (spec §5.5): desktop PiDialog 'Choose folder on this Mac' / phone full-height PiSheet; footer left-to-right shows current path (middle-truncated), Cancel, and 'New session here'. Shows normal state; error / empty live in folder-browser-states. Excluded from 80 screenshot diffs.",
}

const SNAPSHOT = emptyFolderBrowserState({
  path: "/Users/dev/code",
  root: "/Users/dev",
  parent: "/Users/dev",
  entries: [
    { name: "dotfiles", path: "/Users/dev/code/dotfiles" },
    { name: "notes-app", path: "/Users/dev/code/notes-app" },
    { name: "pi-remote", path: "/Users/dev/code/pi-remote" },
  ],
})

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <BrowserStage viewport={viewport} theme={theme}>
      <PiFolderBrowser static viewport={viewport} scopeLabel="On this Mac" snapshot={SNAPSHOT} />
    </BrowserStage>
  )
}
