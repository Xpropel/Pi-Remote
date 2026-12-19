import type { CSSProperties } from "react"
import { cn } from "@/lib/utils"
import { ArrowRight, Folder, LogOut, Plus, Settings } from "@/components/kit/icons"
import { PiButton } from "@/components/pi/shared/PiButton"
import { PiCenteredState } from "@/components/pi/shared/PiFeedback"
import { PiMark, PiPlatformIcon } from "@/components/pi/shared/PiMark"
import { PiNumberTicker, PiSkeleton, PiTagList } from "@/components/pi/shared/PiMicroWidgets"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { hapticImpact, hapticSelection } from "@/platform/haptics"
import type { PiDeviceHubCard } from "@/pi/model/deviceHub"
import type { RemoteControllersState } from "@/relay/controllers"
import { PiDeviceHubRemote } from "./PiDeviceHubRemote"
import { t, tpl } from "../../../i18n/index.ts"

export interface PiDeviceHubProps {
  variant: "desktop" | "phone"
  relayHost: string
  serverName: string
  relayOnline: boolean
  bootKind: "connecting" | "no-devices" | "all-offline" | "ready"
  pairingSupported: boolean
  cards: readonly PiDeviceHubCard[]
  remoteControllers?: RemoteControllersState
  relayUrl?: string
  viewerToken?: string
  onRefreshControllers?: () => boolean | void
  onNotify?: (message: string) => void
  onSelectDevice: (deviceId: string) => void
  onPairDevice: () => void
  onOpenSettings: () => void
  onEnterWorkspace?: () => void
  onLogout: () => void
  className?: string
}

/**
 * Post-login device hub (two stacked sections: Pi host devices + "Add device" above; remote control devices + "Add controller" QR share below).
 * No literal color values; all visuals consume --cw-* / --cw-pi-* tokens and pi-theme.css.
 */
export function PiDeviceHub({
  variant,
  relayHost,
  serverName,
  relayOnline,
  bootKind,
  pairingSupported,
  cards,
  remoteControllers,
  relayUrl,
  viewerToken,
  onRefreshControllers,
  onNotify,
  onSelectDevice,
  onPairDevice,
  onOpenSettings,
  onEnterWorkspace,
  onLogout,
  className,
}: PiDeviceHubProps) {
  const phone = variant === "phone"
  const cleanHost = relayHost?.replace(/:\d+$/, "")
  const showServerName = Boolean(serverName && serverName !== relayHost && serverName !== cleanHost)
  const onlineCount = cards.filter((c) => c.online).length
  const connectingEmpty = bootKind === "connecting" && cards.length === 0
  const title = connectingEmpty ? t("Syncing devices…") : t("My devices")
  const subtitle = connectingEmpty ? null : cards.length === 0 ? null : onlineCount > 0 ? tpl`${onlineCount} online` : tpl`${cards.length} offline`

  return (
    <div
      data-pi-device-hub=""
      className={cn(
        "w-full",
        phone ? "pb-6" : "mx-auto max-w-[820px] px-6 py-10 md:px-10 md:py-12",
        className,
      )}
    >
      {/* Top bar: relay identity and quick controls */}
      <header className={cn("flex items-center justify-between gap-3", !phone && "flex-wrap")}>
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-[14px] border border-(--cw-border) bg-(--cw-surface) shadow-(--cw-shadow-float)">
            <PiMark size={22} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-(length:--cw-text-base) font-semibold text-(--cw-text)">Pi-Remote</span>
              {showServerName ? (
                <>
                  <span className="hidden text-(length:--cw-text-sm) text-(--cw-pi-text-secondary) sm:inline">·</span>
                  <span className="hidden truncate text-(length:--cw-text-sm) text-(--cw-pi-text-secondary) sm:inline">{serverName}</span>
                </>
              ) : null}
            </div>
            <div className="mt-0.5 inline-flex max-w-full items-center gap-1.5 text-(length:--cw-text-xs) text-(--cw-pi-text-secondary)">
              {relayOnline ? (
                <>
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-(--cw-green-solid)" />
                  <span className="truncate">{t("Connected ")}{relayHost}</span>
                </>
              ) : (
                <>
                  <PiSpinner size={11} label={t("Connecting")} className="shrink-0 text-(--cw-pi-text-secondary)" />
                  <span className="truncate">{t("Connecting ")}{relayHost}…</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            data-pi-hub-action="settings"
            aria-label={t("Settings")}
            title={t("Settings")}
            onClick={onOpenSettings}
            className={cn(
              "inline-flex items-center justify-center rounded-full border border-(--cw-border) bg-(--cw-surface) text-(length:--cw-text-md) font-medium text-(--cw-text-2) shadow-(--cw-shadow-card) transition hover:border-(--cw-border-strong) hover:bg-(--cw-row-hover) hover:text-(--cw-text) active:scale-[0.97]",
              phone ? "size-9" : "h-9 gap-1.5 px-3.5",
            )}
          >
            <Settings size={phone ? 16 : 14} strokeWidth={1.7} aria-hidden />
            {!phone && <span>{t("Settings")}</span>}
          </button>
          <button
            type="button"
            data-pi-hub-action="logout"
            aria-label={t("Exit")}
            title={t("Exit")}
            onClick={onLogout}
            className={cn(
              "inline-flex items-center justify-center rounded-full border border-(--cw-border) bg-(--cw-surface) text-(length:--cw-text-md) font-medium text-(--cw-pi-text-secondary) shadow-(--cw-shadow-card) transition hover:border-(--cw-border-strong) hover:bg-(--cw-row-hover) hover:text-(--cw-text) active:scale-[0.97]",
              phone ? "size-9" : "h-9 gap-1.5 px-3.5",
            )}
          >
            <LogOut size={phone ? 16 : 14} strokeWidth={1.7} aria-hidden />
            {!phone && <span>{t("Exit")}</span>}
          </button>
        </div>
      </header>

      {/* Upper section: Pi hosts (hosts running pi + Add device) */}
      <section data-pi-hub-hosts="" aria-label={t("Device list")} className={cn(phone ? "mt-6" : "mt-9")}>
        <div className={cn("flex justify-between gap-3", phone ? "flex-col" : "flex-wrap items-end")}>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="m-0 text-[22px] leading-[30px] font-semibold tracking-[-0.02em] text-(--cw-text) md:text-[26px] md:leading-[34px]">
                {title}
              </h1>
              {subtitle && (
                <span
                  className={cn(
                    "pi-tabular inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-(length:--cw-text-xs) font-medium",
                    onlineCount > 0
                      ? "border-(--pi-tint-green-border) bg-(--pi-tint-green) text-(--cw-green)"
                      : "border-(--cw-divider-soft) bg-(--cw-surface) text-(--cw-pi-text-secondary)",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 rounded-full",
                      onlineCount > 0 ? "bg-(--cw-green-solid)" : "bg-(--cw-status-pending)",
                    )}
                  />
                  <PiNumberTicker value={subtitle} />
                </span>
              )}
            </div>
          </div>

          <div className={cn("flex shrink-0 items-center gap-2", phone && "grid w-full grid-cols-2")}>
            {onEnterWorkspace && (
              <button
                type="button"
                data-pi-hub-action="workspace"
                data-pi-press="md"
                onClick={() => {
                  hapticSelection()
                  onEnterWorkspace()
                }}
                className={cn(
                  "inline-flex items-center justify-center gap-1.5 rounded-full border border-(--cw-border) bg-(--cw-surface) px-4 text-(length:--cw-text-md) font-medium text-(--cw-text-2) shadow-(--cw-shadow-card) transition hover:bg-(--cw-row-hover) hover:text-(--cw-text)",
                  phone ? "h-10 w-full" : "h-9",
                )}
              >
                <span>{t("Open workspace")}</span>
              </button>
            )}
            <button
              type="button"
              data-pi-hub-action="pair"
              data-pi-press="md"
              onClick={() => {
                hapticImpact("light")
                onPairDevice()
              }}
              className={cn(
                "inline-flex items-center justify-center gap-1.5 rounded-full bg-(--cw-primary) px-4 text-(length:--cw-text-md) font-medium text-(--cw-primary-fg) transition hover:opacity-90",
                phone ? (onEnterWorkspace ? "h-10 w-full" : "col-span-2 h-10 w-full") : "h-9",
              )}
            >
              <Plus size={14} strokeWidth={2} aria-hidden />
              <span>{t("Add device")}</span>
            </button>
          </div>
        </div>

        <div className={cn(phone ? "mt-4" : "mt-5")}>
          {connectingEmpty ? (
            <PiSkeleton kind="device-card" count={2} className={phone ? "grid-cols-1" : undefined} />
          ) : cards.length === 0 ? (
            <div className="rounded-[26px] border border-(--cw-border) bg-(--cw-surface) p-6 shadow-(--cw-shadow-composer) md:p-10">
              <PiCenteredState
                icon={<PiMark size={32} />}
                title={<h2 className="m-0 text-(length:--cw-text-lg) leading-[22px] font-semibold text-(--cw-text)">{t("No devices")}</h2>}
                body={
                  <code className="mt-1 inline-block rounded-(--cw-radius-input) border border-(--cw-border) bg-(--cw-bg) px-3 py-1.5 font-(family-name:--cw-font-mono) text-(length:--cw-text-code) text-(--cw-text-2) select-all">{t("deploy/attach.sh --pair <pairing code>")}</code>
                }
                actions={
                  pairingSupported ? (
                    <PiButton
                      variant={variant}
                      data-pi-hub-action="pair"
                      onClick={onPairDevice}
                      className={cn("gap-1.5 rounded-full px-4", phone && "w-full justify-center")}
                    >
                      <Plus size={14} strokeWidth={2} aria-hidden />
                      <span>{t("Generate pairing code")}</span>
                    </PiButton>
                  ) : (
                    <PiButton
                      kind="outline"
                      variant={variant}
                      data-pi-hub-action="pair"
                      onClick={onPairDevice}
                      className={cn("rounded-full px-4", phone && "w-full justify-center")}
                    >{t("Connection instructions")}</PiButton>
                  )
                }
                actionsClassName={phone ? "w-full" : undefined}
                className="w-full"
              />
            </div>
          ) : (
            <div className={cn("grid grid-cols-1 gap-4", !phone && cards.length >= 2 && "md:grid-cols-2")}>
              {cards.map((card, cardIdx) => (
                <button
                  key={card.id}
                  type="button"
                  data-pi-device-card={card.id}
                  data-pi-press="lg"
                  data-online={card.online ? "" : undefined}
                  data-selected={card.selected ? "" : undefined}
                  style={{ ["--pi-stagger-i" as string]: cardIdx } as CSSProperties}
                  onClick={() => {
                    hapticImpact("light")
                    onSelectDevice(card.id)
                  }}
                  className="pi-anim-stagger pi-elev-1 pi-hairline group flex flex-col justify-between rounded-[24px] border border-(--cw-border) bg-(--cw-surface) p-5 text-left transition duration-200 focus-visible:ring-2 focus-visible:ring-(--cw-border-strong) focus-visible:outline-none"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3.5">
                        <div
                          data-pi-hub-icon={card.online ? "online" : "offline"}
                          className={cn(
                            "flex size-11 shrink-0 items-center justify-center rounded-[14px] border border-(--cw-border)/70 transition-colors",
                            card.online ? "bg-(--cw-pi-hub-icon-bg)" : "bg-(--pi-nested-bg)",
                          )}
                        >
                          <PiPlatformIcon
                            platform={card.platform}
                            size={20}
                            className={card.online ? "text-(--cw-text)" : "text-(--cw-text-3)"}
                          />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-[16px] leading-[22px] font-semibold text-(--cw-text)">
                              {card.name}
                            </span>
                          </div>
                          <div className="mt-0.5 text-(length:--cw-text-xs) text-(--cw-pi-text-secondary)">
                            {card.platformLabel}
                          </div>
                        </div>
                      </div>

                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-(length:--cw-text-xs) font-medium",
                          card.online
                            ? card.runningCount > 0
                              ? "border-(--pi-tint-blue-border) bg-(--pi-tint-blue) text-(--cw-blue)"
                              : "border-(--pi-tint-green-border) bg-(--pi-tint-green) text-(--cw-green)"
                            : "border-(--cw-divider-soft) bg-(--pi-nested-bg) text-(--cw-pi-text-secondary)",
                        )}
                      >
                        <span
                          aria-hidden
                          className={cn(
                            "size-1.5 rounded-full",
                            card.online
                              ? card.runningCount > 0
                                ? "pi-status-pulse bg-(--cw-blue) text-(--cw-blue)"
                                : "bg-(--cw-green-solid)"
                              : "bg-(--cw-status-pending)",
                          )}
                        />
                        <span>{card.online ? (card.runningCount > 0 ? t("Running") : t("Online")) : t("Offline")}</span>
                      </span>
                    </div>

                    <div className="mt-4 space-y-1.5">
                      <p className="pi-tabular m-0 text-(length:--cw-text-md) font-medium text-(--cw-text-2)">
                        {card.activityLabel}
                      </p>
                      {card.recentTitle && (
                        <p className="m-0 truncate text-(length:--cw-text-sm) text-(--cw-pi-text-secondary)">{t("Recent:")}{card.recentTitle}
                        </p>
                      )}
                    </div>

                    {card.folders.length > 0 && (
                      <PiTagList
                        maxVisible={3}
                        stopPropagation
                        className="mt-3.5"
                        items={card.folders.map((folder) => ({
                          key: folder,
                          label: folder,
                          icon: <Folder size={11} strokeWidth={1.6} aria-hidden className="shrink-0 text-(--cw-pi-text-secondary)" />,
                        }))}
                      />
                    )}
                  </div>

                  <div className="mt-4 flex items-center justify-between border-t border-(--cw-divider-soft) pt-3">
                    <span className="text-(length:--cw-text-sm) font-medium text-(--cw-pi-text-secondary) transition-colors group-hover:text-(--cw-text)">
                      {card.online ? t("Open") : t("Session history")}
                    </span>
                    <span className="flex size-7 items-center justify-center rounded-full border border-(--cw-divider-soft) bg-(--cw-chip-bg)/70 text-(--cw-text-2) transition duration-200 group-hover:translate-x-0.5 group-hover:border-transparent group-hover:bg-(--cw-primary) group-hover:text-(--cw-primary-fg)">
                      <ArrowRight size={14} strokeWidth={1.8} aria-hidden />
                    </span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Lower section: Pi remotes (online Web/phone/tablet controllers + Add controller QR) */}
      <PiDeviceHubRemote
        variant={variant}
        remoteControllers={remoteControllers}
        relayUrl={relayUrl}
        viewerToken={viewerToken}
        serverName={serverName}
        onRefresh={onRefreshControllers}
        onNotify={onNotify}
      />
    </div>
  )
}
