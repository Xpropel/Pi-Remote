import { useEffect, useRef, useState } from "react"
import { CheckIcon, ChevronDownIcon, MonitorIcon, PlusIcon } from "./icons"
import type { PiSidebarActions, PiSidebarData } from "../types"
import { t, tpl } from "../../../i18n/index.ts"

/** P11-SIDE-02/03: collapsed device picker row (32px) + dropdown menu (30px rows, matched width, anchored 4px below). */
export function SidebarDeviceMenu({ data, actions }: { data: PiSidebarData; actions: PiSidebarActions }) {
  const [internalOpen, setInternalOpen] = useState(false)
  const open = data.deviceMenuOpen ?? internalOpen
  const toggle = (next?: boolean) => {
    if (data.deviceMenuOpen === undefined) setInternalOpen(next ?? !open)
    actions.toggleDeviceMenu?.(next ?? !open)
  }
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const toggleRef = useRef(toggle)
  useEffect(() => {
    toggleRef.current = toggle
  })
  const close = (refocus: boolean) => {
    toggle(false)
    if (refocus) triggerRef.current?.focus()
  }
  useEffect(() => {
    if (!open) return
    const menu = menuRef.current
    ;(menu?.querySelector<HTMLButtonElement>('[role="menuitem"][data-selected]') ?? menu?.querySelector<HTMLButtonElement>('[role="menuitem"]'))?.focus()
    // Close on any outside press (without stealing focus from the clicked target).
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && wrapRef.current?.contains(event.target)) return
      toggleRef.current(false)
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    return () => document.removeEventListener("pointerdown", onPointerDown, true)
  }, [open])
  const current = data.devices.find((device) => device.current) ?? data.devices[0]
  if (!current) {
    return (
      <div className="sb-devwrap">
        <div className="sb-devrow sb-devrow-empty" data-p11-surface="P11-SIDE-02">
          <MonitorIcon />
          <span className="sb-devname">{data.online ? t("No devices yet") : t("Not connected")}</span>
        </div>
      </div>
    )
  }
  const reachable = data.online && current.online
  const stateLabel = !data.online ? t("Server not connected") : current.online ? t("Online") : t("Offline")
  return (
    <div className="sb-devwrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="sb-devrow"
        data-p11-surface="P11-SIDE-02"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={tpl`Device: ${current.name}, ${stateLabel}`}
        title={tpl`Switch device (current: ${current.name})`}
        onClick={() => toggle()}
      >
        <MonitorIcon />
        <span className="sb-devname">{current.name}</span>
        <span className="sb-online" data-online={reachable ? "" : undefined} aria-hidden />
        <ChevronDownIcon />
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="sb-devmenu"
          aria-label={t("Select device")}
          data-p11-surface="P11-SIDE-03"
          role="menu"
          onKeyDown={(event) => {
            const items = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
            const index = items.indexOf(document.activeElement as HTMLButtonElement)
            if (event.key === "Escape" || event.key === "Tab") {
              if (event.key === "Escape") event.preventDefault()
              close(event.key === "Escape")
              return
            }
            if (event.key === "Home" || event.key === "End") {
              event.preventDefault()
              items[event.key === "Home" ? 0 : items.length - 1]?.focus()
              return
            }
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
            event.preventDefault()
            const next = event.key === "ArrowDown" ? (index + 1) % items.length : (index - 1 + items.length) % items.length
            items[next]?.focus()
          }}
        >
          <p className="sb-devmenu-head" aria-hidden>{t("Device")}</p>
          {data.devices.map((device) => {
            const selected = device.id === data.selectedDeviceId
            const online = data.online && device.online
            return (
              <button
                key={device.id}
                type="button"
                role="menuitem"
                className="sb-devmenu-row"
                data-selected={selected ? "" : undefined}
                aria-current={selected ? "true" : undefined}
                onClick={() => {
                  actions.selectDevice(device.id)
                  close(true)
                }}
              >
                <MonitorIcon />
                <span className="sb-devmenu-name">{device.name}</span>
                <span className="sb-devmenu-status">
                  <span className="sb-online" data-online={online ? "" : undefined} aria-hidden />
                  {device.statusLabel ?? (online ? t("Online") : t("Offline"))}
                </span>
                <span className="sb-devmenu-check" aria-hidden>{selected ? <CheckIcon size={14} /> : null}</span>
              </button>
            )
          })}
          {actions.openDeviceHub || actions.addDevice ? <div className="sb-devmenu-sep" role="separator" /> : null}
          {actions.openDeviceHub ? (
            <button
              type="button"
              role="menuitem"
              className="sb-devmenu-row sb-devmenu-add"
              onClick={() => {
                close(false)
                actions.openDeviceHub?.()
              }}
            >
              <MonitorIcon />
              <span className="sb-devmenu-name">{t("Device Center…")}</span>
            </button>
          ) : null}
          {actions.addDevice ? (
            <button
              type="button"
              role="menuitem"
              className="sb-devmenu-row sb-devmenu-add"
              onClick={() => {
                close(false)
                actions.addDevice?.()
              }}
            >
              <PlusIcon />
              <span className="sb-devmenu-name">{t("Add device…")}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
