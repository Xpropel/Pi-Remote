import type { PiScreenProps } from "@/pi/dev/registry"
import { PiFolderBrowser } from "@/components/pi/composer/PiFolderBrowser"
import { emptyFolderBrowserState } from "@/pi/model/folderBrowser"
import { BrowserStage } from "./_frame"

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
