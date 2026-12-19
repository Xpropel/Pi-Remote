import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiLoginCard } from "@/components/pi/shell"
import { MOCK_RELAY_HOST } from "@/pi/dev/fixtures/gallery/shared"
import { PiPhonePage, PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "login",
  area: "a",
  title: "Login",
  themes: ["light", "dark"],
  states: [
    "Typing (\"Connect\" enabled)",
    "Invalid token (red text under input: invalid token, cleared saved token from this browser)",
    "Connecting (Spinner inside button + Connecting…)",
    "Returns to this page after signing out",
    "Card shifts below top bar when phone keyboard opens",
  ],
  notes:
    "A01, brand mark. This view = empty form, \"Connect\" disabled (design §9.2: enabled only when trimmed token is non-empty). Inferred: whole login card (no login page in Cursor frames), monochrome PiMark π icon, dark palette.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <PiPhonePage contentClassName="px-4 pt-24">
          <PiLoginCard variant="phone" relayHost={MOCK_RELAY_HOST} />
        </PiPhonePage>
      ) : (
        <div className="absolute inset-0 flex items-center justify-center pb-20">
          <PiLoginCard variant="desktop" relayHost={MOCK_RELAY_HOST} />
        </div>
      )}
    </PiRoot>
  )
}
