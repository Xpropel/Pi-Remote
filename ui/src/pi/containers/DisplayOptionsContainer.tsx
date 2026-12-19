import { PiDisplayOptions } from "@/components/pi/composer"
import { PiSheet } from "@/components/pi/shared"
import { usePiStatic } from "@/components/pi/shared/layers"
import { usePrefsWriter, useSettingsPrefs } from "./cShared"
import { PI_UI_IDS, type PiContainerProps } from "./types"
import { t } from "../../i18n/index.ts"

/**
 * Display options (plan §7.3 quick-settings, P5.5, lane c): preferences.
 * "Group by: device / none" writes act.setPref("grouping", ...) (expanded clears automatically); section a's SidebarContainer reads ui.prefs.grouping. Top bar still has no entry.
 *
 * DisplayOptionsContainer: desktop menu content; section a's SidebarContainer passes it to PiSidebar optionsMenu (anchored menu on account area sliders button).
 * DisplayOptionsSheet: mobile sheet (PhoneApp sheet slot), shown when ui.sheet?.id === PI_UI_IDS.displayOptions (opened by section a's account bar sliders button).
 * DisplayOptionsOverlay: in static mode (#/live screenshots), renders in the shell overlay slot when desktop menu is open (ui.menu?.id === PI_UI_IDS.displayOptions) matching the gallery screen
 * (PiMenu renders only its trigger in static mode, p4-lanes §1.3); mounted by DialogsContainer, renders nothing when interactive.
 */

function useDisplayOptions(p: PiContainerProps) {
  const { act, variant } = p
  const prefs = useSettingsPrefs(p)
  const write = usePrefsWriter(p)
  return {
    prefs,
    onPrefsChange: write,
    onOpenSettings: () => {
      if (variant === "phone") act.closeSheet()
      else act.closeMenu()
      act.openSettings()
    },
  }
}

export function DisplayOptionsContainer(props: PiContainerProps) {
  const data = useDisplayOptions(props)
  return <PiDisplayOptions variant="desktop" {...data} />
}

export function DisplayOptionsSheet(props: PiContainerProps) {
  const data = useDisplayOptions(props)
  if (props.ui.sheet?.id !== PI_UI_IDS.displayOptions) return null
  return (
    <PiSheet
      title={t("Display options")}
      bodyClassName="px-2"
      onOpenChange={(open) => {
        if (!open) props.act.closeSheet()
      }}
    >
      <PiDisplayOptions variant="phone" bare {...data} />
    </PiSheet>
  )
}

export function DisplayOptionsOverlay(props: PiContainerProps) {
  const isStatic = usePiStatic()
  const data = useDisplayOptions(props)
  if (!isStatic || props.variant !== "desktop" || props.ui.menu?.id !== PI_UI_IDS.displayOptions) return null
  return (
    // Not modal: no backdrop dim; overlay sits 4px above account area (height 52), left-aligned with left sidebar (same as gallery c/quick-settings)
    <div className="pointer-events-none absolute inset-0">
      <div className="pointer-events-auto absolute bottom-[56px] left-2">
        <PiDisplayOptions static variant="desktop" {...data} />
      </div>
    </div>
  )
}
