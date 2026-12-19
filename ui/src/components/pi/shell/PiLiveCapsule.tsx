import { useEffect, useState, useSyncExternalStore } from "react"
import { ArrowUpRight, Check, AlertTriangle, HelpCircle, X, XCircle } from "lucide-react"
import {
  clearLiveCapsule,
  getLiveCapsuleSnapshot,
  subscribeLiveCapsule,
  type LiveCapsuleSnapshot,
  type LiveUpdatePhase,
} from "@/platform/liveActivity"
import { ProviderIcon } from "@/components/pi/composer/ProviderIcon"
import { cn } from "@/lib/utils"
import { t } from "../../../i18n/index.ts"

function contextRingGlyph(pct?: number): string {
  if (typeof pct !== "number" || pct < 0 || pct > 100) return ""
  if (pct <= 0) return `○${pct}%`
  if (pct <= 35) return `◔${pct}%`
  if (pct <= 65) return `◑${pct}%`
  if (pct <= 89) return `◕${pct}%`
  return `●${pct}%`
}

function isAnimatedPhase(phase: LiveUpdatePhase): boolean {
  return phase === "working" || phase === "thinking" || phase === "running"
}

function formatTimer(startedAt: number, now: number): string {
  const secs = Math.max(0, Math.floor((now - startedAt) / 1000))
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return `${m}:${String(s).padStart(2, "0")}`
}

function cleanWord(base: string, fallback: string): string {
  return (base || fallback).replace(/\.+$/, "").trim() || fallback
}

function useLiveTimer(active: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const id = window.setInterval(() => {
      setNow(Date.now())
    }, 1000)
    return () => window.clearInterval(id)
  }, [active])
  return now
}

function PhaseBadgeIcon({ phase }: { phase: LiveUpdatePhase }) {
  if (phase === "done") return <Check size={11} strokeWidth={2.5} aria-hidden />
  if (phase === "asking") return <HelpCircle size={11} strokeWidth={2.3} aria-hidden />
  if (phase === "waiting") return <AlertTriangle size={11} strokeWidth={2.3} aria-hidden />
  if (phase === "error") return <XCircle size={11} strokeWidth={2.3} aria-hidden />
  return null
}

function TaskRows({ lines }: { lines: readonly string[] }) {
  return (
    <div data-pi-live-tasks="" className="mt-2.5 flex flex-col gap-1">
      {lines.slice(0, 3).map((line, i) => {
        const mark = line.slice(0, 1)
        const text = line.slice(1).trim()
        const kind = mark === "✓" ? "done" : mark === "▸" ? "active" : "pending"
        return (
          <div key={`${i}-${line}`} className="flex items-center gap-1.5 text-[12px] leading-snug">
            <span
              className="pi-live-island-task-mark inline-flex w-3 shrink-0 justify-center font-bold"
              data-kind={kind}
              aria-hidden
            >
              {mark}
            </span>
            <span
              className={cn(
                "truncate",
                kind === "active" ? "font-semibold opacity-100" : kind === "done" ? "opacity-75" : "opacity-50",
              )}
            >
              {text}
            </span>
          </div>
        )
      })}
    </div>
  )
}

function MilestoneProgressBar({ snap }: { snap: LiveCapsuleSnapshot }) {
  const total = snap.taskTotal ?? 0
  const completed = snap.taskCompleted ?? 0
  const deterministic = typeof snap.progress === "number" && snap.progress >= 0 && snap.progress <= 100 && total > 0
  const showPoints = total >= 2 && total <= 8 && (deterministic || snap.phase === "done")
  const allDone = snap.phase === "done"
  const pct = deterministic ? Math.max(6, Math.min(100, snap.progress!)) : undefined

  return (
    <div className="relative mt-3 flex h-2 items-center">
      <div className="pi-live-island-track w-full">
        <div
          className="pi-live-island-fill"
          data-phase={snap.phase}
          data-deterministic={deterministic ? "true" : undefined}
          style={pct !== undefined ? { width: `${pct}%` } : undefined}
        />
      </div>
      {showPoints
        ? Array.from({ length: total - 1 }, (_, idx) => {
            const step = idx + 1
            const leftPct = Math.round((step * 100) / total)
            const reached = allDone || step <= completed
            return (
              <span
                key={step}
                aria-hidden
                className="pi-live-island-point"
                data-reached={reached ? "true" : "false"}
                style={{ left: `${leftPct}%` }}
              />
            )
          })
        : null}
    </div>
  )
}

/**
 * Floating In-App Dynamic Island / Fluid Cloud live capsule for mobile native apps.
 *
 * Renders centered right beneath the top safe area ONLY while an AI turn is actively
 * working/thinking/running, waiting for user confirmation, freshly finished ("Worked"),
 * failed, or running a live preview demo. Tapping smoothly expands between compact pill
 * and rich 3-task / live-detail card with milestone progress dots and quick session jump.
 */
export function PiLiveCapsule({
  onOpenRoom,
  currentRoomId,
  className,
}: {
  onOpenRoom?: (roomId: string) => void
  currentRoomId?: string
  className?: string
}) {
  const snap = useSyncExternalStore(subscribeLiveCapsule, getLiveCapsuleSnapshot, getLiveCapsuleSnapshot)
  const [expanded, setExpanded] = useState(false)
  const visible = snap.phase !== "idle"
  const animated = isAnimatedPhase(snap.phase)
  const now = useLiveTimer(visible && animated)

  useEffect(() => {
    if (!visible) setExpanded(false)
  }, [visible])

  if (!visible) return null

  const titleText = cleanWord(snap.title, "Working")
  const chipText = cleanWord(snap.chip, "Working")
  const timerText = formatTimer(snap.startedAt || now, now)
  const hasTasks = Boolean(snap.taskLines && snap.taskLines.length > 0)
  const canJump = Boolean(onOpenRoom && snap.roomId && snap.roomId !== "demo" && snap.roomId !== currentRoomId)

  return (
    <div
      data-pi-live-capsule={snap.phase}
      data-pi-live-expanded={expanded ? "true" : "false"}
      className={cn("pointer-events-none fixed inset-x-0 z-(--cw-pi-z-chrome) flex justify-center px-4", className)}
      style={{ top: "calc(var(--cw-pi-safe-top, 0px) + 6px)" }}
    >
      {!expanded ? (
        <button
          type="button"
          aria-label={t("Expand live status capsule")}
          onClick={() => setExpanded(true)}
          className="pi-live-island-shell pointer-events-auto inline-flex h-[34px] max-w-[260px] items-center gap-2 rounded-full px-3.5 text-left active:scale-[0.97]"
        >
          <span
            className={cn(
              "inline-flex items-center gap-2 min-w-0",
              animated && "pi-live-island-shimmer-group",
            )}
          >
            <span className="shrink-0 text-[12px] leading-none font-bold tracking-[-0.03em]">Pi</span>
            <span className="truncate text-[12px] font-semibold tracking-[-0.01em]">{chipText}</span>
          </span>
          {animated ? (
            <span className="ml-0.5 font-mono text-[11px] font-medium tabular-nums opacity-75">{timerText}</span>
          ) : (
            <span className="pi-live-island-chip inline-flex items-center rounded-full p-0.5" data-phase={snap.phase}>
              <PhaseBadgeIcon phase={snap.phase} />
            </span>
          )}
        </button>
      ) : (
        <div
          role="status"
          className="pi-live-island-shell pointer-events-auto w-full max-w-[356px] rounded-[24px] px-4 py-3.5"
        >
          <div className="flex items-center gap-3">
            <div
              className="pi-live-island-emblem flex size-9 shrink-0 items-center justify-center rounded-[11px]"
              data-phase={snap.phase}
            >
              <span
                className={cn(
                  "text-[15px] leading-none font-bold tracking-[-0.03em]",
                  animated && "pi-live-island-shimmer-text",
                )}
              >
                Pi
              </span>
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span
                  className={cn(
                    "truncate text-[14px] leading-tight font-semibold tracking-[-0.01em]",
                    animated && "pi-live-island-shimmer-text",
                  )}
                >
                  {titleText}
                </span>
                <span className="shrink-0 text-[11px] opacity-45">Pi-Remote</span>
              </div>
              {!hasTasks && <p className="mt-0.5 mb-0 truncate text-[12px] leading-snug opacity-70">{snap.detail}</p>}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {animated ? (
                <span className="pi-live-island-chip inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-mono text-[12px] font-semibold tabular-nums">
                  <span className="pi-live-island-dot size-1.5 rounded-full" data-phase={snap.phase} />
                  {timerText}
                </span>
              ) : (
                <span
                  className="pi-live-island-chip inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold"
                  data-phase={snap.phase}
                >
                  <PhaseBadgeIcon phase={snap.phase} />
                  {chipText}
                </span>
              )}
              <button
                type="button"
                aria-label={t("Collapse live status capsule")}
                onClick={() => setExpanded(false)}
                className="inline-flex size-6 items-center justify-center rounded-full bg-transparent text-inherit opacity-60 hover:opacity-100"
              >
                <X size={13} strokeWidth={2.2} aria-hidden />
              </button>
            </div>
          </div>

          {hasTasks && <TaskRows lines={snap.taskLines!} />}
          <MilestoneProgressBar snap={snap} />

          {(canJump || snap.demo) && (
            <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px]">
              <span className="opacity-50">{snap.demo ? "Live Activity Preview" : "Active Session"}</span>
              <div className="flex items-center gap-2">
                {canJump && (
                  <button
                    type="button"
                    onClick={() => {
                      if (snap.roomId) onOpenRoom?.(snap.roomId)
                      setExpanded(false)
                    }}
                    className="pi-live-island-chip inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
                  >
                    <span>{t("Open session")}</span>
                    <ArrowUpRight size={11} strokeWidth={2.2} aria-hidden />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    clearLiveCapsule()
                    setExpanded(false)
                  }}
                  className="bg-transparent p-0 text-[11px] text-inherit opacity-55 hover:opacity-90"
                >{t("Close")}</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Interactive visual preview card embedded inside Settings -> Notifications showing
 * how the Dynamic Island (iOS) / Fluid Cloud (Android) capsule and expanded 3-task
 * milestone card appear in real time. Syncs live when the user taps "Test Dynamic Island" / "Test Fluid Cloud".
 */
export function PiLiveIslandPreview({
  platform,
  className,
}: {
  platform: "ios" | "android"
  className?: string
}) {
  const live = useSyncExternalStore(subscribeLiveCapsule, getLiveCapsuleSnapshot, getLiveCapsuleSnapshot)
  const isLive = live.phase !== "idle"
  const defaultTasks =
    platform === "ios"
      ? ["✓ Inspect relay state", "▸ Update Dynamic Island card", "○ Verify on iPhone"]
      : ["✓ Inspect relay state", "▸ Update Fluid Cloud card", "○ Verify on device"]
  const snap: LiveCapsuleSnapshot = isLive
    ? live
    : {
        phase: "working",
        chip: "Working",
        title: "Working · 1/3",
        sessionTitle: "Say hello in one short sentence",
        modelProvider: "deepseek",
        modelId: "deepseek-v4.1-flash",
        contextPercent: 24,
        activeTask: platform === "ios" ? "▸ Update Dynamic Island card" : "▸ Update Fluid Cloud card",
        liveActivityText: "Syncing provider brand icons and 4-slot layout",
        detail: defaultTasks.join("\n"),
        taskLines: defaultTasks,
        progress: 45,
        taskCompleted: 1,
        taskTotal: 3,
        startedAt: 0,
      }

  const animated = isAnimatedPhase(snap.phase)
  const now = useLiveTimer(animated)
  const headlineText = snap.sessionTitle || cleanWord(snap.title, "Working")
  const chipText = cleanWord(snap.chip, "Working")
  const timerText = isLive && snap.startedAt > 0 ? formatTimer(snap.startedAt, now) : "0:06"
  const hasTasks = Boolean(snap.taskLines && snap.taskLines.length > 0)
  const ringText = contextRingGlyph(snap.contextPercent)
  const modelLine = [snap.modelId, ringText].filter(Boolean).join(" · ")
  const hasBrand = Boolean(snap.modelProvider || snap.modelId)

  return (
    <div
      data-pi-live-preview={platform}
      data-pi-live-phase={snap.phase}
      className={cn("flex flex-col items-center gap-3 px-4 py-4", className)}
    >
      {/* Compact Dynamic Island / Fluid Cloud top capsule: Pi + clean English status */}
      <div className="pi-live-island-shell inline-flex h-[32px] min-w-[168px] items-center justify-between gap-4 rounded-full px-3.5">
        <span
          className={cn(
            "inline-flex w-full items-center justify-between gap-4",
            animated && "pi-live-island-shimmer-group",
          )}
        >
          <span className="text-[12px] leading-none font-bold tracking-[-0.03em]">Pi</span>
          <span className="text-[11px] font-semibold tracking-[-0.01em]">{chipText}</span>
        </span>
      </div>

      {/* Expanded Lock Screen / Dynamic Island Live Activity Card (4-slot semantic parity) */}
      <div className="pi-live-island-shell w-full rounded-[20px] px-3.5 py-3">
        <div className="flex items-center gap-3">
          <div
            className="pi-live-island-emblem flex size-9 shrink-0 items-center justify-center rounded-[11px]"
            data-phase={snap.phase}
          >
            {hasBrand ? (
              <ProviderIcon provider={snap.modelProvider} model={snap.modelId} size={22} className="text-current" />
            ) : (
              <span
                className={cn(
                  "text-[15px] leading-none font-bold tracking-[-0.03em]",
                  animated && "pi-live-island-shimmer-text",
                )}
              >
                Pi
              </span>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span
                className={cn(
                  "truncate text-[14px] leading-tight font-semibold",
                  animated && "pi-live-island-shimmer-text",
                )}
              >
                {headlineText}
              </span>
            </div>
            {modelLine ? (
              <p className="mt-0.5 mb-0 truncate font-mono text-[11px] leading-snug opacity-65">{modelLine}</p>
            ) : !hasTasks ? (
              <p className="mt-0.5 mb-0 truncate text-[12px] leading-snug opacity-70">{snap.detail}</p>
            ) : null}
          </div>
          {animated ? (
            <span className="pi-live-island-chip inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums">
              <span className="pi-live-island-dot size-1.5 rounded-full" data-phase={snap.phase} />
              {timerText}
            </span>
          ) : (
            <span
              className="pi-live-island-chip inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold"
              data-phase={snap.phase}
            >
              <PhaseBadgeIcon phase={snap.phase} />
              {chipText}
            </span>
          )}
        </div>
        {hasTasks ? (
          <TaskRows lines={snap.taskLines!} />
        ) : (
          <p className="mt-2 mb-0 truncate text-[12px] leading-snug opacity-80">{snap.liveActivityText || snap.detail}</p>
        )}
        {hasTasks && snap.liveActivityText ? (
          <p className="mt-1.5 mb-0 truncate text-[11px] leading-snug opacity-55">{snap.liveActivityText}</p>
        ) : null}
        <MilestoneProgressBar snap={snap} />
      </div>
    </div>
  )
}
