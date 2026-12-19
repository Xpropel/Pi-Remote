import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiComposerDock } from "@/components/pi/composer"
import { CDesktop, CPhoneChat, CTranscript } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL, MENTION_POOL, MENTION_QUERY, MENTION_SELECTED, MENTION_TEXT_BEFORE } from "@/pi/dev/fixtures/gallery/c"
import { PiMentionMenu } from "@/components/pi/composer/PiComposerMenu"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "mention-menu",
  area: "c",
  title: "@ file mention",
  keyboard: true,
  states: [
    "No candidates ('No matching files seen in this session yet')",
    "Max 10 mentions reached (stops suggesting, shows muted hint)",
  ],
  notes:
    "E08. Typing 'Check out @mob' with shell.css already attached (blue FileChip above composer). Candidate pool = tool input paths + files viewed in file pane (cap 20); sorted per mention.ts filterMentionFiles: basename prefix > basename substring > path substring, placing useMobileViewport.ts last; matching substring bolded (inferred). Muted header note: 'Path attached on send'.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = (
    <PiComposerDock static
      variant={variant}
      state="S1"
      draft={`${MENTION_TEXT_BEFORE}@${MENTION_QUERY}`}
      mentions={MENTION_SELECTED}
      caret
      model={C_MODEL_LABEL}
      tray={[TRAY_CHANGES]}
      status={{ device: "MacBook Pro", branch: "main" }}
      keyboardOpen={phone}
      menu={
        <PiMentionMenu variant={variant} pool={MENTION_POOL} query={MENTION_QUERY} selected={MENTION_SELECTED} maxHeight={phone ? 220 : 300} />
      }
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
