import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiComposerDock } from "@/components/pi/composer"
import { CDesktop, CPhoneChat, CTranscript } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL, slashBrowseGroups } from "@/pi/dev/fixtures/gallery/c"
import { PiSlashMenu } from "@/components/pi/composer/PiComposerMenu"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "slash-menu",
  area: "c",
  title: "Slash commands",
  keyboard: true,
  states: [
    "Prefix filter (\"/co\" -> /compact, /copy, /clone, /commands, flat ungrouped)",
    "With arguments (\"/model \" -> model list submenu)",
    "Execution receipt",
    "No matches (\"No matching command\")",
  ],
  notes:
    "E09. Typing \"/\" opens grouped browse view with first row selected: Frequent (by slashUsage count: /compact /model /fork) -> Built-in (remaining 16 commands from slash.tsx COMMANDS) -> Local resources (1 mocked template + 1 skill from get_commands). Grouping follows groupSlashBrowse in slashParse.ts (production omits heading for built-ins and labels resources \"Resource commands\"; design uses \"Built-in\" and \"Local resources\"). Phone keyboard open: menu floats above composer within visual viewport (max 288, 48px rows); desktop max 360, 32px rows.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = (
    <PiComposerDock static
      variant={variant}
      state="S1"
      draft="/"
      caret
      model={C_MODEL_LABEL}
      tray={[TRAY_CHANGES]}
      status={{ device: "MacBook Pro", branch: "main" }}
      keyboardOpen={phone}
      menu={<PiSlashMenu variant={variant} groups={slashBrowseGroups()} maxHeight={phone ? 288 : 360} />}
    />
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <CPhoneChat roomId="r-s1" dock={dock} keyboardOpen>
          <CTranscript variant={variant} />
        </CPhoneChat>
      ) : (
        <CDesktop roomId="r-s1" dock={dock}>
          <CTranscript variant={variant} />
        </CDesktop>
      )}
    </PiRoot>
  )
}
