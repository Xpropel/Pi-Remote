import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiFolderBrowser } from "@/components/pi/composer/PiFolderBrowser"
import { emptyFolderBrowserState } from "@/pi/model/folderBrowser"
import { BrowserStage } from "./_frame"

// Gallery screens must export both piScreen metadata and a default component; suppress react-refresh's
// "only export components" rule locally so new screens stay within the lint warning budget (P9 §6.1 cap 117).
// eslint-disable-next-line react/only-export-components
export const piScreen: PiScreenMeta = {
  id: "folder-browser-states",
  area: "c",
  title: "Folder browser: error / empty (P9 C, dev)",
  states: [
    "Error: red \"Failed to read · Folder not found\" + \"Retry\" (desktop)",
    "Empty: \"No subfolders in this folder\" (phone)",
    "Truncated: \"Showing first 500\"; loading: \"Loading…\" (same states as folder-browser)",
  ],
  notes:
    "Depicts P9 C (spec §5.5) states: desktop shows error (fs_not_found), phone shows empty folder. Loading / truncated are not captured separately. Excluded from 80 screenshot diffs.",
}

const ERROR = emptyFolderBrowserState({ path: "/Users/dev/code", root: "/Users/dev", parent: "/Users/dev", error: "Folder not found", showHidden: false })
const EMPTY = emptyFolderBrowserState({ path: "/Users/dev/Desktop", root: "/Users/dev", parent: "/Users/dev", entries: [] })

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <BrowserStage viewport={viewport} theme={theme}>
      <PiFolderBrowser static viewport={viewport} scopeLabel="On this Mac" snapshot={phone ? EMPTY : ERROR} />
    </BrowserStage>
  )
}
