import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { ModelExplainerCard } from "@/components/kit/menu/ModelExplainerCard"
import { TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiComposerDock } from "@/components/pi/composer"
import { CDesktop, CPhoneChat, CTranscript } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL, C_MODELS, THINKING_CURRENT, THINKING_LEVELS } from "@/pi/dev/fixtures/gallery/c"
import { PiModelMenu } from "@/components/pi/composer/PiModelMenu"
import { PiRoot, PiSheet } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "model-menu",
  area: "c",
  title: "Model picker",
  states: [
    "Switching (trailing Spinner)",
    "Switch failed (reverts picker + warning notice)",
    "Unconfigured providers omitted (configure in Settings)",
    "Keyboard open (popover above composer instead of sheet)",
  ],
  notes:
    "E10 E11 G02; 2026-11-09 redesign (Cursor-style structure): search -> model list (configured only; name + trailing column, checkmark on active; Qwen3 Coder unconfigured and excluded). Desktop hover shows trailing Edit and side explainer card (fact rows + cost note, reusing ch4/ModelExplainerCard; amber cost line is the only amber in the app); clicking Edit opens parameter panel (context variant + thinking level). Phone uses a two-level PiSheet: Edit stays visible at row end, tapping Edit / active row drills into level-2 params without an explainer card. Mock model list.",
}

const HOVER = "google/gemini-2.5-pro"
/** Explainer card when hovering Gemini: facts (window + image support) and cost note only, no invented blurb (redesign §2.4) */
const GEMINI_FACTS_EXPLAINER = {
  title: "Gemini 2.5 Pro",
  tagline: [] as string[],
  context: "1M context window · Images supported",
  cost: ["Above 200k input tokens,", "unit price doubles"],
  version: ["google/gemini-2.5-pro"],
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  // Desktop: right edge aligns with model trigger (composer padding 10 + round button 26 + gap 10 = 46); explainer sits 8px right of menu, vertically centered on hovered row
  const menu = phone ? undefined : (
    <div className="flex justify-end pr-[46px]">
      <PiModelMenu static
        models={C_MODELS}
        thinkingLevels={THINKING_LEVELS}
        thinking={THINKING_CURRENT}
        variant="desktop"
        hoverKey={HOVER}
        explainer={
          // Use Pi warning amber for cost note (C5: --cw-orange is only 3.1:1 on white); scoped to this card only
          <ModelExplainerCard
            data-cw-id="pi-model-explainer"
            explainer={GEMINI_FACTS_EXPLAINER}
            className="[--cw-orange:var(--cw-pi-warning,#8A6516)]"
          />
        }
      />
    </div>
  )
  const dock = (
    <PiComposerDock static
      variant={variant}
      state="S0"
      model={C_MODEL_LABEL}
      tray={[TRAY_CHANGES]}
      status={{ device: "MacBook Pro", branch: "main" }}
      modelOpen
      menu={menu}
    />
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <CPhoneChat
          roomId="r-s1"
          dock={dock}
          sheet={
            <PiSheet static title="Model" bodyClassName="px-4">
              <PiModelMenu static variant="phone" models={C_MODELS} thinkingLevels={THINKING_LEVELS} thinking={THINKING_CURRENT} />
            </PiSheet>
          }
        >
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
