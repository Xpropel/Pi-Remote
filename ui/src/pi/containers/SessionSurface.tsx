import { usePiStatic } from "@/components/pi/shared/layers"
import type { PiTheme } from "@/components/pi/shared/viewport"
import { DesktopApp } from "./DesktopApp"
import { PhoneApp } from "./PhoneApp"
import { DeviceHubContainer } from "./DeviceHubContainer"
import { ViewerRecovery } from "./ViewerRecovery"
import type { PiContainerProps } from "./types"

/** Connected views share the session and editor code. A fresh sign-in needs none of it. */
export default function SessionSurface(props: PiContainerProps & { theme?: PiTheme }) {
  const { variant, theme, ...app } = props
  const { relay, ui } = app
  const isStatic = usePiStatic()
  if (!relay.authed && relay.authError && relay.viewerIdentity.registered) return <ViewerRecovery {...props} />
  if (ui.deviceHub && !isStatic) return <DeviceHubContainer {...app} variant={variant} theme={theme} />
  return variant === "desktop" ? <DesktopApp {...app} theme={theme} /> : <PhoneApp {...app} theme={theme} />
}
