import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react"
import type { ITheme, Terminal as XTerm } from "@xterm/xterm"
import "./pi-xterm.css"
import { GhostIconButton } from "@/components/kit"
import { Check, Copy, Eraser, Lock, RotateCcw, Square, Terminal } from "@/components/kit/icons"
import { piCopyText, PI_COPIED_MS } from "./clipboard"
import { T_SECONDARY, TOUCH_44 } from "./styles"
import { cn } from "@/lib/utils"
import type { ShellStreamEvent } from "@/relay/useRelay"
import {
  SHELL_TOUCH_KEYS_AFTER_CTRL,
  SHELL_TOUCH_KEYS_BEFORE_CTRL,
  applyStickyCtrl,
} from "@/relay/shellTouchKeys"
import { nativeHapticTap, nativeReadClipboardText } from "@/platform/android"
import { t, tpl } from "../../../i18n/index.ts"

export interface PiShellPaneProps {
  roomId: string
  variant: "desktop" | "phone"
  online: boolean
  unloaded?: boolean
  roomEncrypted?: boolean
  encryptShellInput?: (roomId: string, data: string) => Promise<string | null>
  decryptShellText?: (roomId: string, ct: string) => Promise<string | null>
  runCommand: (command: string, args?: Record<string, unknown>) => Promise<unknown>
  subscribeShellEvents: (fn: (ev: ShellStreamEvent) => void) => () => void
  onNotify?: (text: string, tone?: "warn" | "bad") => void
  className?: string
}

type ShellOpenResult = {
  shellId: string
  pty: boolean
  shell: string
  cwd: string
  cols: number
  rows: number
  buffer?: string
  enc?: 1
  bufferEnc?: string
  seq?: number
  reused?: boolean
}

const MAX_PENDING_SHELL_EVENTS = 256

type ShellStatus = "connecting" | "running" | "exited" | "error"

function cssVar(style: CSSStyleDeclaration, name: string): string | undefined {
  const val = style.getPropertyValue(name).trim()
  return val || undefined
}

function termTheme(el: HTMLElement): ITheme {
  const s = getComputedStyle(el)
  return {
    background: cssVar(s, "--cw-pi-shell-bg"),
    foreground: cssVar(s, "--cw-pi-shell-fg"),
    cursor: cssVar(s, "--cw-pi-shell-cursor"),
    cursorAccent: cssVar(s, "--cw-pi-shell-cursor-accent"),
    selectionBackground: cssVar(s, "--cw-pi-shell-selection"),
    selectionForeground: cssVar(s, "--cw-pi-shell-selection-fg"),
    black: cssVar(s, "--cw-pi-shell-black"),
    red: cssVar(s, "--cw-pi-shell-red"),
    green: cssVar(s, "--cw-pi-shell-green"),
    yellow: cssVar(s, "--cw-pi-shell-yellow"),
    blue: cssVar(s, "--cw-pi-shell-blue"),
    magenta: cssVar(s, "--cw-pi-shell-magenta"),
    cyan: cssVar(s, "--cw-pi-shell-cyan"),
    white: cssVar(s, "--cw-pi-shell-white"),
    brightBlack: cssVar(s, "--cw-pi-shell-bright-black"),
    brightRed: cssVar(s, "--cw-pi-shell-bright-red"),
    brightGreen: cssVar(s, "--cw-pi-shell-bright-green"),
    brightYellow: cssVar(s, "--cw-pi-shell-bright-yellow"),
    brightBlue: cssVar(s, "--cw-pi-shell-bright-blue"),
    brightMagenta: cssVar(s, "--cw-pi-shell-bright-magenta"),
    brightCyan: cssVar(s, "--cw-pi-shell-bright-cyan"),
    brightWhite: cssVar(s, "--cw-pi-shell-bright-white"),
  }
}

function termFont(el: HTMLElement, phone: boolean): { fontFamily: string; fontSize: number } {
  const s = getComputedStyle(el)
  const fontFamily = cssVar(s, "--cw-font-mono") || "ui-monospace, SFMono-Regular, Menlo, monospace"
  const tokenPx = Number.parseFloat(cssVar(s, "--cw-text-code-block") ?? "")
  if (Number.isFinite(tokenPx) && tokenPx > 0) {
    return { fontFamily, fontSize: Math.max(10, tokenPx - (phone ? 1 : 0.5)) }
  }
  const sizeAttr = el.closest("[data-pi-font-size]")?.getAttribute("data-pi-font-size") ?? document.documentElement.getAttribute("data-pi-font-size")
  const delta = sizeAttr === "small" ? -1 : sizeAttr === "large" ? 1 : 0
  return { fontFamily, fontSize: (phone ? 12 : 12.5) + delta }
}

function shellBaseName(p: string): string {
  const normalized = p.replace(/\\/g, "/")
  const idx = normalized.lastIndexOf("/")
  return idx >= 0 ? normalized.slice(idx + 1) || p : p
}

function readTerminalCopyText(term: XTerm): string {
  const selected = term.getSelection()
  if (selected) return selected
  const buf = term.buffer.active
  const start = Math.max(0, buf.length - 500)
  const lines: string[] = []
  for (let i = start; i < buf.length; i++) {
    const line = buf.getLine(i)
    if (line) lines.push(line.translateToString(true))
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
  return lines.join("\n")
}

const TOUCH_KEY_BASE =
  "flex h-9 min-w-9 shrink-0 select-none items-center justify-center rounded-(--cw-radius-button) border px-2.5 font-mono text-(length:--cw-text-xs) font-medium transition-colors disabled:opacity-40"

/**
 * Interactive PTY shell pane (zsh / OS default shell on macOS/Linux, PowerShell on Windows).
 * Streams live I/O over existing relay commands + shell_output / shell_exit events, supports
 * end-to-end encrypted shells on encrypted rooms, renders a mobile touch accessory bar on
 * phones, and preserves the running shell session across pane collapse/reopen until restart.
 */
export function PiShellPane({
  roomId,
  variant,
  online,
  unloaded,
  roomEncrypted = false,
  encryptShellInput,
  decryptShellText,
  runCommand,
  subscribeShellEvents,
  onNotify,
  className,
}: PiShellPaneProps) {
  const phone = variant === "phone"
  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<XTerm | null>(null)
  const shellIdRef = useRef<string | null>(null)
  const shellEncryptedRef = useRef(false)
  const inputChainRef = useRef<Promise<void>>(Promise.resolve())
  const resetNextRef = useRef(false)
  const copyTimerRef = useRef<number | undefined>(undefined)
  const phoneRef = useRef(phone)
  phoneRef.current = phone
  const roomIdRef = useRef(roomId)
  roomIdRef.current = roomId
  const onNotifyRef = useRef(onNotify)
  onNotifyRef.current = onNotify
  const encryptShellInputRef = useRef(encryptShellInput)
  encryptShellInputRef.current = encryptShellInput
  const decryptShellTextRef = useRef(decryptShellText)
  decryptShellTextRef.current = decryptShellText
  const ctrlArmedRef = useRef(false)

  const [restartNonce, setRestartNonce] = useState(0)
  const [status, setStatus] = useState<ShellStatus>("connecting")
  const [shellEncrypted, setShellEncrypted] = useState(false)
  const [ctrlArmed, setCtrlArmed] = useState(false)
  const [shellMeta, setShellMeta] = useState<{ shell: string; cwd: string; pty: boolean } | null>(null)
  const [exitInfo, setExitInfo] = useState<{ code: number | null; signal: string | null } | null>(null)
  const [errorMsg, setErrorMsg] = useState("")
  const [copied, setCopied] = useState(false)

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), [])

  const clearStickyCtrl = useCallback(() => {
    if (!ctrlArmedRef.current) return
    ctrlArmedRef.current = false
    setCtrlArmed(false)
  }, [])

  const sendShellInput = useCallback(
    (data: string, sidOverride?: string) => {
      const sid = sidOverride ?? shellIdRef.current
      if (!sid || !data) return
      const activeRoom = roomIdRef.current
      if (shellEncryptedRef.current) {
        const encryptor = encryptShellInputRef.current
        if (!encryptor) {
          onNotifyRef.current?.(t("Encrypted shell input failed: missing room content key"), "bad")
          return
        }
        inputChainRef.current = inputChainRef.current.then(async () => {
          if (shellIdRef.current !== sid || roomIdRef.current !== activeRoom) return
          const ct = await encryptor(activeRoom, data)
          if (!ct) {
            onNotifyRef.current?.(t("Encrypted shell input failed: unable to encrypt input"), "bad")
            return
          }
          if (shellIdRef.current !== sid || roomIdRef.current !== activeRoom) return
          try {
            await runCommand("shell_input", { shellId: sid, enc: 1, ct })
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : t("Shell input failed")
            onNotifyRef.current?.(msg, "bad")
          }
        })
        return
      }
      void runCommand("shell_input", { shellId: sid, data }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : t("Shell input failed")
        onNotifyRef.current?.(msg, "bad")
      })
    },
    [runCommand],
  )

  useEffect(() => {
    if (!roomId || !online || unloaded) return
    const host = hostRef.current
    if (!host) return

    let disposed = false
    let openedShellId: string | null = null
    let lastCols = 80
    let lastRows = 24
    let term: XTerm | null = null
    let dataSub: { dispose(): void } | null = null
    let resizeObs: ResizeObserver | null = null
    let themeObs: MutationObserver | null = null
    let resizeTimer: number | undefined
    let rafId: number | undefined
    const pendingEvents: ShellStreamEvent[] = []

    const applyEvent = (ev: ShellStreamEvent) => {
      if (!term || ev.shellId !== openedShellId) return
      if (ev.type === "shell_output") {
        if (ev.data) term.write(ev.data)
      } else if (ev.type === "shell_exit") {
        openedShellId = null
        shellIdRef.current = null
        shellEncryptedRef.current = false
        setShellEncrypted(false)
        clearStickyCtrl()
        dataSub?.dispose()
        dataSub = null
        setStatus("exited")
        setExitInfo({ code: ev.code, signal: ev.signal })
        const label = ev.code !== null ? tpl`code ${ev.code}` : ev.signal ? tpl`signal ${ev.signal}` : t("closed")
        const exitLine = tpl`Process exited: ${label}`
        term.write(`\r\n\r\n[${exitLine}]\r\n`)
      }
    }

    const unsubscribe = subscribeShellEvents((ev) => {
      if (disposed || (ev.roomId && ev.roomId !== roomId)) return
      if (!openedShellId) {
        if (pendingEvents.length >= MAX_PENDING_SHELL_EVENTS) pendingEvents.shift()
        pendingEvents.push(ev)
        return
      }
      applyEvent(ev)
    })

    const start = async () => {
      setStatus("connecting")
      setExitInfo(null)
      setErrorMsg("")
      shellIdRef.current = null
      shellEncryptedRef.current = false
      setShellEncrypted(false)
      inputChainRef.current = Promise.resolve()
      clearStickyCtrl()

      try {
        const [{ Terminal: XTermCtor }, { FitAddon }] = await Promise.all([
          import("@xterm/xterm"),
          import("@xterm/addon-fit"),
        ])
        if (disposed || !hostRef.current) return

        const hostEl = hostRef.current
        const initialFont = termFont(hostEl, phoneRef.current)
        term = new XTermCtor({
          cursorBlink: true,
          fontSize: initialFont.fontSize,
          lineHeight: 1.35,
          scrollback: 5000,
          convertEol: false,
          allowProposedApi: true,
          fontFamily: initialFont.fontFamily,
          theme: termTheme(hostEl),
        })
        const fitAddon = new FitAddon()
        term.loadAddon(fitAddon)
        term.open(hostEl)
        termRef.current = term

        const safeFit = (): boolean => {
          if (!term || disposed || !hostRef.current) return false
          if (hostRef.current.clientWidth <= 0 || hostRef.current.clientHeight <= 0) return false
          try {
            fitAddon.fit()
            return true
          } catch {
            return false
          }
        }
        safeFit()
        lastCols = Math.max(20, term.cols || 80)
        lastRows = Math.max(8, term.rows || 24)

        const syncResize = () => {
          if (!term || disposed || !openedShellId) return
          const nextCols = Math.max(20, term.cols || lastCols)
          const nextRows = Math.max(8, term.rows || lastRows)
          if (nextCols === lastCols && nextRows === lastRows) return
          lastCols = nextCols
          lastRows = nextRows
          void runCommand("shell_resize", { shellId: openedShellId, cols: nextCols, rows: nextRows }).catch(() => {})
        }

        const fitAndResize = () => {
          if (!safeFit()) return
          syncResize()
        }

        const syncAppearance = () => {
          if (!term || disposed || !hostRef.current) return
          const el = hostRef.current
          term.options.theme = termTheme(el)
          const nextFont = termFont(el, phoneRef.current)
          if (term.options.fontFamily !== nextFont.fontFamily || term.options.fontSize !== nextFont.fontSize) {
            term.options.fontFamily = nextFont.fontFamily
            term.options.fontSize = nextFont.fontSize
            fitAndResize()
            term.refresh(0, Math.max(0, term.rows - 1))
          }
        }
        const attrFilter = ["data-pi-theme", "data-pi-accent", "data-pi-mono-font", "data-pi-font-size"]
        themeObs = new MutationObserver(syncAppearance)
        themeObs.observe(document.documentElement, { attributes: true, attributeFilter: attrFilter })
        const piRoot = hostEl.closest("[data-pi-root]")
        if (piRoot) themeObs.observe(piRoot, { attributes: true, attributeFilter: attrFilter })

        if (typeof document !== "undefined" && document.fonts?.ready) {
          void document.fonts.ready.then(() => {
            if (disposed) return
            fitAndResize()
          })
        }

        if (typeof ResizeObserver !== "undefined") {
          let wasVisible = hostEl.clientWidth > 0 && hostEl.clientHeight > 0
          let pendingRefresh = false
          resizeObs = new ResizeObserver((entries) => {
            const entry = entries[0]
            const width = entry ? entry.contentRect.width : hostEl.clientWidth
            const height = entry ? entry.contentRect.height : hostEl.clientHeight
            const nowVisible = width > 0 && height > 0
            if (!wasVisible && nowVisible) pendingRefresh = true
            wasVisible = nowVisible
            if (!nowVisible) return
            window.clearTimeout(resizeTimer)
            resizeTimer = window.setTimeout(() => {
              if (disposed || !term) return
              fitAndResize()
              if (pendingRefresh) {
                pendingRefresh = false
                term.refresh(0, Math.max(0, term.rows - 1))
              }
            }, pendingRefresh ? 0 : 60)
          })
          resizeObs.observe(hostEl)
        }

        const shouldReset = resetNextRef.current
        resetNextRef.current = false
        const res = (await runCommand("shell_open", {
          cols: lastCols,
          rows: lastRows,
          ...(roomEncrypted ? { enc: 1 } : {}),
          ...(shouldReset ? { reset: true } : {}),
        })) as ShellOpenResult

        if (disposed || !res || !res.shellId) return
        const isEncShell = res.enc === 1
        if (roomEncrypted && !isEncShell) {
          void runCommand("shell_close", { shellId: res.shellId }).catch(() => {})
          const msg = t("Host does not support end-to-end encrypted interactive shells yet; please upgrade the host extension")
          setStatus("error")
          setErrorMsg(msg)
          term.write(`\r\n[${msg}]\r\n`)
          return
        }

        let initialBuffer = res.buffer || ""
        if (isEncShell) {
          initialBuffer = ""
          if (typeof res.bufferEnc === "string" && res.bufferEnc) {
            const decryptor = decryptShellTextRef.current
            if (!decryptor) {
              const msg = t("Missing room content key; unable to decrypt encrypted shell scrollback")
              setStatus("error")
              setErrorMsg(msg)
              term.write(`\r\n[${msg}]\r\n`)
              return
            }
            const plain = await decryptor(roomId, res.bufferEnc)
            if (disposed) return
            if (plain === null) {
              const msg = t("Failed to decrypt encrypted shell scrollback")
              setStatus("error")
              setErrorMsg(msg)
              term.write(`\r\n[${msg}]\r\n`)
              return
            }
            initialBuffer = plain
          }
        }

        openedShellId = res.shellId
        shellIdRef.current = res.shellId
        shellEncryptedRef.current = isEncShell
        setShellEncrypted(isEncShell)
        term.options.convertEol = !res.pty
        setShellMeta({ shell: res.shell || "shell", cwd: res.cwd || "", pty: !!res.pty })
        setStatus("running")

        if (initialBuffer) term.write(initialBuffer)
        const baseSeq = typeof res.seq === "number" ? res.seq : null
        while (pendingEvents.length > 0) {
          const ev = pendingEvents.shift()
          if (!ev) continue
          if (ev.type === "shell_output" && baseSeq !== null && typeof ev.seq === "number" && ev.seq <= baseSeq) {
            continue
          }
          applyEvent(ev)
        }

        if (openedShellId) {
          dataSub = term.onData((data) => {
            if (disposed || !openedShellId) return
            let payload = data
            if (ctrlArmedRef.current) {
              ctrlArmedRef.current = false
              setCtrlArmed(false)
              payload = applyStickyCtrl(data).out
            }
            sendShellInput(payload, openedShellId)
          })
        }

        rafId = window.requestAnimationFrame(() => {
          fitAndResize()
          if (!phoneRef.current && term && !disposed) term.focus()
        })
      } catch (err: unknown) {
        if (disposed) return
        const msg = err instanceof Error ? err.message : t("Failed to start interactive shell")
        setStatus("error")
        setErrorMsg(msg)
        const failLine = tpl`Failed to open shell: ${msg}`
        term?.write(`\r\n[${failLine}]\r\n`)
      }
    }

    void start()

    return () => {
      disposed = true
      unsubscribe()
      window.clearTimeout(resizeTimer)
      if (rafId !== undefined) window.cancelAnimationFrame(rafId)
      resizeObs?.disconnect()
      themeObs?.disconnect()
      dataSub?.dispose()
      termRef.current = null
      shellIdRef.current = null
      shellEncryptedRef.current = false
      inputChainRef.current = Promise.resolve()
      clearStickyCtrl()
      term?.dispose()
    }
  }, [roomId, online, unloaded, roomEncrypted, restartNonce, runCommand, subscribeShellEvents, sendShellInput, clearStickyCtrl])

  if (unloaded) {
    return (
      <div data-pi-part="shell-pane" data-empty="unloaded" className={cn("flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center", className)}>
        <div className="text-(length:--cw-text-md) text-(--cw-text-2)">{t("Session not loaded")}</div>
        <div className={cn("mt-1 text-(length:--cw-text-sm)", T_SECONDARY)}>{t("Send a message or load this session first to open an interactive shell")}</div>
      </div>
    )
  }

  if (!online) {
    return (
      <div data-pi-part="shell-pane" data-empty="offline" className={cn("flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center", className)}>
        <div className="text-(length:--cw-text-md) text-(--cw-text-2)">{t("Device offline")}</div>
        <div className={cn("mt-1 text-(length:--cw-text-sm)", T_SECONDARY)}>{t("Connect the host device to open an interactive shell")}</div>
      </div>
    )
  }

  const shellLabel = shellMeta ? `${shellBaseName(shellMeta.shell)}${shellMeta.pty ? " (PTY)" : ""}` : "Shell"
  const statusText =
    status === "connecting"
      ? t("Starting shell…")
      : status === "error"
        ? errorMsg || t("Shell error")
        : status === "exited"
          ? exitInfo?.code !== null && exitInfo?.code !== undefined
            ? tpl`${shellLabel} · Exited (${exitInfo.code})`
            : tpl`${shellLabel} · Exited`
          : shellMeta?.cwd
            ? `${shellLabel} · ${shellMeta.cwd}`
            : shellLabel

  const onSigint = () => {
    if (!shellIdRef.current || status !== "running") return
    clearStickyCtrl()
    sendShellInput("\x03")
    termRef.current?.focus()
  }

  const onTouchKey = (data: string) => {
    if (!shellIdRef.current || status !== "running") return
    void nativeHapticTap()
    clearStickyCtrl()
    sendShellInput(data)
    termRef.current?.focus()
  }

  const onToggleCtrl = () => {
    if (status !== "running") return
    void nativeHapticTap()
    const next = !ctrlArmedRef.current
    ctrlArmedRef.current = next
    setCtrlArmed(next)
    termRef.current?.focus()
  }

  const onPasteTouch = () => {
    if (!shellIdRef.current || status !== "running") return
    void nativeHapticTap()
    const deliver = (text: string) => {
      if (!text || !shellIdRef.current) return
      clearStickyCtrl()
      if (termRef.current) termRef.current.paste(text)
      else sendShellInput(text)
      termRef.current?.focus()
    }
    void nativeReadClipboardText().then((nativeText) => {
      if (nativeText !== null) {
        if (nativeText) deliver(nativeText)
        else termRef.current?.focus()
        return
      }
      const readText = typeof navigator !== "undefined" ? navigator.clipboard?.readText : undefined
      if (typeof readText !== "function") {
        onNotifyRef.current?.(t("Unable to read clipboard; long-press the terminal to paste manually"), "warn")
        termRef.current?.focus()
        return
      }
      void readText.call(navigator.clipboard).then(
        (text) => deliver(text),
        () => {
          onNotifyRef.current?.(t("Unable to read clipboard; long-press the terminal to paste manually"), "warn")
          termRef.current?.focus()
        },
      )
    })
  }

  const onClear = () => {
    const term = termRef.current
    if (term) {
      term.clear()
      term.focus()
    }
  }

  const onCopy = () => {
    const term = termRef.current
    if (!term) return
    const text = readTerminalCopyText(term)
    if (!text) return
    void piCopyText(text).then((ok) => {
      if (!ok) {
        onNotify?.(t("Copy failed: clipboard access is unavailable in this browser context"), "bad")
        return
      }
      setCopied(true)
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), PI_COPIED_MS)
    })
  }

  const onRestart = () => {
    resetNextRef.current = true
    setRestartNonce((n) => n + 1)
  }

  const preventBlur = (e: PointerEvent<HTMLButtonElement>) => {
    e.preventDefault()
  }

  return (
    <div
      data-pi-part="shell-pane"
      data-pi-shell-dark={phone ? "" : undefined}
      className={cn("flex min-h-0 flex-1 flex-col", phone && "bg-(--cw-pi-shell-bg)", className)}
    >
      <div
        data-pi-part="shell-toolbar"
        className={cn(
          "flex shrink-0 items-center gap-1 border-b",
          phone
            ? "h-11 gap-1.5 border-(--cw-pi-shell-chrome-border) bg-(--cw-pi-shell-chrome-bg) pr-2 pl-3.5 text-(--cw-pi-shell-key-fg)"
            : "h-9 border-(--cw-divider) bg-(--cw-bg) pr-2 pl-3.5",
        )}
      >
        {phone ? (
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              status === "running"
                ? "bg-(--cw-pi-shell-green)"
                : status === "error"
                  ? "bg-(--cw-pi-shell-danger)"
                  : "bg-(--cw-pi-shell-muted)",
            )}
          />
        ) : (
          <Terminal size={13} strokeWidth={1.7} className="shrink-0 text-(--cw-text-3)" aria-hidden />
        )}
        {shellEncrypted && (
          <span
            data-cw-id="pi-shell-encrypted"
            title={t("End-to-end encrypted")}
            aria-label={t("End-to-end encrypted")}
            className={cn("inline-flex shrink-0 items-center", phone ? "text-(--cw-pi-shell-green)" : "text-(--cw-green)")}
          >
            <Lock size={12} strokeWidth={1.8} aria-hidden />
          </span>
        )}
        <span
          className={cn(
            "min-w-0 flex-1 truncate font-mono text-(length:--cw-text-xs)",
            phone ? "text-(--cw-pi-shell-muted)" : cn("font-sans text-(length:--cw-text-sm)", T_SECONDARY),
          )}
          title={statusText}
        >
          {statusText}
        </span>
        <GhostIconButton
          data-cw-id="pi-shell-clear"
          label={t("Clear terminal")}
          title={t("Clear")}
          icon={<Eraser />}
          className={cn(phone && TOUCH_44, phone && "text-(--cw-pi-shell-muted) hover:bg-white/10 hover:text-(--cw-pi-shell-key-fg)")}
          onClick={onClear}
        />
        <GhostIconButton
          data-cw-id="pi-shell-copy"
          data-copied={copied ? "true" : undefined}
          label={copied ? t("Copied") : t("Copy output")}
          title={copied ? t("Copied") : t("Copy selection or buffer")}
          icon={copied ? <Check /> : <Copy />}
          className={cn(
            phone && TOUCH_44,
            phone && !copied && "text-(--cw-pi-shell-muted) hover:bg-white/10 hover:text-(--cw-pi-shell-key-fg)",
            copied && (phone ? "text-(--cw-pi-shell-green)" : "text-(--cw-green) hover:text-(--cw-green)"),
          )}
          onClick={onCopy}
        />
        <GhostIconButton
          data-cw-id="pi-shell-restart"
          label={t("Restart shell")}
          title={t("Restart shell")}
          icon={<RotateCcw />}
          className={cn(phone && TOUCH_44, phone && "text-(--cw-pi-shell-muted) hover:bg-white/10 hover:text-(--cw-pi-shell-key-fg)")}
          onClick={onRestart}
        />
        {phone && <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-(--cw-pi-shell-chrome-border)" />}
        <GhostIconButton
          data-cw-id="pi-shell-sigint"
          label={t("Send Ctrl+C")}
          title={t("Interrupt (Ctrl+C)")}
          icon={<Square />}
          disabled={status !== "running"}
          className={cn(phone && TOUCH_44, phone && "text-(--cw-pi-shell-danger) hover:bg-white/10")}
          onClick={onSigint}
        />
      </div>
      <div
        ref={hostRef}
        data-pi-part="shell-viewport"
        data-cw-id="pi-shell-viewport"
        className={cn("relative min-h-0 flex-1 overflow-hidden", phone ? "px-3 py-2.5" : "p-2")}
        onClick={() => termRef.current?.focus()}
        onKeyDown={(e) => {
          if (e.ctrlKey && !e.metaKey && !e.altKey) e.stopPropagation()
        }}
      />
      {phone && (
        <div
          role="toolbar"
          aria-label={t("Terminal quick key bar")}
          data-pi-part="shell-touch-bar"
          data-cw-id="pi-shell-touch-bar"
          className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-(--cw-pi-shell-chrome-border) bg-(--cw-pi-shell-chrome-bg) px-2.5 py-2"
        >
          {SHELL_TOUCH_KEYS_BEFORE_CTRL.map((key) => (
            <button
              key={key.id}
              type="button"
              data-cw-id={`pi-shell-key-${key.id}`}
              aria-label={key.ariaLabel ?? key.label}
              disabled={status !== "running"}
              onPointerDown={preventBlur}
              onClick={() => onTouchKey(key.data)}
              className={cn(
                TOUCH_KEY_BASE,
                "border-(--cw-pi-shell-key-border) bg-(--cw-pi-shell-key-bg) text-(--cw-pi-shell-key-fg) active:bg-(--cw-pi-shell-key-active)",
              )}
            >
              {key.label}
            </button>
          ))}
          <button
            type="button"
            data-cw-id="pi-shell-key-ctrl"
            aria-label={t("Toggle sticky Ctrl modifier")}
            aria-pressed={ctrlArmed}
            disabled={status !== "running"}
            onPointerDown={preventBlur}
            onClick={onToggleCtrl}
            className={cn(
              TOUCH_KEY_BASE,
              ctrlArmed
                ? "border-(--cw-pi-shell-blue) bg-(--cw-pi-shell-blue) text-(--cw-pi-shell-bg)"
                : "border-(--cw-pi-shell-key-border) bg-(--cw-pi-shell-key-bg) text-(--cw-pi-shell-key-fg) active:bg-(--cw-pi-shell-key-active)",
            )}
          >
            Ctrl
          </button>
          {SHELL_TOUCH_KEYS_AFTER_CTRL.map((key) => (
            <button
              key={key.id}
              type="button"
              data-cw-id={`pi-shell-key-${key.id}`}
              aria-label={key.ariaLabel ?? key.label}
              disabled={status !== "running"}
              onPointerDown={preventBlur}
              onClick={() => onTouchKey(key.data)}
              className={cn(
                TOUCH_KEY_BASE,
                "border-(--cw-pi-shell-key-border) bg-(--cw-pi-shell-key-bg) text-(--cw-pi-shell-key-fg) active:bg-(--cw-pi-shell-key-active)",
              )}
            >
              {key.label}
            </button>
          ))}
          <button
            type="button"
            data-cw-id="pi-shell-key-paste"
            aria-label={t("Paste clipboard text")}
            title={t("Paste clipboard text")}
            disabled={status !== "running"}
            onPointerDown={preventBlur}
            onClick={onPasteTouch}
            className={cn(
              TOUCH_KEY_BASE,
              "border-(--cw-pi-shell-key-border) bg-(--cw-pi-shell-key-bg) font-sans text-(--cw-pi-shell-key-fg) active:bg-(--cw-pi-shell-key-active)",
            )}
          >{t("Paste")}</button>
        </div>
      )}
    </div>
  )
}
