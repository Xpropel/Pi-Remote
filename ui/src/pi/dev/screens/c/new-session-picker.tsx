import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { SuggestionPills } from "@/components/kit/composer/SuggestionPills"
import { PiFolderPicker } from "@/components/pi/composer/PiFolderPicker"
import { PiEmptyComposer } from "@/components/pi/composer/PiEmptyComposer"
import { PiPhonePage, PiRoot, PiSheet, PiTopBar } from "@/components/pi/shared"
import { CDesktop } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL, NEW_SESSION_SUGGESTIONS, RECENT_FOLDERS } from "@/pi/dev/fixtures/gallery/c"
import { mockDevice } from "@/pi/dev/fixtures/gallery/shared"

export const piScreen: PiScreenMeta = {
  id: "new-session-picker",
  area: "c",
  title: "Select folder",
  states: [
    "Folder menu open (search \"Search folders…\" -> Recent -> divider -> workspace \"On this Mac ›\")",
    "Submenu open (search \"Search this Mac…\" -> allowlist + recent folders -> divider -> \"Open folder…\")",
    "No browse root on this device (older attach / browsing disabled): \"Open folder…\" dimmed with reason; recent and allowlisted folders remain selectable",
    "Device offline: folder menu shows only recent / allowlisted dirs for that device; \"Open folder…\" dimmed",
    "No search matches (\"No matching folders\")",
  ],
  notes:
    "C06 C02 + P9 C (spec §5.1-2 / §5.1-3). Pick device first, then list only that device's folders (never mixed); top-level Recent paths start with ~/, current item checked. Desktop expands both menu levels side by side (mirroring replica kit RepoPicker frame 18); phone uses a 2-step PiSheet with back arrow and 52px rows. Static frame mocks a newer attach (browse root = home /Users/dev).",
}

const DEVICE = mockDevice("d-mbp")
const PROJECTS = DEVICE?.projects ?? []
/** P9 C: allowlist + recent, deduplicated (matches folderBrowser.knownFoldersOf in production) */
const KNOWN_FOLDERS = [...PROJECTS, ...RECENT_FOLDERS.filter((p) => !PROJECTS.includes(p))]
/** Device user's home directory = default browse root; abbreviates prefix to ~/ */
const HOME_ROOTS = ["/Users/dev"]
const SCOPE_LABEL = "On this Mac"
const PLATFORM = "darwin"
const CURRENT = "/Users/dev/code/pi-remote"

const picker = (variant: "desktop" | "phone") => (
  <PiFolderPicker
    static
    variant={variant}
    scopeLabel={SCOPE_LABEL}
    platform={PLATFORM}
    recent={RECENT_FOLDERS}
    knownFolders={KNOWN_FOLDERS}
    canBrowse
    browseReason={null}
    homeRoots={HOME_ROOTS}
    value={CURRENT}
    initialPage="folders"
  />
)

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <PiPhonePage
          topBar={<PiTopBar variant="phone-page" title="New session" />}
          contentClassName="h-full"
          dock={
            <div className="px-4 pt-2 pb-2">
              <PiEmptyComposer static variant="phone" device={{ name: "MacBook Pro", platform: PLATFORM }} folder="pi-remote" open="folder" model={C_MODEL_LABEL} />
            </div>
          }
          sheet={
            <PiSheet static title="Select folder" bodyClassName="px-4">
              {picker("phone")}
            </PiSheet>
          }
        >
          <div className="flex h-full flex-col justify-center px-4">
            <SuggestionPills items={NEW_SESSION_SUGGESTIONS} className="flex-col items-stretch gap-2.5" pillClassName="h-11 w-full justify-center text-[15px]" />
          </div>
        </PiPhonePage>
      ) : (
        <CDesktop navSelected="new">
          <div className="absolute inset-0 flex justify-center px-10 pt-[268px]">
            <div className="w-full max-w-[640px]">
              <PiEmptyComposer
                static
                variant="desktop"
                device={{ name: "MacBook Pro", platform: PLATFORM }}
                folder="pi-remote"
                open="folder"
                model={C_MODEL_LABEL}
                menu={picker("desktop")}
                below={<SuggestionPills items={NEW_SESSION_SUGGESTIONS} />}
              />
            </div>
          </div>
        </CDesktop>
      )}
    </PiRoot>
  )
}
