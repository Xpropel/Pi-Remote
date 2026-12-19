/**
 * Session row leading marker (design §6.3 PiRowMarker, §4.7 a11y, §10). Pure functions, loaded directly by node --test.
 * test/*.test.mjs runs .ts sources directly in Node, so relative imports must include extensions.
 */
import type { AttentionItem } from "../../relay/attention.ts"
import { relativeTime } from "../../relay/devices.ts"
import { t } from "../../i18n/index.ts"

export type PiRowMarkerKind = "waiting" | "error" | "unread" | "running" | "idle" | "unloaded"

/**
 * Leading marker (reuses attention priority): waiting > unread error > running > unread done > unloaded > idle.
 * - attention: highest-priority item for this row (from attentionForRoom), or null; device-offline never attaches to a row.
 * - busy: room is running; ignored when online is false (offline rooms cannot have active turns).
 * - loaded: false = manifest-only, unloaded session (ListedSession.openable is false).
 * Offline does not alter the marker; only the row's dimmed state fades it (§3.3).
 */
export function rowMarkerOf(
  attention: Pick<AttentionItem, "kind"> | null | undefined,
  busy: boolean,
  online: boolean,
  loaded: boolean,
): PiRowMarkerKind {
  const kind = attention?.kind
  if (kind === "waiting") return "waiting"
  if (kind === "error") return "error"
  if (busy && online) return "running"
  if (kind === "done") return "unread"
  if (!loaded) return "unloaded"
  return "idle"
}

export type PiRowMarkerShape = "question-circle" | "error-dot" | "dot" | "spinner" | "hollow-circle"
export type PiRowMarkerA11y = { hidden: true } | { hidden?: false; shape: PiRowMarkerShape; role: "img"; label: string }

const A11Y: Record<Exclude<PiRowMarkerKind, "idle">, { shape: PiRowMarkerShape; label: string }> = {
  waiting: { shape: "question-circle", label: t("Waiting for your response") },
  error: { shape: "error-dot", label: t("Unread errors") },
  unread: { shape: "dot", label: t("Unread completions") },
  running: { shape: "spinner", label: t("Running") },
  unloaded: { shape: "hollow-circle", label: t("Not loaded") },
}

/** §4.7 shape and aria-label; idle renders nothing and is hidden from screen readers. */
export function rowMarkerA11y(kind: PiRowMarkerKind): PiRowMarkerA11y {
  if (kind === "idle") return { hidden: true }
  const { shape, label } = A11Y[kind]
  return { shape, role: "img", label }
}

/**
 * Accessible row name (§4.7, v1.3 R2-M-05): "title, marker label, full time", e.g. "Refund script failed, unread error, 38 min ago".
 * Omit label when idle; omit time when timestamp is absent (§1.9, never fabricate).
 */
export function sessionRowName(title: string, kind: PiRowMarkerKind, ts: number | null | undefined, now: number): string {
  const parts = [title]
  const a11y = rowMarkerA11y(kind)
  if (!a11y.hidden) parts.push(a11y.label)
  const time = relativeTime(ts, now)
  if (time) parts.push(time)
  return parts.join(t(", "))
}
