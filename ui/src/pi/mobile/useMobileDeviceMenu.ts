import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import type { PiSidebarActions, PiSidebarData } from "../sidebar/types"
import { useMobileLayer } from "./layers"

const menuItems = (wrap: HTMLElement | null) =>
  Array.from(wrap?.querySelectorAll<HTMLButtonElement>('[role="menu"] button:enabled') ?? [])

/** A device is selected only on activation. Moving through the open menu
 * never changes computers or clears the user's current conversation. */
export function useMobileDeviceMenu(
  data: Pick<PiSidebarData, "devices" | "selectedDeviceId" | "deviceMenuOpen" | "online">,
  actions: Pick<PiSidebarActions, "toggleDeviceMenu">,
  enabled = true,
) {
  const [internalOpen, setInternalOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const firstFocus = useRef<"first" | "last" | null>(null)
  const activeDevice = data.devices.find((device) => device.id === data.selectedDeviceId) ?? data.devices.find((device) => device.current) ?? data.devices[0]
  const online = Boolean(data.online) && Boolean(activeDevice?.online ?? true)
  const open = data.deviceMenuOpen ?? internalOpen
  const toggle = (next: boolean) => {
    if (data.deviceMenuOpen === undefined) setInternalOpen(next)
    actions.toggleDeviceMenu?.(next)
  }
  const toggleRef = useRef(toggle)
  const openRef = useRef(open)
  useLayoutEffect(() => {
    toggleRef.current = toggle
    openRef.current = open
  })
  const closeIfOpen = useCallback(() => {
    if (!openRef.current) return
    openRef.current = false
    toggleRef.current(false)
  }, [])
  const dismiss = useCallback(() => {
    closeIfOpen()
    triggerRef.current?.focus({ preventScroll: true })
  }, [closeIfOpen])
  useMobileLayer(enabled && open, dismiss)
  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (open || !enabled || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    event.preventDefault()
    firstFocus.current = event.key === "ArrowDown" ? "first" : "last"
    toggle(true)
  }
  useLayoutEffect(() => {
    if (!enabled || !open) return
    const menu = wrapRef.current?.querySelector<HTMLElement>('[role="menu"]')
    const scroll = wrapRef.current?.closest<HTMLElement>(".pm-home-scroll,.pm-drawer-scroll")
    if (!menu || !scroll) return
    // Both layouts have their own scroll host and safe areas. Limit the
    // menu to the actual remaining height, including after rotation.
    const fit = () => {
      const space = scroll.getBoundingClientRect().bottom - menu.getBoundingClientRect().top
      menu.style.setProperty("--pm-menu-space", Math.floor(space) + "px")
      const active = document.activeElement
      if (active instanceof HTMLElement && menu.contains(active)) active.scrollIntoView({ block: "nearest" })
    }
    fit()
    const items = menuItems(wrapRef.current)
    const checked = items.find(item => item.getAttribute("aria-checked") === "true")
    const target = firstFocus.current === "last" ? items.at(-1) : firstFocus.current === "first" ? items[0] : checked ?? items[0]
    firstFocus.current = null
    target?.focus()
    const observer = new ResizeObserver(fit)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [enabled, open])
  useEffect(() => {
    if (!enabled || !open) return
    const outside = (event: Event) => {
      if (event.target instanceof Node && wrapRef.current?.contains(event.target)) return
      closeIfOpen()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        dismiss()
        return
      }
      if (!wrapRef.current?.contains(document.activeElement) || event.ctrlKey || event.metaKey || event.altKey) return
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
      const items = menuItems(wrapRef.current)
      if (!items.length) return
      const current = items.findIndex(item => item === document.activeElement)
      let next = 0
      if (event.key === "End") next = items.length - 1
      if (event.key === "ArrowDown") next = (current + 1) % items.length
      if (event.key === "ArrowUp") next = current <= 0 ? items.length - 1 : current - 1
      event.preventDefault()
      event.stopPropagation()
      items[next].focus()
    }
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("mousedown", outside, true)
    document.addEventListener("focusin", outside, true)
    document.addEventListener("keydown", onKeyDown, true)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("mousedown", outside, true)
      document.removeEventListener("focusin", outside, true)
      document.removeEventListener("keydown", onKeyDown, true)
    }
  }, [enabled, open, closeIfOpen, dismiss])
  return { wrapRef, triggerRef, activeDevice, online, open, toggle, closeIfOpen, dismiss, onTriggerKeyDown }
}
