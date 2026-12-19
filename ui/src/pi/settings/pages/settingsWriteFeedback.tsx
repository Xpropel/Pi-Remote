/**
 * Settings > write bridge feedback (shared copy and structure for desktop / phone).
 *
 * Success: "Saved; restart pi to take effect", with `reloadHint` inside expandable "Notes";
 * Failure: rollback is handled by useSettingsWriter; this component only displays the honest reason (extension update needed / device offline / not written).
 * Persistent fallback copy when idle has 3 modes: loading / read-only reason / saved pending restart (not read-only).
 * Tone is set via data-settings-write-feedback; desktop .settings-note and phone .sm-note style colors via --st-*.
 */
import { useEffect, useState, type ReactNode } from "react"
import { CircleAlert, CircleCheck, Info, LoaderCircle, Lock, RotateCw, TriangleAlert, type LucideIcon } from "lucide-react"
import { useOptionalSettings } from "../SettingsContext.tsx"
import {
  SETTINGS_RESTART_APPLIED_TEXT,
  SETTINGS_WRITE_OK_TEXT,
  SETTINGS_WRITE_PENDING_RESTART_TEXT,
  SETTINGS_WRITE_READING_TEXT,
} from "./settingsWrite.ts"
import type { SettingsWriteFeedback } from "./settingsWriteHooks.ts"
import { SettingsPiRestartDialog, useSettingsPiRestart } from "./useSettingsPiRestart.tsx"
import { t } from "../../../i18n/index.ts"

type NoteTone = SettingsWriteFeedback["tone"] | "pending" | "readonly" | "loading"
type NotePrefix = "settings-note" | "sm-note"

const TONE_ICON: Record<NoteTone, LucideIcon> = {
  ok: CircleCheck,
  warn: TriangleAlert,
  bad: CircleAlert,
  pending: Info,
  readonly: Lock,
  loading: LoaderCircle,
}

function fallbackTone(fallback: string): "pending" | "readonly" | "loading" {
  if (fallback === SETTINGS_WRITE_PENDING_RESTART_TEXT) return "pending"
  if (fallback === SETTINGS_WRITE_READING_TEXT) return "loading"
  return "readonly"
}

function Note({ prefix, tone, children }: { prefix: NotePrefix; tone: NoteTone; children: ReactNode }) {
  const Icon = TONE_ICON[tone]
  return (
    <div className={prefix} role={tone === "bad" ? "alert" : "status"} data-settings-write-feedback={tone}>
      <Icon size={14} strokeWidth={2} aria-hidden="true" className={`${prefix}-icon`} />
      <div className={`${prefix}-body`}>{children}</div>
    </div>
  )
}

function FeedbackBody({ feedback, prefix }: { feedback: SettingsWriteFeedback; prefix: NotePrefix }) {
  return (
    <>
      <span>{feedback.text}</span>
      {feedback.detail ? <span className={`${prefix}-detail`}> · {feedback.detail}</span> : null}
      {feedback.hint ? (
        <details className={`${prefix}-details`}>
          <summary>{t("Notes")}</summary>
          <span>{feedback.hint}</span>
        </details>
      ) : null}
    </>
  )
}

function WriteNote({
  prefix,
  viewport,
  feedback,
  fallback,
}: {
  prefix: NotePrefix
  viewport: "desktop" | "phone"
  feedback: SettingsWriteFeedback | null
  fallback?: string | null
}) {
  const settings = useOptionalSettings()
  const restart = useSettingsPiRestart(settings?.p.relay, settings?.act.notify)
  const [triggeredHere, setTriggeredHere] = useState(false)

  useEffect(() => {
    if (restart.phase === "idle") setTriggeredHere(false)
  }, [restart.phase])

  const feedbackNeedsRestart = Boolean(feedback && feedback.text === SETTINGS_WRITE_OK_TEXT)
  const fallbackNeedsRestart = !feedback && fallback === SETTINGS_WRITE_PENDING_RESTART_TEXT
  const needsRestart = feedbackNeedsRestart || fallbackNeedsRestart
  const showAction = settings !== null && (needsRestart || (triggeredHere && restart.phase === "failed"))

  let tone: NoteTone | null = null
  let content: ReactNode = null

  if (triggeredHere && restart.phase === "running") {
    tone = "loading"
    content = (
      <div className={`${prefix}-restart-row`}>
        <span>{t("Restarting Pi. Saved settings will take effect automatically when complete…")}</span>
        <button
          type="button"
          className={`${prefix}-action`}
          data-settings-restart-pi=""
          disabled
        >
          <RotateCw size={12} strokeWidth={2} aria-hidden="true" />
          <span>{t("Restarting…")}</span>
        </button>
      </div>
    )
  } else if (!feedback && triggeredHere && restart.phase === "succeeded") {
    tone = "ok"
    content = <span>{SETTINGS_RESTART_APPLIED_TEXT}</span>
  } else if (feedback) {
    tone = showAction && restart.phase === "failed" ? "bad" : feedback.tone
    content = (
      <>
        <div className={`${prefix}-restart-row`}>
          <div className={`${prefix}-restart-copy`}>
            <FeedbackBody feedback={feedback} prefix={prefix} />
            {showAction && restart.phase === "failed" ? (
              <div className={`${prefix}-restart-error`}>{t("Failed to restart Pi:")}{restart.error || t("Check the status under “Device › System Operations”")}
              </div>
            ) : !restart.target.canRestart && showAction && restart.target.reason ? (
              <div className={`${prefix}-restart-reason`}>{restart.target.reason}</div>
            ) : null}
          </div>
          {showAction ? (
            <button
              type="button"
              className={`${prefix}-action`}
              data-settings-restart-pi=""
              disabled={!restart.target.canRestart || restart.running}
              title={!restart.target.canRestart ? restart.target.reason : undefined}
              onClick={() => {
                setTriggeredHere(true)
                restart.requestRestart()
              }}
            >
              <RotateCw size={12} strokeWidth={2} aria-hidden="true" />
              <span>{restart.running ? t("Restarting…") : restart.phase === "failed" ? t("Retry restart") : t("Restart Pi")}</span>
            </button>
          ) : null}
        </div>
      </>
    )
  } else if (fallback) {
    tone =
      showAction && restart.phase === "failed"
        ? "bad"
        : showAction && restart.running
          ? "loading"
          : fallbackTone(fallback)
    content = (
      <div className={`${prefix}-restart-row`}>
        <div className={`${prefix}-restart-copy`}>
          <span>{restart.running ? t("Restarting Pi. Saved settings will take effect automatically when complete…") : fallback}</span>
          {showAction && restart.phase === "failed" ? (
            <div className={`${prefix}-restart-error`}>{t("Failed to restart Pi:")}{restart.error || t("Check the status under “Device › System Operations”")}
            </div>
          ) : !restart.target.canRestart && showAction && restart.target.reason ? (
            <div className={`${prefix}-restart-reason`}>{restart.target.reason}</div>
          ) : null}
        </div>
        {showAction ? (
          <button
            type="button"
            className={`${prefix}-action`}
            data-settings-restart-pi=""
            disabled={!restart.target.canRestart || restart.running}
            title={!restart.target.canRestart ? restart.target.reason : undefined}
            onClick={() => {
              setTriggeredHere(true)
              restart.requestRestart()
            }}
          >
            <RotateCw size={12} strokeWidth={2} aria-hidden="true" />
            <span>{restart.running ? t("Restarting…") : restart.phase === "failed" ? t("Retry restart") : t("Restart Pi")}</span>
          </button>
        ) : null}
      </div>
    )
  }

  if (!tone && !restart.confirmOpen) return null
  return (
    <>
      {tone ? (
        <Note prefix={prefix} tone={tone}>
          {content}
        </Note>
      ) : null}
      {settings ? <SettingsPiRestartDialog viewport={viewport} restart={restart} /> : null}
    </>
  )
}

export function SettingsWriteNote({
  feedback,
  fallback,
}: {
  feedback: SettingsWriteFeedback | null
  /** Read-only reason when settings cannot be loaded, or persistent "pending restart" notice; hidden while feedback is active. */
  fallback?: string | null
}) {
  return <WriteNote prefix="settings-note" viewport="desktop" feedback={feedback} fallback={fallback} />
}

export function MobileSettingsWriteNote({
  feedback,
  fallback,
}: {
  feedback: SettingsWriteFeedback | null
  fallback?: string | null
}) {
  return <WriteNote prefix="sm-note" viewport="phone" feedback={feedback} fallback={fallback} />
}
