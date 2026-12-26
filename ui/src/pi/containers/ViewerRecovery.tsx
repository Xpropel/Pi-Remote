import { useState } from "react"
import { PiButton, PiCenteredState, PiMark } from "@/components/pi/shared"
import { t } from "@/i18n"
import { SettingsRoute } from "./SettingsRoute"
import type { PiContainerProps } from "./types"

/** A definitive key rejection stops the normal session view. The owner
 * can still back up the existing content key and review the identity. */
export function ViewerRecovery(props: PiContainerProps) {
  const { relay, ui, act, variant } = props
  const [review, setReview] = useState(false)
  if (review && ui.view === "settings") return <SettingsRoute p={props} identityOnly />
  const revoked = relay.viewerIdentity.lastError === "device_revoked"
  const settings = () => {
    setReview(true)
    act.openSettings()
  }
  return (
    <main data-viewer-recovery={revoked ? "revoked" : "rejected"}
      className="flex h-full min-h-0 items-center justify-center overflow-auto py-5">
      <PiCenteredState
        icon={<PiMark size={34} />}
        title={<span role="alert">{revoked ? t("Access for this viewer was revoked.") : t("The relay rejected this viewer’s identity.")}</span>}
        body={revoked
          ? t("Your local keys are unchanged. Back up your content key in Device settings before removing this identity.")
          : t("Automatic sign-in has stopped. Review the identity in Device settings or try the same key again.")}
        actionsClassName={variant === "phone" ? "flex-col" : undefined}
        actions={<>
          <PiButton variant={variant} kind="primary" onClick={settings}>{t("Open Device settings")}</PiButton>
          <PiButton variant={variant} kind="outline" disabled={relay.trying} onClick={relay.retryViewerIdentityAuth}>
            {relay.trying ? t("Connecting") : t("Retry key sign-in")}
          </PiButton>
        </>}
      />
    </main>
  )
}
