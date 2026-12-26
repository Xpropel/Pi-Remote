import type { PiScreenProps } from "@/pi/dev/registry"
import { SuggestionPills } from "@/components/kit/composer/SuggestionPills"
import { CDesktop } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL, NEW_SESSION_SUGGESTIONS } from "@/pi/dev/fixtures/gallery/c"
import { PiEmptyComposer } from "@/components/pi/composer/PiEmptyComposer"
import { PiPhonePage, PiRoot, PiTopBar } from "@/components/pi/shared"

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

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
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
