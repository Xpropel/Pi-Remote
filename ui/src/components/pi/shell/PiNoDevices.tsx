import { cn } from "@/lib/utils"
import { SuggestionPills } from "@/components/kit/composer/SuggestionPills"
import { Plus } from "@/components/kit/icons"
import { PiCenteredState, PiMark, PiStepIndicator, usePiStatic } from "@/components/pi/shared"
import { t } from "../../../i18n/index.ts"

export interface PiNoDevicesProps {
  variant: "desktop" | "phone"
  /** Relay does not declare device.token: hide "Pair new device" and show setup instructions only (states) */
  pairingSupported?: boolean
  /** P5: click "Pair new device" (opens devices & pairing). Unwired in static mode */
  onPair?: () => void
  /** P5: click "View setup guide" */
  onGuide?: () => void
  className?: string
}

const PILLS_ID = "pi-no-devices-pills"
const STEPS = [t("Generate a pairing code with the admin token under Settings › Devices"), t("Run the pairing command provided on the page in your computer's terminal")]

/**
 * No devices yet (design §3.3 no-devices; PiCenteredState + PiMark + ch4/SuggestionPills).
 * Two-step guide + one black and one outlined pill; stacked full-width 44px pills on phone.
 * Interactive (P5): kit SuggestionPills has no per-pill callback; pills render <button data-cw-id="<id>-<key>">, dispatched here by data-cw-id (kit unchanged).
 */
export function PiNoDevices({ variant, pairingSupported = true, onPair, onGuide, className }: PiNoDevicesProps) {
  const isStatic = usePiStatic()
  const phone = variant === "phone"
  const items = pairingSupported
    ? [
        { key: "pair", label: t("Pair a new device"), primary: true, icon: <Plus strokeWidth={2} /> },
        { key: "guide", label: t("View connection instructions") },
      ]
    : [{ key: "guide", label: t("View connection instructions"), primary: true }]
  return (
    <PiCenteredState
      icon={<PiMark size={32} />}
      title={<span className="pi-balance">{t("No computers are connected to Pi-Remote yet")}</span>}
      body={
        <PiStepIndicator
          className="mt-2"
          steps={STEPS.map((step, index) => ({
            title: step,
            active: index === 0,
          }))}
        />
      }
      actions={
        <SuggestionPills
          data-cw-id={PILLS_ID}
          items={items}
          className={cn(phone && "w-full flex-col items-stretch gap-2.5")}
          pillClassName={phone ? "h-11 w-full justify-center text-[15px]" : undefined}
          onClick={
            isStatic
              ? undefined
              : (event) => {
                  const id = (event.target as Element).closest("[data-cw-id]")?.getAttribute("data-cw-id")
                  if (id === `${PILLS_ID}-pair`) onPair?.()
                  else if (id === `${PILLS_ID}-guide`) onGuide?.()
                }
          }
        />
      }
      actionsClassName={phone ? "w-full" : undefined}
      className={className}
    />
  )
}
