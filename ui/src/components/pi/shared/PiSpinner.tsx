import { Spinner, type SpinnerProps } from "@/components/kit/controls/Spinner"
import { t } from "../../../i18n/index.ts"

export interface PiSpinnerProps extends SpinnerProps {
  /**
   * Default false: spinners in stream, terminal, tray, and buttons are visual status indicators, not live regions (design §4.7: streaming body, running lines,
   * and terminal output avoid live regions; status is announced by PiStatusLine / PiComposerStatusRow). Renders role="img" + localized name.
   * true: keeps kit's original role="status" (use only when this is the sole announcement site).
   */
  live?: boolean
}

/**
 * Pi spinner (ui-a11y N4 / N5, added in P3 by p3-base): wraps kit Spinner, excluded from live regions by default, localized name defaults to "Loading"
 * (kit defaults to English "Loading"). Appearance, size, and animation match kit Spinner; reduced-motion is handled centrally in pi-theme.css.
 */
export function PiSpinner({ live = false, label = t("Loading"), ...rest }: PiSpinnerProps) {
  return <Spinner label={label} {...(live ? {} : { role: "img" })} {...rest} />
}
