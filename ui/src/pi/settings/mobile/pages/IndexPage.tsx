/**
 * Mobile settings · Index page (navigation list).
 *
 * Design: board-mobile.png #1 / m-settings-index.png. Three cards + single "Mobile" section header.
 * 12 entries lead to 12 detail pages; this index is the 13th view (title = Settings).
 */
import { useEffect, useState } from "react"
import { ArrowUpCircle, PanelLeft, RotateCw } from "lucide-react"
import { useNow } from "@/pi/hooks/useNow"
import { isNativeApp } from "@/relay/relayEndpoint"
import { useSettings } from "../../SettingsContext.tsx"
import { settingsPiRestartBannerOf } from "../../pages/settingsPiRestart.ts"
import { settingsPiUpdateRowOf } from "../../pages/settingsPiUpdate.ts"
import { SettingsPiRestartDialog, useSettingsPiRestart } from "../../pages/useSettingsPiRestart.tsx"
import { SettingsPiUpdateDialog, useSettingsPiUpdate } from "../../pages/useSettingsPiUpdate.tsx"
import { SETTINGS_PAGE_META } from "../../types.ts"
import { SettingsIcon } from "../../ui.tsx"
import { MobileActionRow, MobileCard, MobileGroup, MobilePageBody } from "../atoms.tsx"
import {
  MOBILE_INDEX_GROUPS,
  MOBILE_SETTINGS_PAGE_LABELS,
  type MobileSettingsDestination,
  type MobileSettingsPageId,
} from "../types.ts"
import { t, tpl } from "../../../../i18n/index.ts"

function EntryIcon({ page }: { page: MobileSettingsDestination }) {
  if (page === "interaction") {
    return <PanelLeft size={22} strokeWidth={1.75} aria-hidden="true" className="sm-index-icon" />
  }
  return <SettingsIcon name={SETTINGS_PAGE_META[page].icon} size={22} />
}

export function MobileIndexPage({ onNavigate, query = "" }: { onNavigate: (page: MobileSettingsPageId) => void; query?: string }) {
  const { p, act } = useSettings()
  const restart = useSettingsPiRestart(p.relay, act.notify)
  const piUpdate = useSettingsPiUpdate(p.relay, act.notify, { autoCheck: false })
  const now = useNow(piUpdate.running ? 1000 : 60_000)
  const [triggeredHere, setTriggeredHere] = useState(false)

  useEffect(() => {
    if (restart.phase === "idle") setTriggeredHere(false)
  }, [restart.phase])

  const updateFailed = piUpdate.status.state === "failed" && piUpdate.status.kind === "update_pi"
  const updateAvailable = Boolean(piUpdate.update?.canUpdate && piUpdate.update.latestVersion)
  const showUpdateCard = piUpdate.running || updateFailed || updateAvailable
  const updateRow = settingsPiUpdateRowOf({
    target: piUpdate.target,
    checking: piUpdate.checking,
    update: piUpdate.update,
    checkError: piUpdate.checkError,
    status: piUpdate.status,
    otherRunning: restart.running,
    now,
  })
  const updateTitle = piUpdate.running
    ? t("Updating Pi…")
    : updateFailed
      ? t("Failed to update Pi")
      : tpl`New Pi version available: ${piUpdate.update?.latestVersion ?? ""}`

  const showRestartCard =
    (restart.pendingRestart ||
      restart.phase === "running" ||
      restart.phase === "failed" ||
      (triggeredHere && restart.phase === "succeeded")) &&
    !piUpdate.running
  const banner = settingsPiRestartBannerOf({
    pendingRestart: restart.pendingRestart,
    phase: restart.phase,
    error: restart.error,
    canRestart: restart.target.canRestart,
    unsupportedReason: restart.target.reason,
  })

  const native = isNativeApp()
  const needle = query.trim().toLowerCase()
  const filteredGroups = MOBILE_INDEX_GROUPS.map((group) => {
    const entries = group.entries.filter((page) => {
      if (native && page === "shortcuts") return false
      if (!needle) return true
      const label = MOBILE_SETTINGS_PAGE_LABELS[page].toLowerCase()
      return label.includes(needle) || page.toLowerCase().includes(needle) || (group.label ?? "").toLowerCase().includes(needle)
    })
    return { ...group, entries }
  }).filter((group) => group.entries.length > 0)

  return (
    <MobilePageBody page="index">
      {!needle && showUpdateCard ? (
        <MobileGroup label={t("Pi upgrade")} stacked>
          <MobileCard className="sm-restart-card">
            <div className="sm-restart-card-head">
              <span className="sm-restart-card-title">{updateTitle}</span>
              <button
                type="button"
                className="sm-note-action"
                data-settings-mobile-update-btn=""
                disabled={updateRow.disabled}
                title={!piUpdate.target.canRestart ? piUpdate.target.reason : undefined}
                onClick={() => piUpdate.triggerPrimaryAction(restart.running)}
              >
                <ArrowUpCircle size={13} strokeWidth={2} aria-hidden="true" />
                <span>{updateRow.actionLabel}</span>
              </button>
            </div>
            <p className="sm-restart-card-desc">{updateRow.description}</p>
          </MobileCard>
        </MobileGroup>
      ) : null}
      {!needle && showRestartCard ? (
        <MobileGroup label={t("Run & restart")} stacked>
          <MobileCard className="sm-restart-card">
            <div className="sm-restart-card-head">
              <span className="sm-restart-card-title">{banner.title}</span>
              <button
                type="button"
                className="sm-note-action"
                data-settings-mobile-restart-btn=""
                disabled={banner.buttonDisabled}
                title={!restart.target.canRestart ? restart.target.reason : undefined}
                onClick={() => {
                  setTriggeredHere(true)
                  restart.requestRestart()
                }}
              >
                <RotateCw size={13} strokeWidth={2} aria-hidden="true" />
                <span>{banner.buttonLabel}</span>
              </button>
            </div>
            <p className="sm-restart-card-desc">{banner.description}</p>
          </MobileCard>
        </MobileGroup>
      ) : null}
      {filteredGroups.length > 0 ? (
        filteredGroups.map((group) => (
          <MobileGroup key={group.id} label={group.label} stacked>
            <MobileCard className="sm-index-card">
              {group.entries.map((page) => (
                <MobileActionRow
                  key={page}
                  title={MOBILE_SETTINGS_PAGE_LABELS[page]}
                  leading={<EntryIcon page={page} />}
                  onClick={() => onNavigate(page)}
                />
              ))}
            </MobileCard>
          </MobileGroup>
        ))
      ) : (
        <p className="sm-index-empty">{t("No matching settings")}</p>
      )}
      {!needle ? (
        <p className="sm-note">
          {native ? t("Settings are stored only in this app; transcripts stay on your connected devices.") : t("Settings are stored only in this browser; session history remains on the connected device.")}
        </p>
      ) : null}
      <SettingsPiUpdateDialog viewport="phone" piUpdate={piUpdate} />
      <SettingsPiRestartDialog viewport="phone" restart={restart} />
    </MobilePageBody>
  )
}
