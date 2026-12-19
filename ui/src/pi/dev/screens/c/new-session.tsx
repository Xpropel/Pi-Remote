import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { SuggestionPills } from "@/components/kit/composer/SuggestionPills"
import { CDesktop } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL, NEW_SESSION_SUGGESTIONS } from "@/pi/dev/fixtures/gallery/c"
import { PiEmptyComposer } from "@/components/pi/composer/PiEmptyComposer"
import { PiPhonePage, PiRoot, PiTopBar } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "new-session",
  area: "c",
  title: "New session",
  themes: ["light", "dark"],
  states: [
    "No folder selected yet (\"Select folder ∨\", send disabled)",
    "Single device (hides device selector)",
    "Starting (\"Starting pi on MacBook Pro… 12s\" below box; input locked, draft preserved)",
    "Start failed (red text below box: device_offline / cwd_not_allowed / session_not_found / spawn_failed / timeout + \"Retry\")",
    "Device offline (device segment \"ThinkPad · offline\", send disabled with reason)",
    "Device online with no sessions (preselects device and its first project so user can type immediately)",
    "Read-only selector when sessions list is empty (plain text device / folder, hides ∨)",
    "P9 C: device with browse root (newer attach) enables \"Open folder…\"; disabled reasons: \"Update required\" (old attach), \"Folder browsing disabled\", \"Device offline\"",
  ],
  notes:
    "C06 D22. Pick folder and write first message; pi starts only on send (awaiting user confirmation 12). Selectors use borderless text + ∨ (empty-state-composer); suggestion pills reuse ch4/SuggestionPills (3 outlined pills from existing empty-state suggestions). Empty input renders muted send circle (hunt-og-render#9). Dark theme inferred. P9 C: 2-level folder menu in c/new-session-picker; browser in _folder/folder-browser.",
}

function Composer({ variant }: { variant: "desktop" | "phone" }) {
  return (
    <PiEmptyComposer static
      variant={variant}
      device={{ name: "MacBook Pro", platform: "darwin" }}
      folder="pi-remote"
      model={C_MODEL_LABEL}
      below={
        variant === "desktop" ? (
          <SuggestionPills data-cw-id="pi-new-suggestions" items={NEW_SESSION_SUGGESTIONS} />
        ) : undefined
      }
    />
  )
}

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
              <Composer variant="phone" />
            </div>
          }
        >
          <div className="flex h-full flex-col justify-center px-4">
            <SuggestionPills
              data-cw-id="pi-new-suggestions"
              items={NEW_SESSION_SUGGESTIONS}
              className="flex-col items-stretch gap-2.5"
              pillClassName="h-11 w-full justify-center text-[15px]"
            />
          </div>
        </PiPhonePage>
      ) : (
        <CDesktop navSelected="new">
          <div className="absolute inset-0 flex justify-center px-10 pt-[268px]">
            <div className="w-full max-w-[640px]">
              <Composer variant="desktop" />
            </div>
          </div>
        </CDesktop>
      )}
    </PiRoot>
  )
}
