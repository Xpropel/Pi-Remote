import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from "react"
import { RoundIconButton, TextSelector } from "@/components/kit"
import { Folder, Laptop, Monitor, Server, Sparkles } from "@/components/kit/icons"
import { usePiStatic } from "@/components/pi/shared/layers"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { hapticSelection } from "@/platform/haptics"
import { useComposerEnter } from "@/pi/headless/useComposerEnter"
import { cn } from "@/lib/utils"
import { PiCMenu } from "./PiCMenu"
import { inputText, SEND_MUTED_STILL, TOUCH_44, type CVariant } from "./styles"
import { t, tpl } from "../../../i18n/index.ts"

/** Menus that can be opened in the empty-state composer */
export type PiEmptyMenu = "device" | "folder" | "plus" | "model"

export interface PiEmptyComposerProps extends Omit<ComponentProps<"div">, "children"> {
  variant: CVariant
  /** Device segment: name + platform (darwin → laptop, win32 → monitor, linux → server); null = single device, omit segment */
  device?: { name: string; platform: string; offline?: boolean } | null
  /** Folder segment: folder name; null = not chosen yet ("Select folder ∨", send disabled) */
  folder?: string | null
  /** Which selector appears open (static: device / folder only, menu drops below; interactive: controlled open menu with onOpenChange) */
  open?: PiEmptyMenu | null
  /** Model for the new session (defaults to device default; clickable on new-session page, takes effect once room is created on send) */
  model: { name: string; thinking: string }
  /** One-line note below the model name */
  modelNote?: string
  draft?: string
  placeholder?: string
  /** Content below the box (suggestion pills; or starting / error notice) */
  below?: ReactNode
  /** Static: menu hanging below the open selector (desktop: PiFolderPicker / PiDeviceMenu), absolutely positioned without taking height */
  menu?: ReactNode
  /* ---------- P4 interactive (ignored in static mode) ---------- */
  /** true = static mode; defaults to PiStaticContext */
  static?: boolean
  onDraftChange?: (draft: string) => void
  /** Send first message (starts pi only on send, pending confirmation 12): desktop Enter (Shift+Enter newline) or black circle button; phone uses button only */
  onSend?: () => void
  /** Open / close a menu (manages own state if omitted) */
  onOpenChange?: (open: PiEmptyMenu | null) => void
  /** Desktop anchored menu content (PiDeviceMenu, PiFolderPicker, PiAttachMenu, PiModelMenu); phone opens sheet in container via onOpenChange */
  deviceMenu?: ReactNode
  folderMenu?: ReactNode
  plusMenu?: ReactNode
  modelMenu?: ReactNode
  /** Menu opens in a bottom sheet owned by container (default = phone) */
  menusAsSheet?: boolean
  /** First message sent, starting pi: swap black circle button to spinner and disable */
  sending?: boolean
  sendDisabled?: boolean
  /** Hide built-in quick prompt pills below the composer (used on phone where the page renders its own pills) */
  hideSuggestedPrompts?: boolean
}

function platformIcon(platform: string) {
  if (platform === "win32") return <Monitor />
  if (platform === "linux") return <Server />
  return <Laptop />
}

/** First message of a new session can only be plain text: no slash / @ menu here (available after session starts in follow-up composer) */
export const EMPTY_PLACEHOLDER = t("What should pi do?")

/** Quick suggested prompts on the blank new-session page */
const SUGGESTED_PROMPTS = [
  t("Review current workspace changes"),
  t("Summarize recent commits"),
  t("Run tests and diagnose failures"),
  t("Map out the project structure"),
] as const

/** Fallback when device default model name is unavailable */
export const EMPTY_MODEL_FALLBACK = t("Device default model")
export const EMPTY_MODEL_NOTE = ""

/** Gap between box bottom edge and downward-opening menu (same 8px as follow-up composer upward popover) */
const MENU_GAP = 8

/**
 * Empty-state composer (design §1.6, empty-state-composer, full-window-empty-state#6-#8):
 * selectors above box (text + ∨, borderless, spaced), large input in middle (radius 10, min height 98), footer row + / model ... black circle button, suggestion pills below.
 * Pick folder and write first message first; pi starts only on send (pending confirmation 12).
 * Composed from kit: TextSelector, RoundIconButton; mirrors kit Composer(empty) (its circle button lacks send-muted, so not used directly).
 * P4 interactive: real textarea (data-cw-id="pi-new-input", 16px on phone, Enter inserts newline); device / folder / + use anchored PiCMenu on desktop,
 * container sheet on phone; input sits inside data-slot="pi-empty-composer" (shell Esc layering uses this to recognize composer focus).
 */
export function PiEmptyComposer({
  variant,
  device,
  folder,
  open,
  model,
  modelNote = EMPTY_MODEL_NOTE,
  draft = "",
  placeholder = EMPTY_PLACEHOLDER,
  below,
  menu,
  static: staticProp,
  onDraftChange,
  onSend,
  onOpenChange,
  deviceMenu,
  folderMenu,
  plusMenu,
  modelMenu,
  menusAsSheet,
  sending = false,
  sendDisabled = false,
  hideSuggestedPrompts = false,
  className,
  ...rest
}: PiEmptyComposerProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = variant === "phone"
  const sheetMenus = menusAsSheet ?? phone
  const [innerDraft, setInnerDraft] = useState(draft)
  const value = isStatic || onDraftChange ? draft : innerDraft
  const [innerOpen, setInnerOpen] = useState<PiEmptyMenu | null>(null)
  const current = isStatic ? (open ?? null) : onOpenChange ? (open ?? null) : innerOpen
  const setOpen = (next: PiEmptyMenu | null) => (onOpenChange ? onOpenChange(next) : setInnerOpen(next))
  const canSend = folder != null && value.trim().length > 0 && !device?.offline && !sending && !sendDisabled
  const selectorSize = phone ? "lg" : "md"
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)

  // Auto-grow input with content (max 132 / 200, then scroll inside box)
  useLayoutEffect(() => {
    const el = inputRef.current
    if (isStatic || !el) return
    el.style.height = ""
    el.style.height = `${el.scrollHeight}px`
  }, [isStatic, value])

  // Footer + / model menus open downward at MENU_GAP below the box bottom edge so they do not cover text being typed:
  // Radix measures sideOffset from the trigger bottom, so add trigger-bottom to box-bottom distance on open
  const [triggerRise, setTriggerRise] = useState(0)
  const bottomMenuKind = !isStatic && !sheetMenus && (current === "plus" || current === "model") ? current : null
  useLayoutEffect(() => {
    const box = boxRef.current
    const selector = bottomMenuKind === "plus" ? '[data-cw-id="pi-new-plus"]' : bottomMenuKind === "model" ? '[data-cw-id="pi-new-model"]' : null
    const trigger = selector ? box?.querySelector<HTMLElement>(selector) : null
    if (!box || !trigger) return
    const next = Math.max(0, Math.round(box.getBoundingClientRect().bottom - trigger.getBoundingClientRect().bottom))
    setTriggerRise((prev) => (prev === next ? prev : next))
  }, [bottomMenuKind, value])
  const modelLabel = model.thinking ? `${model.name} · ${model.thinking}` : model.name

  const menuNode = (which: "device" | "folder") =>
    isStatic && menu != null && open === which ? (
      <div data-slot="pi-empty-selector-menu" className="absolute top-full left-0 z-(--cw-pi-z-popover) mt-1.5">
        {menu}
      </div>
    ) : null
  /** Interactive: wrap in anchored menu on desktop; on phone (sheet) tap only invokes callback */
  const withMenu = (which: PiEmptyMenu, trigger: ReactElement, content: ReactNode, side: "top" | "bottom", align: "start" | "end", sideOffset = 6) =>
    isStatic || sheetMenus || content == null ? (
      trigger
    ) : (
      <PiCMenu trigger={trigger} open={current === which} onOpenChange={(o) => setOpen(o ? which : null)} side={side} align={align} sideOffset={sideOffset}>
        {content}
      </PiCMenu>
    )
  const sheetClick = (which: PiEmptyMenu, content: ReactNode) =>
    isStatic || (!sheetMenus && content != null) ? undefined : () => setOpen(current === which ? null : which)

  // Send-key preference (Enter / Ctrl+Enter) shares settings v2 decision; phone Enter still inserts newline.
  const onKeyDown = useComposerEnter({
    value,
    setValue: (next) => (onDraftChange ? onDraftChange(next) : setInnerDraft(next)),
    send: () => onSend?.(),
    canSend,
    mobile: phone,
  })

  return (
    <div data-slot="pi-empty-composer" className={cn("flex w-full min-w-0 flex-col", className)} {...rest}>
      <div inert={sending || undefined} data-slot="pi-empty-selectors" className={cn("mb-2.5 flex min-w-0 items-center", phone ? "gap-2 px-0.5" : "gap-4 px-0.5")}>
        {device && (
          <span className="relative inline-flex min-w-0">
            {withMenu(
              "device",
              <TextSelector
                data-cw-id="pi-new-device"
                icon={platformIcon(device.platform)}
                label={device.offline ? tpl`${device.name} · Disconnected` : device.name}
                size={selectorSize}
                open={isStatic ? open === "device" : current === "device"}
                aria-haspopup={!isStatic && sheetMenus ? "dialog" : undefined}
                className={cn(phone && TOUCH_44, phone && "rounded-full bg-(--cw-chip-bg) px-3 text-(--cw-text)")}
                onClick={sheetClick("device", deviceMenu)}
              />,
              deviceMenu,
              "bottom",
              "start",
            )}
            {menuNode("device")}
          </span>
        )}
        <span className="relative inline-flex min-w-0">
          {withMenu(
            "folder",
            <TextSelector
              data-cw-id="pi-new-folder"
              icon={<Folder />}
              label={folder ?? t("Select directory")}
              size={selectorSize}
              open={isStatic ? open === "folder" : current === "folder"}
              aria-haspopup={!isStatic && sheetMenus ? "dialog" : undefined}
              className={cn(phone && TOUCH_44, phone && "rounded-full bg-(--cw-chip-bg) px-3 text-(--cw-text)")}
              onClick={sheetClick("folder", folderMenu)}
            />,
            folderMenu,
            "bottom",
            "start",
          )}
          {menuNode("folder")}
        </span>
      </div>
      <div
        ref={boxRef}
        inert={sending || undefined}
        data-slot="pi-empty-box"
        className={cn(
          "flex min-w-0 flex-col",
          phone
            ? cn("min-h-[108px] rounded-[26px] border-0 bg-(--cw-surface) shadow-(--cw-shadow-composer)", !isStatic && "pi-floating-bar")
            : "min-h-(--cw-composer-new-min-h) rounded-(--cw-radius-composer-new) border border-solid border-(--cw-border) bg-(--cw-surface) shadow-(--cw-shadow-composer) focus-within:border-(--cw-pi-field-focus-border)",
        )}
      >
        {isStatic ? (
          <div
            role="textbox"
            aria-multiline="true"
            aria-label={placeholder}
            data-cw-id="pi-new-input"
            className={cn(
              "min-w-0 flex-1 px-3.5 pt-2.5 break-words whitespace-pre-wrap",
              inputText(variant),
              draft ? "text-(--cw-text)" : "text-(--cw-text-4)",
            )}
          >
            {draft || placeholder}
          </div>
        ) : (
          <textarea
            ref={inputRef}
            data-cw-id="pi-new-input"
            rows={2}
            readOnly={sending}
            value={value}
            placeholder={placeholder}
            aria-label={placeholder}
            enterKeyHint={phone ? "enter" : "send"}
            spellCheck={false}
            onChange={(event) => (onDraftChange ? onDraftChange(event.currentTarget.value) : setInnerDraft(event.currentTarget.value))}
            onKeyDown={onKeyDown}
            className={cn(
              "block min-w-0 flex-1 resize-none border-0 bg-transparent px-3.5 pt-2.5 text-(--cw-text) placeholder:text-(--cw-text-4)",
              inputText(variant),
              "overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
            )}
            style={{ maxHeight: phone ? 132 : 200 }}
          />
        )}
        <div className={cn("flex shrink-0 items-center px-2 pb-2", phone ? "gap-3" : "gap-3.5")}>
          {withMenu(
            "plus",
            <RoundIconButton
              variant="plus"
              data-cw-id="pi-new-plus"
              aria-label={t("Add an image, file, or command")}
              aria-haspopup={!isStatic && sheetMenus ? "dialog" : "menu"}
              size={phone ? 32 : "md"}
              className={cn(phone && TOUCH_44, phone && "[&>svg]:size-[18px]")}
              onClick={sheetClick("plus", plusMenu)}
            />,
            plusMenu,
            "bottom",
            "start",
            triggerRise + MENU_GAP,
          )}
          {!isStatic && (modelMenu != null || sheetMenus) ? (
            withMenu(
              "model",
              <TextSelector
                data-cw-id="pi-new-model"
                data-slot="pi-new-model"
                label={modelLabel}
                size={selectorSize}
                open={current === "model"}
                aria-label={tpl`Select model for new session: ${modelLabel}`}
                aria-haspopup={sheetMenus ? "dialog" : "menu"}
                className={cn("min-w-0", phone ? "max-w-[200px]" : "max-w-[260px]", phone && TOUCH_44)}
                onClick={sheetClick("model", modelMenu)}
              />,
              modelMenu,
              "bottom",
              "start",
              triggerRise + MENU_GAP,
            )
          ) : (
            <div data-cw-id="pi-new-model" data-slot="pi-new-model" className="flex min-w-0 flex-col leading-(--cw-leading-tight)">
              <span className={cn("truncate text-(--cw-text-2)", phone ? "text-(length:--cw-text-base)" : "text-(length:--cw-text-md)")}>
                <span className="sr-only">{t("Model for new sessions:")}</span>
                {modelLabel}
              </span>
              {modelNote ? <span className={cn("truncate text-(--cw-text-3)", phone ? "text-(length:--cw-text-sm)" : "text-(length:--cw-text-xs)")}>{modelNote}</span> : null}
            </div>
          )}
          <RoundIconButton
            variant={canSend || sending ? "send" : "send-muted"}
            data-cw-id={sending ? "pi-new-sending" : canSend ? "pi-new-send" : "pi-new-send-muted"}
            aria-label={sending ? t("Starting pi") : canSend ? t("Send") : t("Send (unavailable)")}
            aria-disabled={!canSend || undefined}
            size={phone ? 40 : "md"}
            icon={sending ? <PiSpinner size={phone ? 16 : 12} strokeWidth={phone ? 2 : 1.75} label={t("Starting pi")} className="text-(--cw-primary-fg)" /> : undefined}
            className={cn(
              "ml-auto",
              !canSend && !sending && SEND_MUTED_STILL,
              sending && "cursor-default hover:bg-(--cw-primary)",
              phone && "relative after:absolute after:inset-[-4px] after:content-[''] [&>svg]:size-[18px]",
            )}
            {...(isStatic
              ? {}
              : {
                  onPointerDown: (event: { preventDefault(): void }) => event.preventDefault(),
                  onClick: () => {
                    if (canSend) onSend?.()
                  },
                })}
          />
        </div>
      </div>
      {below != null ? (
        <div className="mt-3 min-w-0">{below}</div>
      ) : (
        !hideSuggestedPrompts &&
        !isStatic &&
        folder &&
        !device?.offline &&
        !value.trim() && (
          <div
            data-pi-suggested-prompts=""
            className="pi-edge-fade-x mt-3 flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {SUGGESTED_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                data-pi-press="sm"
                onClick={() => {
                  hapticSelection()
                  if (onDraftChange) onDraftChange(prompt)
                  else setInnerDraft(prompt)
                  inputRef.current?.focus()
                }}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-(--cw-divider-soft) bg-(--cw-surface) px-3 py-1.5 text-(length:--cw-text-xs) text-(--cw-text-2) shadow-(--cw-shadow-card) transition hover:border-(--cw-border-strong) hover:bg-(--cw-row-hover) hover:text-(--cw-text)"
              >
                <Sparkles size={11} strokeWidth={1.8} aria-hidden className="text-(--cw-pi-text-secondary)" />
                <span>{prompt}</span>
              </button>
            ))}
          </div>
        )
      )}
    </div>
  )
}
