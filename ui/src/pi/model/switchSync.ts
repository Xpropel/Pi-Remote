/**
 * Device-owned switches have no local authority before the first complete
 * report. Only an explicit departure from that report can initiate a write.
 * While a change is in flight, a stale report must not undo the user's
 * choice or cause a second send. The next matching report confirms it.
 */
export type SwitchSyncMode = "pending" | "device"

export type SwitchSyncEntry = {
  mode: SwitchSyncMode
  /** Last value reported by the device. */
  sent: string | null
  /** Value already submitted and awaiting a confirming report. */
  pushed?: string
}

export function switchSyncEntryInit(): SwitchSyncEntry {
  return { mode: "pending", sent: null }
}

/**
 * Fold one ext_status report into the entry. `reported` is the
 * serialized device value, or null when the snapshot carried no switch
 * state for this switch. `current` is the viewer's serialized local
 * value at fold time (optional; only used to protect an in-flight
 * push). Returns the next entry plus `adopt`: the value the caller
 * must write into the local prefs (null = leave them alone).
 */
export function switchSyncOnReport(
  entry: SwitchSyncEntry,
  reported: string | null,
  current?: string,
): { entry: SwitchSyncEntry; adopt: string | null } {
  if (reported === null) return { entry, adopt: null }
  if (entry.mode === "device" && entry.pushed !== undefined && entry.pushed !== reported && current === entry.pushed) {
    // A push is in flight and this report predates it (it carries the
    // pre-push device value): move the baseline, keep the local value
    // the user just chose, keep the push outstanding.
    return { entry: { mode: "device", sent: reported, pushed: entry.pushed }, adopt: null }
  }
  return { entry: { mode: "device", sent: reported }, adopt: reported }
}

/** May this viewer push `current` (its serialized local value) now? */
export function switchSyncShouldPush(entry: SwitchSyncEntry, current: string): boolean {
  if (entry.mode === "pending") return false
  if (entry.pushed !== undefined) return entry.pushed !== current
  return entry.sent !== current
}

/** A transport acknowledgment does not confirm the device setting. */
export function switchSyncAfterPush(entry: SwitchSyncEntry, current: string): SwitchSyncEntry {
  return entry.mode === "device" ? { ...entry, pushed: current } : entry
}

/** Settings display only confirmed values. */
export type SwitchSyncView = {
  mode: SwitchSyncMode
  dialogRemoteAnswer: boolean | null
  approvalGateEnabled: boolean | null
  approvalGateTier: string | null
  askUserEnabled: boolean | null
}

export const SWITCH_SYNC_PENDING_VIEW: SwitchSyncView = {
  mode: "pending",
  dialogRemoteAnswer: null,
  approvalGateEnabled: null,
  approvalGateTier: null,
  askUserEnabled: null,
}

function reportedBool(entry: SwitchSyncEntry | undefined): boolean | null {
  if (!entry || entry.mode !== "device" || entry.sent === null) return null
  return entry.sent === "true"
}

/** All three settings belong to one complete report. */
export function switchSyncViewFromEntries(
  dialog: SwitchSyncEntry | undefined,
  gate: SwitchSyncEntry | undefined,
  ask: SwitchSyncEntry | undefined,
): SwitchSyncView {
  if (dialog?.mode !== "device" || gate?.mode !== "device" || ask?.mode !== "device") return SWITCH_SYNC_PENDING_VIEW
  let approvalGateEnabled: boolean | null = null
  let approvalGateTier: string | null = null
  if (gate && gate.sent !== null) {
    const cut = gate.sent.indexOf("|")
    if (cut > 0) {
      approvalGateEnabled = gate.sent.slice(0, cut) === "true"
      approvalGateTier = gate.sent.slice(cut + 1) || null
    }
  }
  return {
    mode: "device",
    dialogRemoteAnswer: reportedBool(dialog),
    approvalGateEnabled,
    approvalGateTier,
    askUserEnabled: reportedBool(ask),
  }
}

/* ------------------------------------------------------------------ */
/* Display state: is device truth even reachable from this viewer?    */

/** The viewer-identity facts the switch display decision needs. */
export type SwitchViewerIdentityLike = {
  hasIdentity: boolean
  registered: boolean
}

/**
 * How a settings surface may present the device-owned switches:
 * - "device": a device report arrived; the view carries device truth.
 * - "pending": a usable viewer identity exists and the first device
 *   report is still in flight; the switches stay inert until it lands
 *   (the FIX-GATE behavior, unchanged).
 * - "identity-required": the view is still pending AND this viewer has
 *   no usable identity (none generated, or generated but not
 *   registered). Device reports only flow to registered,
 *   key-authenticated viewers, so the pending state can never resolve
 *   from here and the local preference values are NOT device truth:
 *   the surface must say identity is required and offer the enable
 *   action instead of displaying local values (D-1).
 */
export type SwitchDisplayState = "device" | "pending" | "identity-required"

export function switchDisplayStateOf(
  view: SwitchSyncView,
  identity: SwitchViewerIdentityLike | null | undefined,
): SwitchDisplayState {
  if (view.mode === "device") return "device"
  return identity != null && identity.hasIdentity && identity.registered ? "pending" : "identity-required"
}

/* ------------------------------------------------------------------ */
/* Adopted values for the prefs dual-write (E5)                        */

/**
 * The switch values one device report adopted, field by field: a field
 * is present only when that switch's fold actually adopted the report
 * (an in-flight push keeps its field out, so the viewer's just-chosen
 * value is never overwritten by the report that predates the push).
 * useRelay publishes these so the app root can write them into the
 * PiPrefs copy (act.setPref) as well as the legacy key -- adoption
 * used to rewrite only the legacy key, leaving any direct reader of
 * prefs.dialogRemoteAnswer / prefs.askUserEnabled /
 * prefs.approvalGateEnabled with the stale local copy.
 */
export type AdoptedSwitchValues = {
  dialogRemoteAnswer?: boolean
  askUserEnabled?: boolean
  approvalGateEnabled?: boolean
  approvalGateTier?: string
}
