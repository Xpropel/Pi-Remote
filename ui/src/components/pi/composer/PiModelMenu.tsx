import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import {
  MENU_ROW_HL_HOVER,
  MenuItem,
  MenuItemContent,
  menuItemClass,
  MenuLabel,
  MenuSearch,
  MenuSeparator,
  MenuSurface,
  menuShadowClass,
  menuSurfaceClass,
} from "@/components/kit"
import { ModelExplainerCard } from "@/components/kit/menu/ModelExplainerCard"
import { Check, ChevronLeft } from "@/components/kit/icons"
import { usePiMenuSurface, usePiStatic } from "@/components/pi/shared/layers"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { hapticSelection } from "@/platform/haptics"
import { cn } from "@/lib/utils"
import { paletteMatches } from "@/pi/model/composerInput"
import { explainerSideOf, type ExplainerSide } from "./explainerPlacement"
import { contextWindowBadge, modelExplainerOf, modelFactsLineOf, modelMenuEntriesOf, modelThinkingOptionsOf, thinkingLevelZh, type PiModelMenuEntry, type PiModelRow } from "@/pi/model/models"
import { usePiMenuClose } from "./menuClose"
import { PiSheetSearch } from "./PiSheetSearch"
import { ProviderIcon } from "./ProviderIcon"
import type { CModel } from "./types"
import {
  C_ERROR,
  C_EXPLAINER_ORANGE,
  C_SECONDARY,
  C_WARNING,
  rowText,
  SEGMENT_ITEM,
  SEGMENT_ITEM_PHONE,
  SEGMENT_TRACK,
  segmentTrackH,
  TOUCH_44,
  TOUCH_44_BOX,
  type CVariant,
} from "./styles"
import { useListNav } from "./useListNav"
import { translate as __piT, tpl } from "../../../i18n/index.ts"

/**
 * A menu row as the menu sees it: CModel plus the per-model fields the bridge
 * may carry (models.ts). The bridge work that attaches thinkingLevels and the
 * default model is parallel to this change; every read below tolerates their
 * absence (redesign section 2.3 fallback).
 */
export type PiModelMenuRow = CModel & {
  provider: string
  name: string
  contextWindow?: number
  thinkingLevels?: string[]
  reasoning?: boolean
  supportsImage?: boolean
  defaultThinkingLevel?: string
  fast?: boolean
}

export interface PiThinkingSegmentsProps extends ComponentProps<"div"> {
  variant: CVariant
  /** Levels (get_available_thinking_levels) */
  levels: { value: string; label: string }[]
  value: string
  /** P4: pick one level */
  onValueChange?: (value: string) => void
}

/** Thinking level segment row (E11, G02): shared-element sliding thumb + concentric 12px/9px radii + haptic tick */
export function PiThinkingSegments({ variant, levels, value, onValueChange, className, ...rest }: PiThinkingSegmentsProps) {
  const phone = variant === "phone"
  const activeIdx = levels.findIndex((l) => l.value === value)
  const count = Math.max(1, levels.length)
  return (
    <div
      role="radiogroup"
      aria-label={__piT("Reasoning level")}
      data-pi-thinking-segments=""
      className={cn(
        SEGMENT_TRACK,
        "relative grid rounded-[12px] p-[3px]",
        segmentTrackH(variant),
        className,
      )}
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
      {...rest}
    >
      {activeIdx >= 0 && (
        <span
          aria-hidden
          data-pi-thinking-thumb=""
          className="pointer-events-none absolute top-[3px] bottom-[3px] left-[3px] rounded-[9px] bg-(--cw-surface) shadow-(--cw-shadow-float) transition-transform duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
          style={{
            width: `calc((100% - 6px) / ${count})`,
            transform: `translateX(${activeIdx * 100}%)`,
          }}
        />
      )}
      {levels.map((l) => {
        const on = l.value === value
        return (
          <button
            key={l.value}
            type="button"
            role="radio"
            aria-checked={on}
            className={cn(
              SEGMENT_ITEM,
              "relative rounded-[9px] transition-colors",
              phone ? SEGMENT_ITEM_PHONE : "text-(length:--cw-text-sm)",
              on && "font-(--cw-weight-medium) text-(--cw-text)",
            )}
            onClick={
              onValueChange
                ? () => {
                    if (l.value !== value) hapticSelection()
                    onValueChange(l.value)
                  }
                : undefined
            }
          >
            {l.label}
          </button>
        )
      })}
    </div>
  )
}

export interface PiModelMenuProps extends Omit<ComponentProps<"div">, "children"> {
  variant: CVariant
  models: CModel[]
  /** Thinking levels and current value (segment row) */
  thinkingLevels: { value: string; label: string }[]
  thinking: string
  /** Hovered row (desktop: shows the explainer card; static states use it) */
  hoverKey?: string
  /** Explainer card of the hovered row (ch4/ModelExplainerCard): floats to the right of the menu, vertically centered on the hovered row (static states use it) */
  explainer?: ReactNode
  /** As sheet content (phone): no card, two-line rows */
  bare?: boolean
  /* ---------- P4 interactive (static states do not read these) ---------- */
  /** true = static state; when omitted, read PiStaticContext */
  static?: boolean
  /** Pick a model (an unconfigured provider is not selectable); the host closes the menu / sheet after picking (PiMenuCloseContext) */
  onSelectModel?: (key: string) => void | Promise<boolean>
  /** Pick one thinking level */
  onThinkingChange?: (value: string, opts?: { force?: boolean }) => void
  /** Desktop: explainer card of the picked row, floating to the right of the menu, linked to the option with aria-describedby; null means no card from the host (the menu falls back to its own facts card) */
  explainerFor?: (key: string) => ReactNode
  /** Empty-state action: jump to the settings page model section (redesign section 7) */
  onConfigureModels?: () => void
  /**
   * Model list still loading / failed (menu re-queries device on every open): show a loading row when empty instead of pretending "no models configured".
   * Omitted = ready
   */
  listPhase?: "loading" | "error"
  /** Reason when listPhase = error */
  listError?: string
  /** "Retry" handler when listPhase = error */
  onRetry?: () => void
}

/** Model row id (aria-activedescendant points at it) */
function modelRowId(base: string, key: string): string {
  return `${base}-model-${key.replace(/[^\w-]/g, "_")}`
}

/**
 * Explainer anchor: outside the option (the option's accessible name does not carry the card's text, P3 handover), positioned as before = row right edge + menu padding 4 + gap 8.
 * Side classes: the float opens on the right by default and flips to the left when the viewport
 * leaves no room on the right (useExplainerSide / explainerPlacement.ts).
 */
const EXPLAINER_ANCHOR = "absolute top-1/2 z-(--cw-pi-z-raised) -translate-y-1/2"
const EXPLAINER_ANCHOR_RIGHT = "left-[calc(100%+12px)]"
const EXPLAINER_ANCHOR_LEFT = "right-[calc(100%+12px)]"
/**
 * Interactive menu explainer (F-R4): the model list scrolls inside, so the card sits outside the scroll
 * area, anchored on the menu card (menu right edge + 8 = row right edge + menu padding 4 + gap 8, same as
 * EXPLAINER_ANCHOR); vertically, useExplainerTop aligns it with the anchored row's center line.
 * The parameter panel uses the same slot and anchor. The side (right / flipped left) comes from
 * useExplainerSide, so the card and the panel always share one placement computation.
 */
const EXPLAINER_FLOAT = "absolute z-(--cw-pi-z-raised) -translate-y-1/2"
const EXPLAINER_FLOAT_RIGHT = "left-[calc(100%+8px)]"
const EXPLAINER_FLOAT_LEFT = "right-[calc(100%+8px)]"
/** Gap between the menu card's edge and the side float (both menu states) */
const EXPLAINER_GAP = 8
/**
 * Interactive menu height (F-R4): the menu card stays within the height Radix allows
 * (from the model picker up to the viewport top, minus collision padding); the model
 * list scrolls at most 360 (same as the slash menu); the search box stays pinned above it.
 */
const MENU_MAX_H = "max-h-(--radix-dropdown-menu-content-available-height)"
const LIST_SCROLL = "relative min-h-0 max-h-[360px] overflow-y-auto overscroll-contain [scrollbar-width:thin]"
/** Fixed tail column of a model row (redesign section 3): holds either the current-row check or the Edit affordance */
const TAIL = "flex w-9 shrink-0 items-center justify-end"
/** Radio row in parameter panel: same height, radius, and hover background as menu rows */
const PARAM_ROW = cn(
  "flex min-h-7 w-full items-center rounded-[var(--cw-menu-item-radius,6px)] px-2 text-left text-(length:--cw-text-md) text-(--cw-text)",
  MENU_ROW_HL_HOVER,
)
/** Radio row in phone parameter page (44px tall inside a grouped rounded card) */
const SHEET_OPTION_ROW = "flex min-h-[48px] w-full items-center gap-3 border-b border-solid border-(--cw-divider-soft) px-3.5 py-2.5 text-left transition-colors last:border-b-0 active:bg-(--cw-row-selected)"
const SHEET_OPTION_GROUP = "overflow-hidden rounded-[16px] bg-(--cw-chip-bg)"

/**
 * The card's top (relative to the menu card's padding box): the anchored row's center line,
 * clamped to the visible range of the list scroll area (when the row scrolls out, the card stops
 * at the scroll area's top / bottom edge). Measured with getBoundingClientRect (the open/close
 * animation scale is divided back out via offsetHeight); recomputed on scroll and on anchored-row
 * changes. Null when there is no card.
 */
function useExplainerTop(surfaceRef: { current: HTMLElement | null }, scrollRef: { current: HTMLElement | null }, rowId: string | null) {
  const [top, setTop] = useState<number | null>(null)
  const place = useCallback(() => {
    const surface = surfaceRef.current
    const scroller = scrollRef.current
    const row = rowId ? document.getElementById(rowId)?.parentElement : null
    if (!surface || !scroller || !row) {
      setTop(null)
      return
    }
    const s = surface.getBoundingClientRect()
    const scale = surface.offsetHeight > 0 ? s.height / surface.offsetHeight : 1
    const y = (rect: DOMRect, at: number) => (rect.top + rect.height * at - s.top) / scale - surface.clientTop
    const r = row.getBoundingClientRect()
    const box = scroller.getBoundingClientRect()
    setTop(Math.min(Math.max(y(r, 0.5), y(box, 0)), y(box, 1)))
  }, [surfaceRef, scrollRef, rowId])
  // Re-measure after the anchored row or list layout changes. place() uses
  // getBoundingClientRect which returns the CSS-transformed rect; during the
  // Radix dropdown's entry animation the scale changes each frame, causing
  // the explainer card to jump. We defer to the next animation frame so the
  // measurement runs after the CSS transition settles to its final value on
  // the first commit, and only re-runs when the callback identity changes
  // (i.e. when rowId changes) or via the onScroll handler.
  useLayoutEffect(() => {
    const id = requestAnimationFrame(() => place())
    return () => cancelAnimationFrame(id)
  }, [place])
  return { top, place }
}

/**
 * Which side of the menu card the side float (explainer card / parameter panel) opens on:
 * the right while the viewport leaves room for the 248-wide float past the menu's right
 * edge, the left otherwise (the shared formula lives in explainerPlacement.ts). Measured
 * from the menu card's rect after every commit, like useExplainerTop; an unchanged side
 * does not re-render.
 */
function useExplainerSide(surfaceRef: { current: HTMLElement | null }, gap: number): ExplainerSide {
  const [side, setSide] = useState<ExplainerSide>("right")
  useLayoutEffect(() => {
    const id = requestAnimationFrame(() => {
      const surface = surfaceRef.current
      if (!surface) return
      const next = explainerSideOf(surface.getBoundingClientRect().right, window.innerWidth, gap)
      setSide((prev) => (prev === next ? prev : next))
    })
    return () => cancelAnimationFrame(id)
  }, [surfaceRef, gap])
  return side
}

/** Whether an entry is the session's current model (any of its variants is current) */
function entryCurrent(entry: PiModelMenuEntry<PiModelMenuRow>): boolean {
  return entry.representative.current === true || entry.variants.some((row) => row.current === true)
}

/** Whether an entry can show Edit (redesign section 2.3): context info/variants, fast option, or a model that can think */
function entryEditable(entry: PiModelMenuEntry<PiModelMenuRow>, currentSegments: { value: string; label: string }[]): boolean {
  if (entry.hasContextVariants || entry.hasFastOption) return true
  const row = entry.representative
  if (typeof row.contextWindow === "number" && row.contextWindow > 0) return true
  if (row.reasoning === false) return false
  if ((row.thinkingLevels?.length ?? 0) > 0) return true
  return entryCurrent(entry) && currentSegments.length > 0
}

/** Active or saved thinking level for one model entry */
function effectiveThinkingOf(entry: PiModelMenuEntry<PiModelMenuRow>, currentThinking: string): string {
  const row = entry.representative
  if (row.reasoning === false) return ""
  if (entryCurrent(entry) && currentThinking) return currentThinking
  return row.defaultThinkingLevel ?? ""
}

/** Inline metadata badge rendered to the left of Edit / Check: e.g. "1M Max", "128K High", "1M Max Fast" */
function modelMetaBadgeOf(entry: PiModelMenuEntry<PiModelMenuRow>, currentThinking: string): string {
  const row = entry.representative
  const parts: string[] = []
  if (typeof row.contextWindow === "number" && row.contextWindow > 0) {
    parts.push(contextWindowBadge(row.contextWindow))
  }
  const level = effectiveThinkingOf(entry, currentThinking)
  if (level) {
    parts.push(thinkingLevelZh(level))
  }
  if (entry.isFast) {
    parts.push("Fast")
  }
  return parts.join(" ")
}

type ThinkingSection = { kind: "options"; options: { value: string; label: string }[] } | { kind: "unknown" } | { kind: "none" }

/** Thinking section of one entry's parameter panel: per-model levels when carried, else the current model's live levels, else the fallback note */
function thinkingSectionOf(entry: PiModelMenuEntry<PiModelMenuRow>, currentSegments: { value: string; label: string }[]): ThinkingSection {
  const row = entry.representative
  if (row.reasoning === false) return { kind: "none" }
  const own = modelThinkingOptionsOf(row.thinkingLevels)
  if (own.length) return { kind: "options", options: own }
  if (entryCurrent(entry) && currentSegments.length) return { kind: "options", options: currentSegments }
  return { kind: "unknown" }
}

/** Available-only entries for the menu, filtered by the search query (redesign sections 2.1, 3) */
function entriesOf(models: readonly PiModelMenuRow[], query: string): PiModelMenuEntry<PiModelMenuRow>[] {
  const available = models.filter((model) => !model.unconfigured)
  const matched = query.trim() ? available.filter((model) => paletteMatches(query, model.name, model.modelId, model.provider)) : available
  return modelMenuEntriesOf(matched)
}

/** The row's tail: Edit when the row is the active / editing one, else the current-row check, else empty */
function ModelTail({ current, showEdit, onEdit, interactive }: { current?: boolean; showEdit: boolean; onEdit?: () => void; interactive: boolean }) {
  return (
    <span className={TAIL} data-slot="pi-model-tail">
      {showEdit ? (
        interactive ? (
          <button
            type="button"
            data-slot="pi-model-edit"
            aria-label={__piT("Edit model parameters")}
            className="rounded px-1 py-0.5 text-(length:--cw-text-sm) text-(--cw-text-2) hover:text-(--cw-text)"
            onMouseDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            onClick={(event) => {
              event.stopPropagation()
              onEdit?.()
            }}
          >{__piT("Edit")}</button>
        ) : (
          <span className="px-1 py-0.5 text-(length:--cw-text-sm) text-(--cw-text-2)">{__piT("Edit")}</span>
        )
      ) : current ? (
        <Check aria-hidden strokeWidth={1.5} className="size-(--cw-icon-size-sm) text-(--cw-icon-fg)" />
      ) : null}
    </span>
  )
}

/** List not arrived yet (spinner + gray text) / load failed (red text + Retry): takes the empty-state slot */
function ModelListStatus({ phase, error, onRetry, phone }: { phase: "loading" | "error"; error?: string; onRetry?: () => void; phone: boolean }) {
  const box = cn("flex items-center", phone ? "min-h-[52px] px-1 text-[13px] leading-[18px]" : "min-h-7 px-2 text-(length:--cw-text-sm)")
  if (phase === "loading") {
    return (
      <div data-slot="pi-model-status" data-phase="loading" className={cn(box, "gap-2", C_SECONDARY)}>
        <PiSpinner className="size-3.5" label={__piT("Loading models")} />{__piT("Loading models…")}</div>
    )
  }
  return (
    <div data-slot="pi-model-status" data-phase="error" role="alert" className={cn(box, "flex-wrap gap-x-2", C_ERROR)}>
      <span className="min-w-0">{__piT("Failed to load models")}{error ? ` · ${error}` : ""}</span>
      {onRetry && (
        <button type="button" onClick={onRetry} className={cn("shrink-0 font-(--cw-weight-medium) underline", phone && TOUCH_44)}>{__piT("Retry")}</button>
      )}
    </div>
  )
}

/** Empty states (redesign section 7): zero configured models, or no search match */
function ModelEmptyState({ query, onConfigureModels }: { query?: string; onConfigureModels?: () => void }) {
  if (query?.trim()) {
    return (
      <div className="flex flex-col items-start gap-1.5 px-2 py-2">
        <div className={cn("text-(length:--cw-text-sm)", C_SECONDARY)}>{__piT("No matching models")}</div>
        {onConfigureModels && (
          <button type="button" className={cn("text-(length:--cw-text-sm) underline underline-offset-2", C_SECONDARY, "hover:text-(--cw-text)")} onClick={onConfigureModels}>{__piT("Manage providers and models…")}</button>
        )}
      </div>
    )
  }
  return (
    <div className="flex flex-col items-start gap-2 px-2 py-4">
      <span className={cn("text-(length:--cw-text-sm)", C_SECONDARY)}>{__piT("No models configured on this device yet")}</span>
      {onConfigureModels && (
        <button type="button" className="rounded-full bg-(--cw-text) px-3 py-1 text-(length:--cw-text-sm) text-(--cw-surface)" onClick={onConfigureModels}>{__piT("Configure models")}</button>
      )}
    </div>
  )
}

/** The parameter panel that replaces the explainer card once Edit is clicked (Context / Thinking effort / Options) */
function ModelParamsPanel({
  entry,
  thinking,
  section,
  onContext,
  onThinking,
  onToggleFast,
  onBack,
}: {
  entry: PiModelMenuEntry<PiModelMenuRow>
  thinking: string
  section: ThinkingSection
  onContext: (row: PiModelMenuRow) => void
  onThinking: (value: string) => void
  onToggleFast?: () => void
  onBack?: () => void
}) {
  const row = entry.representative
  const hasSingleContext = !entry.hasContextVariants && typeof row.contextWindow === "number" && row.contextWindow > 0
  const showContext = entry.hasContextVariants || hasSingleContext
  const activeThinking = effectiveThinkingOf(entry, thinking)
  const showThinking = section.kind === "options" || section.kind === "unknown"
  const showFast = Boolean(entry.hasFastOption && entry.fastToggleKey)
  return (
    <div
      data-slot="pi-model-params"
      role="group"
      aria-label={tpl`Parameters for ${entry.displayName ?? row.name}`}
      onKeyDown={(event) => {
        if (event.key === "Escape" || event.key === "ArrowLeft") {
          event.preventDefault()
          event.stopPropagation()
          onBack?.()
        }
      }}
      className={cn(menuSurfaceClass, menuShadowClass("popover"), "w-[224px] text-left")}
    >
      {showContext && (
        <>
          <MenuLabel className={C_SECONDARY}>{__piT("Context")}</MenuLabel>
          {entry.hasContextVariants ? (
            entry.variants.map((variant) => {
              const checked = variant.current || variant.key === row.key
              return (
                <button
                  key={variant.key}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  className={cn(PARAM_ROW, "justify-between")}
                  onClick={() => {
                    hapticSelection()
                    onContext(variant)
                  }}
                >
                  <span className="pi-tabular">{contextWindowBadge(variant.contextWindow ?? 0)}</span>
                  <span className={cn(TAIL, "pl-2")}>
                    {checked ? <Check aria-hidden strokeWidth={1.5} className="size-(--cw-icon-size-sm) text-(--cw-icon-fg)" /> : null}
                  </span>
                </button>
              )
            })
          ) : (
            <div
              role="menuitemradio"
              aria-checked="true"
              data-slot="pi-model-context-single"
              className={cn(
                "flex min-h-7 w-full items-center justify-between rounded-[var(--cw-menu-item-radius,6px)] px-2 text-left text-(length:--cw-text-md) text-(--cw-text)",
              )}
            >
              <span className="pi-tabular">{contextWindowBadge(row.contextWindow ?? 0)}</span>
              <span className={cn(TAIL, "pl-2")}>
                <Check aria-hidden strokeWidth={1.5} className="size-(--cw-icon-size-sm) text-(--cw-icon-fg)" />
              </span>
            </div>
          )}
          {(showThinking || showFast) && <MenuSeparator />}
        </>
      )}
      {section.kind === "options" && (
        <>
          <MenuLabel className={C_SECONDARY}>{__piT("Thinking effort")}</MenuLabel>
          {section.options.map((option) => {
            const checked = option.value === activeThinking
            return (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                className={cn(PARAM_ROW, "justify-between")}
                onClick={() => {
                  hapticSelection()
                  onThinking(option.value)
                }}
              >
                <span>{option.label}</span>
                <span className={cn(TAIL, "pl-2")}>
                  {checked ? <Check aria-hidden strokeWidth={1.5} className="size-(--cw-icon-size-sm) text-(--cw-icon-fg)" /> : null}
                </span>
              </button>
            )
          })}
        </>
      )}
      {section.kind === "unknown" && (
        <>
          <MenuLabel className={C_SECONDARY}>{__piT("Thinking effort")}</MenuLabel>
          <div className={cn("px-2 py-1 text-(length:--cw-text-sm)", C_SECONDARY)}>{__piT("Adjustable after switching to this model")}</div>
        </>
      )}
      {showFast && (
        <>
          {(showContext || showThinking) && <MenuSeparator />}
          <MenuLabel className={C_SECONDARY}>{__piT("Option")}</MenuLabel>
          <button
            type="button"
            role="switch"
            aria-checked={!!entry.isFast}
            data-slot="pi-model-fast-toggle"
            className={cn(PARAM_ROW, "justify-between")}
            onClick={() => {
              hapticSelection()
              onToggleFast?.()
            }}
          >
            <span>Fast</span>
            <span
              aria-hidden
              className={cn(
                "relative inline-flex h-[18px] w-[30px] shrink-0 items-center rounded-full p-[2px] transition-colors",
                entry.isFast ? "bg-(--cw-primary)" : "bg-(--cw-border-strong)",
              )}
            >
              <span
                className={cn(
                  "size-[14px] rounded-full bg-(--cw-surface) shadow-(--cw-shadow-card) transition-transform",
                  entry.isFast ? "translate-x-[12px]" : "translate-x-0",
                )}
              />
            </span>
          </button>
        </>
      )}
      {section.kind === "none" && !showContext && !showFast && <div className={cn("px-2 py-1 text-(length:--cw-text-sm)", C_SECONDARY)}>{__piT("This model has no configurable parameters")}</div>}
    </div>
  )
}

/**
 * Model menu (redesign 2026-11-09, Cursor-style): search -> available models only
 * (name + fixed tail column; no context-size column, no unconfigured rows). Desktop hovers show
 * Edit in the tail column plus a facts explainer card; Edit opens the parameter panel.
 * Phone renders as a PiSheet with two levels (redesign section 6). Static states keep the old
 * frame (gallery screens) with the new list.
 * compose from kit: MenuSurface, MenuSearch, MenuLabel, MenuItem, MenuSeparator; the intro card
 * reuses ch4/ModelExplainerCard. Accessibility (section 4.7): the model list is a listbox, the
 * active row is marked with aria-activedescendant (aria-selected), the current model with
 * aria-checked; the card sits outside the option and is linked with aria-describedby.
 * P4 interactive: desktop focus goes into the search box (combobox), Up/Down move the active
 * row, Enter picks it, Right opens the panel, Left closes it, Esc closes panel first, then menu;
 * the phone sheet focuses the model list itself (data-pi-autofocus), Up/Down / Enter work the same.
 */
export function PiModelMenu({
  variant,
  models,
  thinkingLevels,
  thinking,
  hoverKey,
  explainer,
  bare,
  static: staticProp,
  onSelectModel,
  onThinkingChange,
  explainerFor,
  onConfigureModels,
  listPhase,
  listError,
  onRetry,
  className,
  ...rest
}: PiModelMenuProps) {
  const isStatic = usePiStatic(staticProp)
  const rows = models as PiModelMenuRow[]
  const common = { variant, models: rows, thinkingLevels, thinking, onConfigureModels, listPhase, listError, onRetry, className, div: rest }
  if (variant === "phone" || bare) {
    return <ModelSheetList {...common} interactive={!isStatic} onSelectModel={onSelectModel} onThinkingChange={onThinkingChange} />
  }
  if (isStatic) return <ModelMenuStatic {...common} hoverKey={hoverKey} explainer={explainer} />
  return <ModelMenuInteractive {...common} onSelectModel={onSelectModel} onThinkingChange={onThinkingChange} explainerFor={explainerFor} />
}

interface ModelMenuPartProps {
  variant: CVariant
  models: PiModelMenuRow[]
  thinkingLevels: { value: string; label: string }[]
  thinking: string
  onConfigureModels?: () => void
  listPhase?: PiModelMenuProps["listPhase"]
  listError?: string
  onRetry?: () => void
  className?: string
  /** Extra div attributes passed by the caller */
  div: Omit<ComponentProps<"div">, "children">
}

function ModelMenuStatic({
  models,
  thinkingLevels,
  onConfigureModels,
  hoverKey,
  explainer,
  className,
  div,
}: ModelMenuPartProps & Pick<PiModelMenuProps, "hoverKey" | "explainer">) {
  // The active row is marked with aria-activedescendant: the hovered / Up-Down row (falling back to the current model)
  const base = useId()
  const rowId = (key: string) => modelRowId(base, key)
  const entries = entriesOf(models, "")
  const activeEntry = hoverKey ? entries.find((entry) => entry.key === hoverKey || entry.variants.some((row) => row.key === hoverKey)) : undefined
  const activeKey = activeEntry?.key ?? entries.find((entry) => entryCurrent(entry))?.key
  const explainerId = `${base}-explainer`
  const surfaceRef = useRef<HTMLDivElement>(null)
  const side = useExplainerSide(surfaceRef, EXPLAINER_GAP)
  return (
    <MenuSurface
      ref={surfaceRef}
      data-slot="pi-model-menu"
      data-cw-id="pi-model-menu"
      role="group"
      aria-label={__piT("Model")}
      className={cn("w-[300px]", className)}
      {...div}
    >
      <MenuSearch placeholder={__piT("Search models…")} aria-label={__piT("Search models")} />
      <MenuLabel id={rowId("label")} className={C_SECONDARY}>{__piT("Model")}</MenuLabel>
      {/* R2-C-m2: the model list is a listbox, activedescendant points at the row with aria-selected=true; the current model (check) also uses aria-checked */}
      {entries.length === 0 ? (
        <ModelEmptyState onConfigureModels={onConfigureModels} />
      ) : (
        <div
          role="listbox"
          aria-labelledby={rowId("label")}
          aria-activedescendant={activeKey ? rowId(activeKey) : undefined}
          tabIndex={-1}
          className="flex flex-col"
        >
          {entries.map((entry) => {
            const row = entry.representative
            const isActive = entry.key === activeKey
            const card = isActive && explainer != null
            const showEdit = isActive && entryEditable(entry, thinkingLevels)
            return (
              <div key={entry.key} role="none" className="relative flex shrink-0 flex-col">
                <MenuItem
                  id={rowId(entry.key)}
                  role="option"
                  aria-selected={isActive}
                  aria-checked={entryCurrent(entry)}
                  aria-describedby={card ? explainerId : undefined}
                  highlighted={isActive}
                  className="min-h-7"
                  trailing={<ModelTail current={entryCurrent(entry)} showEdit={showEdit} interactive={false} />}
                >
                  {row.name}
                </MenuItem>
                {/* The card's containing block is the row's outer layer (relative, same box as the row): left = row right edge + menu padding 4 + gap 8 */}
                {card && (
                  <span id={explainerId} data-slot="pi-model-explainer-anchor" className={cn(EXPLAINER_ANCHOR, side === "left" ? EXPLAINER_ANCHOR_LEFT : EXPLAINER_ANCHOR_RIGHT, "text-left whitespace-nowrap")}>
                    {explainer}
                  </span>
                )}
              </div>
            )
          })}
        </div>
      )}
    </MenuSurface>
  )
}

/**
 * Mounted inside MenuSurface (whose children unmount via Radix Presence whenever
 * the dropdown closes). Clears transient sub-panel / search state on every close
 * so reopening the model menu never leaves a stale thinking panel open.
 */
function MenuPresenceReset({ onClose }: { onClose: () => void }) {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => () => onCloseRef.current(), [])
  return null
}

function ModelMenuInteractive({
  models,
  thinkingLevels,
  thinking,
  onConfigureModels,
  listPhase,
  listError,
  onRetry,
  onSelectModel,
  onThinkingChange,
  explainerFor,
  className,
  div,
}: ModelMenuPartProps & Pick<PiModelMenuProps, "onSelectModel" | "onThinkingChange" | "explainerFor">) {
  const surface = usePiMenuSurface()
  const close = usePiMenuClose()
  const base = useId()
  const listId = `${base}-list`
  const labelId = `${base}-label`
  const explainerId = `${base}-explainer`
  const [query, setQuery] = useState("")
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const [kbNavActive, setKbNavActive] = useState(false)
  const allEntries = useMemo(() => entriesOf(models, ""), [models])
  const entries = useMemo(() => entriesOf(models, query), [models, query])
  const nav = useListNav(
    entries.map(() => true),
    Math.max(0, entries.findIndex((entry) => entryCurrent(entry))),
  )
  const active = entries[nav.active]
  const editingEntry = editingKey ? entries.find((entry) => entry.key === editingKey) ?? null : null
  const hoveredEntry = hoveredKey ? entries.find((entry) => entry.key === hoveredKey) ?? null : null
  const searchRef = useRef<HTMLInputElement>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const closePanel = useCallback(() => {
    setEditingKey(null)
    searchRef.current?.focus({ preventScroll: true })
  }, [])
  const resetTransientState = useCallback(() => {
    setEditingKey(null)
    setHoveredKey(null)
    setKbNavActive(false)
    setQuery("")
  }, [])
  const fallbackCard = (entry: PiModelMenuEntry<PiModelMenuRow>): ReactNode => {
    // Facts only (redesign section 2.4): the explainer is built from the row's own
    // fields -- no invented tagline; the cost line comes from the row when present.
    // The facts line uses modelFactsLineOf instead of modelExplainerOf's
    // longer context phrasing.
    const row = entry.representative as PiModelRow
    const data = modelExplainerOf(row, row.contextWindow ?? null)
    const facts = modelFactsLineOf(row)
    return <ModelExplainerCard data-cw-id="pi-model-explainer" explainer={{ ...data, context: facts || data.context, version: undefined }} className={C_EXPLAINER_ORANGE} />
  }
  const activeCard: ReactNode = useMemo(() => {
    if (editingEntry) {
      const section = thinkingSectionOf(editingEntry, thinkingLevels)
      return (
        <ModelParamsPanel
          entry={editingEntry}
          thinking={thinking}
          section={section}
          onBack={closePanel}
          onContext={(variant) => {
            if (variant.current) {
              setEditingKey(null)
              return
            }
            onSelectModel?.(variant.key)
            setEditingKey(null)
            close?.()
          }}
          onThinking={async (value) => {
            if (entryCurrent(editingEntry)) {
              onThinkingChange?.(value)
              setEditingKey(null)
              close?.()
              return
            }
            const ok = await onSelectModel?.(editingEntry.representative.key)
            if (ok !== false) {
              onThinkingChange?.(value, { force: true })
              setEditingKey(null)
              close?.()
            }
          }}
          onToggleFast={
            editingEntry.hasFastOption && editingEntry.fastToggleKey
              ? () => {
                  onSelectModel?.(editingEntry.fastToggleKey!)
                  setEditingKey(null)
                  close?.()
                }
              : undefined
          }
        />
      )
    }
    if (!hoveredEntry) return null
    return explainerFor?.(hoveredEntry.representative.key) ?? fallbackCard(hoveredEntry)
  }, [editingEntry, hoveredEntry, explainerFor, thinkingLevels, thinking, closePanel, onSelectModel, onThinkingChange, close])
  const anchorEntry = editingEntry ?? hoveredEntry ?? null
  const activeRowId = activeCard != null && anchorEntry ? modelRowId(base, anchorEntry.representative.key) : null
  const scrollTargetId = active ? modelRowId(base, active.representative.key) : null
  // After opening, and after keyboard Up/Down: scroll the active row into the list's visible range (pointer-hovered rows are already visible, so they do not scroll)
  const reveal = useRef(true)
  useLayoutEffect(() => {
    const scroller = scrollRef.current
    const row = scrollTargetId ? document.getElementById(scrollTargetId)?.parentElement : null
    // Do not consume this scroll while the list is still loading; wait until rows render before scrolling to the current model
    if (!reveal.current || !scroller || !row) return
    reveal.current = false
    if (row.offsetTop < scroller.scrollTop) scroller.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = row.offsetTop + row.offsetHeight - scroller.clientHeight
  }, [scrollTargetId])
  const explainer = useExplainerTop(surfaceRef, scrollRef, activeCard != null ? activeRowId : null)
  const side = useExplainerSide(surfaceRef, EXPLAINER_GAP)
  const select = (entry: PiModelMenuEntry<PiModelMenuRow> | undefined) => {
    if (!entry) return
    setEditingKey(null)
    setHoveredKey(null)
    onSelectModel?.(entry.representative.key)
    close?.()
  }
  const openPanel = (entry: PiModelMenuEntry<PiModelMenuRow>) => {
    if (!entryEditable(entry, thinkingLevels)) return
    setEditingKey(entry.key)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" && editingEntry) {
      event.preventDefault()
      event.stopPropagation()
      closePanel()
      return
    }
    if (event.key === "ArrowRight" && active && !editingEntry && entryEditable(active, thinkingLevels)) {
      event.preventDefault()
      setEditingKey(active.key)
      return
    }
    if (event.key === "ArrowLeft" && editingEntry) {
      event.preventDefault()
      closePanel()
      return
    }
    if (nav.onKeyDown(event)) {
      setKbNavActive(true)
      reveal.current = true
      return
    }
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault()
      select(active)
    }
  }
  // With a MenuSearch anchored menu, focus goes into the search box on open (design section 4.7 focus table); Radix would otherwise focus the menu itself
  const focusSearch = (event: Event) => {
    event.preventDefault()
    setEditingKey(null)
    setHoveredKey(null)
    setKbNavActive(false)
    const curIdx = entries.findIndex((entry) => entryCurrent(entry))
    if (curIdx >= 0) nav.setActive(curIdx)
    reveal.current = true
    searchRef.current?.focus({ preventScroll: true })
  }
  const empty = allEntries.length === 0
  return (
    <MenuSurface
      {...surface}
      ref={surfaceRef}
      onOpenAutoFocus={focusSearch}
      onEscapeKeyDown={(event) => {
        if (!editingEntry) return
        event.preventDefault()
        closePanel()
      }}
      data-slot="pi-model-menu"
      data-cw-id="pi-model-menu"
      role="group"
      aria-label={__piT("Model")}
      className={cn("relative w-[328px]", MENU_MAX_H, className)}
      {...div}
    >
      <MenuPresenceReset onClose={resetTransientState} />
      <MenuSearch
        ref={searchRef}
        placeholder={__piT("Search models…")}
        aria-label={__piT("Search models")}
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={active ? modelRowId(base, active.representative.key) : undefined}
        value={query}
        onValueChange={(v) => {
          setQuery(v)
          setEditingKey(null)
          setHoveredKey(null)
          setKbNavActive(Boolean(v.trim()))
          nav.setActive(0)
          reveal.current = true
        }}
        onKeyDown={onKeyDown}
      />
      {empty ? (
        listPhase ? (
          <ModelListStatus phase={listPhase} error={listError} onRetry={onRetry} phone={false} />
        ) : (
          <ModelEmptyState onConfigureModels={onConfigureModels} />
        )
      ) : (
        <>
          <MenuLabel id={labelId} className={C_SECONDARY}>{__piT("Model")}</MenuLabel>
          <div
            ref={scrollRef}
            data-slot="pi-model-list-scroll"
            className={LIST_SCROLL}
            onScroll={explainer.place}
            onPointerLeave={() => setHoveredKey(null)}
          >
            <div role="listbox" id={listId} aria-labelledby={labelId} className="flex flex-col">
              {entries.length === 0 && <ModelEmptyState query={query} onConfigureModels={onConfigureModels} />}
              {entries.map((entry, i) => {
                const on = i === nav.active
                const isHovered = hoveredEntry?.key === entry.key
                const isEditing = editingEntry?.key === entry.key
                const rowHighlighted = isHovered || isEditing || (kbNavActive && on)
                const card = isHovered && !editingEntry ? activeCard : null
                const showEdit = rowHighlighted && entryEditable(entry, thinkingLevels)
                const metaBadge = modelMetaBadgeOf(entry, thinking)
                return (
                  <div key={entry.key} role="none" className="relative flex shrink-0 flex-col">
                    <div
                      id={modelRowId(base, entry.representative.key)}
                      role="option"
                      aria-selected={on}
                      aria-checked={entryCurrent(entry)}
                      aria-describedby={card != null ? explainerId : undefined}
                      data-highlighted={rowHighlighted ? "" : undefined}
                      className={cn(
                        menuItemClass({ kind: "dropdown", weak: false, dim: false, forcedOn: rowHighlighted, twoLine: false }),
                        "min-h-7",
                      )}
                      onMouseDown={(event) => event.preventDefault()}
                      onPointerEnter={() => {
                        setHoveredKey(entry.key)
                        setKbNavActive(false)
                        if (!on) nav.setActive(i)
                      }}
                      onPointerMove={() => {
                        if (hoveredKey !== entry.key) setHoveredKey(entry.key)
                        if (kbNavActive) setKbNavActive(false)
                        if (!on) nav.setActive(i)
                      }}
                      onClick={() => select(entry)}
                    >
                      <MenuItemContent
                        label={entry.displayName ?? entry.representative.name}
                        trailing={
                          <>
                            {metaBadge && (
                              <span
                                data-slot="pi-model-meta"
                                className="pi-tabular shrink-0 text-(length:--cw-text-xs) text-(--cw-text-3)"
                              >
                                {metaBadge}
                              </span>
                            )}
                            <ModelTail current={entryCurrent(entry)} showEdit={showEdit} onEdit={() => openPanel(entry)} interactive />
                          </>
                        }
                        checked={false}
                        weak={false}
                        dim={false}
                        forcedOn={rowHighlighted}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
          {onConfigureModels && (
            <>
              <MenuSeparator />
              <button
                type="button"
                data-slot="pi-model-configure"
                data-cw-id="pi-model-configure"
                className={cn(menuItemClass({ kind: "dropdown", weak: true, dim: false, forcedOn: false, twoLine: false }), "min-h-7 w-full text-left")}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onConfigureModels()
                  close?.()
                }}
              >
                <MenuItemContent label={__piT("Manage providers and models…")} checked={false} weak dim={false} forcedOn={false} />
              </button>
            </>
          )}
        </>
      )}
      {activeCard != null && (
        <span
          id={explainerId}
          data-slot="pi-model-explainer-anchor"
          className={cn(EXPLAINER_FLOAT, side === "left" ? EXPLAINER_FLOAT_LEFT : EXPLAINER_FLOAT_RIGHT, "text-left whitespace-nowrap")}
          style={explainer.top == null ? HIDDEN_STYLE : { top: explainer.top }}
        >
          {activeCard}
        </span>
      )}
    </MenuSurface>
  )
}

const HIDDEN_STYLE: CSSProperties = { visibility: "hidden" }

/** Phone sheet model menu (redesign section 6): level 1 list, level 2 parameter page (two levels shared by static and interactive states) */
function ModelSheetList({
  variant,
  models,
  thinkingLevels,
  thinking,
  onConfigureModels,
  listPhase,
  listError,
  onRetry,
  onSelectModel,
  onThinkingChange,
  className,
  div,
  interactive,
}: ModelMenuPartProps & Pick<PiModelMenuProps, "onSelectModel" | "onThinkingChange"> & { interactive: boolean }) {
  const t = rowText(variant)
  const close = usePiMenuClose()
  const base = useId()
  const rowId = (key: string) => modelRowId(base, key)
  const [query, setQuery] = useState("")
  const [pageKey, setPageKey] = useState<string | null>(null)
  const allEntries = useMemo(() => entriesOf(models, ""), [models])
  const entries = useMemo(() => entriesOf(models, query), [models, query])
  const currentEntry = useMemo(() => allEntries.find((entry) => entryCurrent(entry)) ?? null, [allEntries])
  const currentThinking = useMemo(() => (currentEntry ? thinkingSectionOf(currentEntry, thinkingLevels) : null), [currentEntry, thinkingLevels])
  const pageEntry = pageKey ? entries.find((entry) => entry.key === pageKey) ?? allEntries.find((entry) => entry.key === pageKey) ?? null : null
  const current = Math.max(0, entries.findIndex((entry) => entryCurrent(entry)))
  const nav = useListNav(
    entries.map(() => true),
    current,
  )
  // Static state: activedescendant = the current model; interactive: the Up/Down row
  const activeKey = interactive ? entries[nav.active]?.key : entries.find((entry) => entryCurrent(entry))?.key
  const activeId = activeKey ? rowId(activeKey) : undefined
  const select = (entry: PiModelMenuEntry<PiModelMenuRow> | undefined) => {
    if (!interactive || !entry) return
    hapticSelection()
    onSelectModel?.(entry.representative.key)
    setPageKey(null)
    close?.()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (pageEntry) return
    if (nav.onKeyDown(event, true)) return
    if ((event.key === "Enter" || event.key === " ") && !event.altKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault()
      select(entries[nav.active])
    }
  }
  const pickContext = (entry: PiModelMenuEntry<PiModelMenuRow>, variantRow: PiModelMenuRow) => {
    if (!interactive) return
    hapticSelection()
    if (variantRow.current) {
      setPageKey(null)
      return
    }
    onSelectModel?.(variantRow.key)
    setPageKey(null)
    if (!entryCurrent(entry)) close?.()
  }
  const pickThinking = async (entry: PiModelMenuEntry<PiModelMenuRow>, value: string) => {
    if (!interactive) return
    hapticSelection()
    if (entryCurrent(entry)) {
      onThinkingChange?.(value)
      setPageKey(null)
      close?.()
      return
    }
    const ok = await onSelectModel?.(entry.representative.key)
    if (ok !== false) {
      onThinkingChange?.(value, { force: true })
      setPageKey(null)
      close?.()
    }
  }
  if (pageEntry) {
    const row = pageEntry.representative
    const section = thinkingSectionOf(pageEntry, thinkingLevels)
    const facts = modelFactsLineOf(row) || row.spec
    const hasSingleContext = !pageEntry.hasContextVariants && typeof row.contextWindow === "number" && row.contextWindow > 0
    const showContext = pageEntry.hasContextVariants || hasSingleContext
    const activeThinking = effectiveThinkingOf(pageEntry, thinking)
    const showFast = Boolean(pageEntry.hasFastOption && pageEntry.fastToggleKey)
    return (
      <div data-slot="pi-model-menu" data-cw-id="pi-model-menu" role="group" aria-label={__piT("Model parameters")} className={cn("flex flex-col pb-2", className)} {...div}>
        <div className="flex min-h-11 items-center gap-1 pb-1">
          <button
            type="button"
            data-cw-id="pi-model-sheet-back"
            aria-label={__piT("Back to model list")}
            className={cn("-ml-1.5 inline-flex size-9 shrink-0 items-center justify-center rounded-full text-(--cw-icon-fg)", TOUCH_44_BOX, MENU_ROW_HL_HOVER)}
            onClick={() => {
              hapticSelection()
              setPageKey(null)
            }}
          >
            <ChevronLeft aria-hidden strokeWidth={1.75} className="size-5" />
          </button>
          <ProviderIcon provider={row.provider} model={row.key || row.name} size={18} />
          <span className={cn(t.main, "min-w-0 truncate font-(--cw-weight-semibold) text-(--cw-text)")}>{pageEntry.displayName ?? row.name}</span>
        </div>
        {facts && <div className={cn("px-1 pb-2", t.sub, C_SECONDARY)}>{facts}</div>}
        {row.costNote && <div className={cn("px-1 pb-2", t.sub, C_WARNING)}>{row.costNote}</div>}
        {showContext && (
          <>
            <div className={cn("mt-2 px-1 pb-1.5", t.sub, C_SECONDARY)}>{__piT("Context")}</div>
            <div className={SHEET_OPTION_GROUP}>
              {pageEntry.hasContextVariants ? (
                pageEntry.variants.map((variantRow) => (
                  <button
                    key={variantRow.key}
                    type="button"
                    className={SHEET_OPTION_ROW}
                    onClick={() => pickContext(pageEntry, variantRow)}
                  >
                    <span className={cn(t.main, "pi-tabular flex-1 text-(--cw-text)")}>{contextWindowBadge(variantRow.contextWindow ?? 0)}</span>
                    {(variantRow.current || variantRow.key === row.key) && <Check aria-hidden strokeWidth={2} className="size-5 shrink-0 text-(--cw-blue)" />}
                  </button>
                ))
              ) : (
                <div className={SHEET_OPTION_ROW}>
                  <span className={cn(t.main, "pi-tabular flex-1 text-(--cw-text)")}>{contextWindowBadge(row.contextWindow ?? 0)}</span>
                  <Check aria-hidden strokeWidth={2} className="size-5 shrink-0 text-(--cw-blue)" />
                </div>
              )}
            </div>
          </>
        )}
        {section.kind === "options" && (
          <>
            <div className={cn("mt-4 px-1 pb-1.5", t.sub, C_SECONDARY)}>{__piT("Thinking effort")}</div>
            <div className={SHEET_OPTION_GROUP}>
              {section.options.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={SHEET_OPTION_ROW}
                  onClick={() => pickThinking(pageEntry, option.value)}
                >
                  <span className={cn(t.main, "flex-1 text-(--cw-text)")}>{option.label}</span>
                  {option.value === activeThinking && <Check aria-hidden strokeWidth={2} className="size-5 shrink-0 text-(--cw-blue)" />}
                </button>
              ))}
            </div>
          </>
        )}
        {section.kind === "unknown" && (
          <>
            <div className={cn("mt-4 px-1 pb-1.5", t.sub, C_SECONDARY)}>{__piT("Thinking effort")}</div>
            <div className={cn("rounded-[16px] bg-(--cw-chip-bg) px-3.5 py-3", t.sub, C_SECONDARY)}>{__piT("Adjustable after switching to this model")}</div>
          </>
        )}
        {showFast && (
          <>
            <div className={cn("mt-4 px-1 pb-1.5", t.sub, C_SECONDARY)}>{__piT("Option")}</div>
            <div className={SHEET_OPTION_GROUP}>
              <button
                type="button"
                role="switch"
                aria-checked={!!pageEntry.isFast}
                data-slot="pi-model-fast-toggle"
                className={SHEET_OPTION_ROW}
                onClick={() => {
                  if (!interactive) return
                  hapticSelection()
                  onSelectModel?.(pageEntry.fastToggleKey!)
                  setPageKey(null)
                  close?.()
                }}
              >
                <span className={cn(t.main, "flex-1 text-(--cw-text)")}>Fast</span>
                <span
                  aria-hidden
                  className={cn(
                    "relative inline-flex h-[22px] w-[38px] shrink-0 items-center rounded-full p-[2px] transition-colors",
                    pageEntry.isFast ? "bg-(--cw-primary)" : "bg-(--cw-border-strong)",
                  )}
                >
                  <span
                    className={cn(
                      "size-[18px] rounded-full bg-(--cw-surface) shadow-(--cw-shadow-card) transition-transform",
                      pageEntry.isFast ? "translate-x-[16px]" : "translate-x-0",
                    )}
                  />
                </span>
              </button>
            </div>
          </>
        )}
        {section.kind === "none" && !showContext && !showFast && <div className={cn("px-1 py-2", t.sub, C_SECONDARY)}>{__piT("This model has no configurable parameters")}</div>}
      </div>
    )
  }
  return (
    <div data-slot="pi-model-menu" data-cw-id="pi-model-menu" role="group" aria-label={__piT("Model")} className={cn("flex flex-col", className)} {...div}>
      <div
        className="mb-2"
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <PiSheetSearch
          placeholder={__piT("Search models…")}
          aria-label={__piT("Search models")}
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value)
            nav.setActive(0)
          }}
        />
      </div>
      {variant === "phone" && currentThinking?.kind === "options" && (
        <div
          data-slot="pi-model-thinking-quick"
          className="flex flex-col gap-1.5 pt-0.5 pb-1"
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className={cn("flex items-center justify-between px-1", t.sub, C_SECONDARY)}>
            <span>{__piT("Thinking effort")}</span>
          </div>
          <PiThinkingSegments
            variant={variant}
            levels={currentThinking.options}
            value={thinking}
            onValueChange={interactive ? (value) => onThinkingChange?.(value) : undefined}
            className="overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          />
        </div>
      )}
      {allEntries.length === 0 && listPhase !== "loading" ? (
        listPhase === "error" ? (
          <ModelListStatus phase="error" error={listError} onRetry={onRetry} phone />
        ) : (
          <ModelEmptyState onConfigureModels={onConfigureModels} />
        )
      ) : (
        <>
          <div id={rowId("label")} className={cn("mt-3 px-1 pb-1", t.sub, C_SECONDARY)}>{__piT("Model")}</div>
          {/* R2-C-m2: the model list is a listbox, activedescendant points at the row with aria-selected=true (screen readers say "selected"); the current model also uses aria-checked */}
          <div
            role="listbox"
            aria-labelledby={rowId("label")}
            aria-activedescendant={activeId}
            tabIndex={interactive ? 0 : -1}
            // Interactive: focus goes into the model list itself when the sheet opens (piInitialFocusOf recognises data-pi-autofocus), so Up/Down work right away.
            // The list is already here while the models are still loading, so focus never falls back to the search box (no keyboard on open)
            data-pi-autofocus={interactive ? "" : undefined}
            onKeyDown={interactive ? onKeyDown : undefined}
            className="flex flex-col gap-1"
          >
            {allEntries.length === 0 ? (
              <ModelListStatus phase="loading" phone />
            ) : (
              entries.length === 0 && <ModelEmptyState query={query} onConfigureModels={interactive ? onConfigureModels : undefined} />
            )}
            {entries.map((entry) => {
              const row = entry.representative
              const isCurrent = entryCurrent(entry)
              const showEdit = !isCurrent && entryEditable(entry, thinkingLevels)
              const metaBadge = modelMetaBadgeOf(entry, thinking)
              return (
                <div
                  key={entry.key}
                  id={rowId(entry.key)}
                  role="option"
                  aria-selected={entry.key === activeKey}
                  aria-checked={isCurrent}
                  className={cn(
                    "flex min-h-[54px] items-center gap-3 rounded-[14px] px-3 py-2 transition-colors active:bg-(--cw-row-selected)",
                    (isCurrent || (interactive && entry.key === activeKey)) && "bg-(--cw-row-selected)",
                  )}
                  onClick={
                    interactive
                      ? () => {
                          if (isCurrent) {
                            hapticSelection()
                            setPageKey(entry.key)
                          } else {
                            select(entry)
                          }
                        }
                      : undefined
                  }
                >
                  <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-(--cw-chip-bg)">
                    <ProviderIcon provider={row.provider} model={row.key || row.name} size={18} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className={cn(t.main, "truncate font-(--cw-weight-medium) text-(--cw-text)")}>{entry.displayName ?? row.name}</span>
                  </span>
                  {metaBadge && (
                    <span data-slot="pi-model-meta" className="pi-tabular shrink-0 rounded-full bg-(--cw-chip-bg) px-2 py-0.5 text-[11.5px] leading-[15px] text-(--cw-text-2)">
                      {metaBadge}
                    </span>
                  )}
                  {showEdit ? (
                    interactive ? (
                      <button
                        type="button"
                        data-slot="pi-model-edit"
                        aria-label={tpl`Edit parameters for ${row.name}`}
                        className={cn(TOUCH_44, "inline-flex shrink-0 items-center rounded-full bg-(--cw-chip-bg) px-3 py-1 text-[13px] font-(--cw-weight-medium) text-(--cw-text-2)")}
                        onClick={(event: MouseEvent<HTMLButtonElement>) => {
                          event.stopPropagation()
                          hapticSelection()
                          setPageKey(entry.key)
                        }}
                      >{__piT("Edit")}</button>
                    ) : (
                      <span data-slot="pi-model-edit" className="inline-flex shrink-0 items-center rounded-full bg-(--cw-chip-bg) px-3 py-1 text-[13px] font-(--cw-weight-medium) text-(--cw-text-2)">{__piT("Edit")}</span>
                    )
                  ) : isCurrent ? (
                    <Check aria-hidden strokeWidth={2} className="size-5 shrink-0 text-(--cw-blue)" />
                  ) : null}
                </div>
              )
            })}
          </div>
          {interactive && onConfigureModels && (
            <button
              type="button"
              data-slot="pi-model-configure"
              data-cw-id="pi-model-configure"
              className={cn(
                "mt-3 flex min-h-11 w-full items-center justify-center rounded-[14px] bg-(--cw-chip-bg) px-3 py-2 text-center font-(--cw-weight-medium)",
                C_SECONDARY,
                t.sub,
              )}
              onClick={() => {
                onConfigureModels()
                close?.()
              }}
            >
              <span>{__piT("Manage providers and models…")}</span>
            </button>
          )}
        </>
      )}
    </div>
  )
}
