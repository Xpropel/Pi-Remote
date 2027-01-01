import type { Relay } from "../../../relay/useRelay.ts"

type IdentityActions = Pick<Relay, "enableViewerIdentity" | "disableViewerIdentity" |
  "exportViewerAck" | "importViewerAck" | "markViewerBackup" | "updateViewer" | "revokeViewer">

/** All operations use the current connection owner. Enabling or forgetting
 * a viewer also reconnects with the matching authentication mode. Local
 * backup storage is read or written only by the identity controller. */
export function identityActions(relay: IdentityActions) {
  return {
    enable: relay.enableViewerIdentity,
    forget: relay.disableViewerIdentity,
    exportAck: relay.exportViewerAck,
    importAck: relay.importViewerAck,
    markBackedUp: relay.markViewerBackup,
    updateViewer: relay.updateViewer,
    revokeViewer: relay.revokeViewer,
  }
}
