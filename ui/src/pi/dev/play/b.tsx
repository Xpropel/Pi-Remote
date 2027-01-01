/*
 * Track b interactive widgets (#/play, R2/p4-lanes.md §4): transcript, right pane, section B sheets and full-screen overlays (lightbox). Owned by track b.
 * PlayApp.tsx only imports the four slots PlayTranscript / PlayPane / PlayBSheets / PlayBOverlays; two more helpers are exported for track c's PlayDock (R2/lane-requests/p4-b.md):
 *   - PlayStickTray: scrollDown / newCount / onScrollDown for the "scroll to bottom" button at the right end of tray (stick state reported by transcript);
 *   - PlayApproval: approval card for the approval-waiting preset (live ticking clock for testing screen-reader announcements).
 * Because transcript, dock, and lightbox live in separate slots, stick state and the active lightbox image live in tiny module-level stores here (one PlayApp per page).
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react"
import { PiApprovalCard } from "@/components/pi/conversation/PiApprovalCard"
import { PiChangesPane } from "@/components/pi/conversation/PiChangesPane"
import { PiFilePane } from "@/components/pi/conversation/PiFilePane"
import { PiLightbox, type PiLightboxImage } from "@/components/pi/conversation/PiLightbox"
import { PiPaneTabs, type PiPaneKind } from "@/components/pi/conversation/PiPaneTabs"
import { PiTaskRows } from "@/components/pi/conversation/PiTaskPanel"
import { taskProgress } from "@/pi/model/tray"
import { PiTerminalPane } from "@/components/pi/conversation/PiTerminalPane"
import { PiTranscript, type PiOpenImage, type PiStickChange, type PiTranscriptHandle } from "@/components/pi/conversation/PiTranscript"
import { PiSheet } from "@/components/pi/shared"
import { piBaseName } from "@/components/pi/shared/format"
import type { PiItem } from "@/components/pi/shared/types"
import {
  APPROVAL_DIALOG,
  CHANGED_FILES,
  CHANGES_TOTAL,
  CONVO_APPROVAL,
  CONVO_DONE,
  CONVO_STREAMING,
  FILE_RESULT,
  LIVE_EXPANDED,
  LIVE_RUNNING,
  LIVE_SUBAGENTS,
  NOW,
  TASKS,
  TERMINALS,
} from "@/pi/dev/fixtures/gallery/b"
import { stressItems } from "../screens/_stress/stressData"
import { B_LIGHTBOX, B_SHEET_TASKS } from "./presets-b"
import type { PlaySlotProps } from "./state"

/* ======================= Module-level stores (shared across slots) ======================= */

function createStore<T>(initial: T) {
  let value = initial
  const subs = new Set<() => void>()
  return {
    get: () => value,
    set: (next: T) => {
      if (Object.is(next, value)) return
      value = next
      for (const f of subs) f()
    },
    subscribe: (f: () => void) => {
      subs.add(f)
      return () => {
        subs.delete(f)
      }
    },
  }
}

const STICK_AT_BOTTOM: PiStickChange = { atBottom: true, newCount: 0 }
const stickStore = createStore<PiStickChange>(STICK_AT_BOTTOM)
const setStick = (s: PiStickChange) => {
  const cur = stickStore.get()
  if (cur.atBottom !== s.atBottom || cur.newCount !== s.newCount) stickStore.set(s)
}
/** Transcript ref (scrollToBottom) */
const transcriptRef: { current: PiTranscriptHandle | null } = { current: null }

type LightboxState = { images: readonly PiLightboxImage[]; index: number; opener: HTMLElement | null } | null
const lightboxStore = createStore<LightboxState>(null)

/* ======================= Transcript ======================= */

/** lightbox preset: three images on the user card (portrait / landscape / portrait, same set as dev screen b/_lightbox) */
const LIGHTBOX_IMAGES: PiLightboxImage[] = [
  { data: "", mimeType: "image/png", bytes: 182_400, aspect: 390 / 844, width: 1170, height: 2532 },
  { data: "", mimeType: "image/png", bytes: 412_800, aspect: 16 / 10, width: 2880, height: 1800 },
  { data: "", mimeType: "image/png", bytes: 176_100, aspect: 390 / 844, width: 1170, height: 2532 },
]
const CONVO_LIGHTBOX: PiItem[] = CONVO_DONE.map((it, i) => (i === 0 && it.kind === "user" ? { ...it, images: LIGHTBOX_IMAGES } : it))

/** stream-grow: appends one item every 0.6s, up to 40 items */
const GROW_EVERY_MS = 600
const GROW_MAX = 40
function grownItem(n: number): PiItem {
  return {
    kind: "assistant",
    key: `grow-${n}`,
    startedAt: NOW + n * 600,
    timestamp: NOW + n * 600,
    blocks: [{ kind: "text", text: `Chunk ${n}`, prose: [{ p: [`(Simulated streaming output) Chunk ${n}: after the landscape keyboard opens, the composer stays anchored above the keyboard; both `, { code: "vv.height" }, " and offsetTop use the latest values."] }] }],
  }
}

let stressCache: PiItem[] | null = null
const stress = () => (stressCache ??= stressItems())

function usePlayItems(ui: PlaySlotProps["ui"]): PiItem[] {
  const [grown, setGrown] = useState(0)
  const growing = ui.screen === "stream-grow" && ui.running
  useEffect(() => {
    if (!growing) return
    const t = window.setInterval(() => setGrown((n) => Math.min(n + 1, GROW_MAX)), GROW_EVERY_MS)
    return () => window.clearInterval(t)
  }, [growing])
  return useMemo(() => {
    switch (ui.screen) {
      case "long-transcript":
        return stress()
      case "lightbox":
        return CONVO_LIGHTBOX
      case "approval-waiting":
        return CONVO_APPROVAL
      case "stream-grow":
        return [...CONVO_STREAMING, ...Array.from({ length: grown }, (_, i) => grownItem(i + 1))]
      default:
        // Starter behavior: running = conversation-streaming transcript; stopped switches to the completed version (does not simulate mid-stream abort)
        return ui.running ? CONVO_STREAMING : CONVO_DONE
    }
  }, [ui.screen, ui.running, grown])
}

/**
 * Main conversation stream (interactive mode): auto-stick to bottom, detach on scroll up (reported to stickStore so track c's tray shows "Scroll to bottom"),
 * 300-item render window, fade-in on session switch (ui.roomId), click image to open lightbox (desktop = dialog slot b:lightbox, phone = sheet slot b:lightbox).
 */
export function PlayTranscript({ ui, act, variant }: PlaySlotProps) {
  const items = usePlayItems(ui)
  const approval = ui.screen === "approval-waiting"
  const running = ui.running ? (approval ? { since: CONVO_APPROVAL[0].timestamp ?? NOW, line: false } : LIVE_RUNNING) : null
  const openImage = useCallback<PiOpenImage>(
    (images, index, el) => {
      lightboxStore.set({ images, index, opener: el })
      if (variant === "phone") act.openSheet(B_LIGHTBOX)
      else act.openDialog(B_LIGHTBOX)
    },
    [act, variant],
  )
  // Reset on unmount (route change / session close) so the tray doesn't keep the previous page's "Scroll to bottom" state
  useEffect(() => () => setStick(STICK_AT_BOTTOM), [])
  return (
    <PiTranscript
      ref={transcriptRef}
      items={items}
      variant={variant}
      now={NOW}
      sessionKey={ui.roomId}
      running={running}
      subagents={ui.running && !approval ? LIVE_SUBAGENTS : undefined}
      expanded={ui.running && !approval ? LIVE_EXPANDED : undefined}
      onStickChange={setStick}
      onOpenImage={openImage}
    />
  )
}

/** For track c PlayDock's tray: `<PiComposerDock {...usePlayStickTray()} …>` (scrollDown / newCount / onScrollDown) */
export function PlayStickTray({ children }: { children: (tray: { scrollDown: boolean; newCount: number; onScrollDown: () => void }) => ReactNode }) {
  const s = useSyncExternalStore(stickStore.subscribe, stickStore.get, stickStore.get)
  return <>{children({ scrollDown: !s.atBottom, newCount: s.newCount, onScrollDown: () => transcriptRef.current?.scrollToBottom() })}</>
}

/* ======================= Right pane ======================= */

/**
 * Desktop right pane (⌘. toggle): switches between Changes / Terminal / File tabs, × closes (§1.8: one view open at a time).
 * File tab: reads "File" before any file is opened (matching gallery changes-pane / terminal-pane), then shows the filename (matching file-pane).
 */
export function PlayPane({ ui, act }: PlaySlotProps) {
  const [fileOpened, setFileOpened] = useState(false)
  if (ui.pane === "file" && !fileOpened) setFileOpened(true)
  if (ui.pane == null) return null
  const view: PiPaneKind = ui.pane
  return (
    <>
      <PiPaneTabs
        active={view}
        changes={CHANGES_TOTAL}
        terminalRunning={ui.running}
        file={fileOpened || view === "file" ? { name: piBaseName(FILE_RESULT.path), kind: "ts" } : undefined}
        onSelect={(kind) => act.setPane(kind)}
        onClose={() => act.setPane(null)}
      />
      {view === "changes" ? (
        <PiChangesPane files={CHANGED_FILES} total={CHANGES_TOTAL} variant="desktop" />
      ) : view === "terminal" || view === "shell" ? (
        <PiTerminalPane items={TERMINALS} now={NOW} variant="desktop" />
      ) : (
        <PiFilePane file={FILE_RESULT} variant="desktop" />
      )}
    </>
  )
}

/* ======================= Lightbox, sheet, approval card ======================= */

function PlayLightbox({ variant, close }: { variant: "desktop" | "phone"; close: () => void }) {
  const lb = useSyncExternalStore(lightboxStore.subscribe, lightboxStore.get, lightboxStore.get)
  if (!lb) return null
  return (
    <PiLightbox
      images={lb.images}
      index={lb.index}
      variant={variant}
      onIndexChange={(index) => lightboxStore.set({ ...lb, index })}
      // Return focus to the clicked image on close (design §4.7 focus table)
      returnFocus={lb.opener}
      onOpenChange={(open) => {
        if (!open) {
          lightboxStore.set(null)
          close()
        }
      }}
    />
  )
}

/** Section B phone sheets: task panel (half-height, design F02 / task-panel), lightbox (full page) */
export function PlayBSheets({ ui, act }: PlaySlotProps) {
  if (ui.sheet === B_LIGHTBOX) return <PlayLightbox variant="phone" close={act.closeSheet} />
  if (ui.sheet !== B_SHEET_TASKS) return null
  const { done, total } = taskProgress(TASKS)
  return (
    <PiSheet
      title="Tasks"
      subtitle={`${done}/${total} done`}
      size="half"
      onOpenChange={(open) => {
        if (!open) act.closeSheet()
      }}
    >
      <PiTaskRows tasks={TASKS} variant="phone" />
    </PiSheet>
  )
}

/** Section B desktop full-screen overlay: lightbox (PiDesktopShell overlay slot) */
export function PlayBOverlays({ ui, act }: PlaySlotProps) {
  if (ui.dialog !== B_LIGHTBOX) return null
  return <PlayLightbox variant="desktop" close={act.closeDialog} />
}

/** Approval card for approval-waiting: remaining time ticks on real clock (starts at 1:22 remaining, matching gallery). Passed to dock's approval slot by track c PlayDock */
export function PlayApproval({ ui, variant }: PlaySlotProps) {
  const [start] = useState(() => Date.now())
  const [tick, setTick] = useState(start)
  useEffect(() => {
    const t = window.setInterval(() => setTick(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [])
  if (ui.screen !== "approval-waiting") return null
  const dialog = { ...APPROVAL_DIALOG, startedAt: APPROVAL_DIALOG.startedAt + (start - NOW) }
  return <PiApprovalCard dialog={dialog} now={tick} variant={variant} maxHeight={variant === "phone" ? 264 : undefined} />
}
