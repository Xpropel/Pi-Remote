import type { PiScreenProps } from "@/pi/dev/registry"
import { PiFolderBrowser } from "@/components/pi/composer/PiFolderBrowser"
import { emptyFolderBrowserState } from "@/pi/model/folderBrowser"
import { BrowserStage } from "./_frame"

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
