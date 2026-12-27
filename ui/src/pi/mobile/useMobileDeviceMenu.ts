import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { PiSidebarActions, PiSidebarData } from "../sidebar/types"
import { useMobileLayer } from "./layers"

/** Mobile device switcher state and outside/Escape dismissal (returns focus to trigger). */
export function useMobileDeviceMenu(
  data: Pick<PiSidebarData, "devices" | "selectedDeviceId" | "deviceMenuOpen" | "online">,
  actions: Pick<PiSidebarActions, "toggleDeviceMenu">,
  enabled = true,
) {
  const [internalOpen, setInternalOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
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
    if (openRef.current) toggleRef.current(false)
  }, [])
  useMobileLayer(enabled && open, () => {
    closeIfOpen()
    triggerRef.current?.focus({ preventScroll: true })
  })
  useEffect(() => {
    if (!enabled || !open) return
    const onPointerDown = (event: Event) => {
      if (event.target instanceof Node && wrapRef.current?.contains(event.target)) return
      toggleRef.current(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      toggleRef.current(false)
      triggerRef.current?.focus()
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("mousedown", onPointerDown, true)
    document.addEventListener("keydown", onKeyDown, true)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("mousedown", onPointerDown, true)
      document.removeEventListener("keydown", onKeyDown, true)
    }
  }, [enabled, open])
  return { wrapRef, triggerRef, activeDevice, online, open, toggle, closeIfOpen }
}
