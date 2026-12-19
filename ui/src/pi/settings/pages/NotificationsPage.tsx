/**
 * Settings > Notifications (design book §9, source settings-set-notifications.html).
 *
 * Entire page ○ local-only: trigger timing / conditions / methods live exclusively in browser prefs (pi_remote_pi_settings_v2),
 * applying and persisting immediately; no OK / Cancel buttons and no host channel traffic.
 *
 * Badge options control browser-side unread indicators; per design ("in-app only; no push when tab is closed"),
 * this page does not request system notification permission or fake OS push.
 */
import { useSettings } from "../SettingsContext"
import { SettingsGroup, SettingsPageTitle, SettingsRow, SettingsSwitch } from "../ui"
import "./notifications.css"
import { t } from "../../../i18n/index.ts"

function ConditionRow({
  title,
  description,
  checked,
  onSelect,
}: {
  title: string
  description?: string
  checked: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      className={checked ? "settings-notify-radio is-on" : "settings-notify-radio"}
      onClick={onSelect}
    >
      <span className="settings-notify-ring" aria-hidden="true" />
      <span className="settings-notify-copy">
        <span className="settings-notify-title">{title}</span>
        {description ? <span className="settings-notify-desc">{description}</span> : null}
      </span>
    </button>
  )
}

export function NotificationsPage() {
  const { prefs, act } = useSettings()

  const toggleSystemNotify = (checked: boolean) => {
    if (!checked) {
      act.setPref("notifySystem", false)
      return
    }
    if (typeof Notification === "undefined") {
      act.notify(t("This browser doesn’t support system notifications"), "warn")
      return
    }
    if (Notification.permission === "granted") {
      act.setPref("notifySystem", true)
      return
    }
    if (Notification.permission === "denied") {
      act.notify(t("The browser has blocked system notifications. Enable them in site permissions."), "warn")
      return
    }
    void Notification.requestPermission().then((perm) => {
      if (perm === "granted") act.setPref("notifySystem", true)
      else act.notify(t("System notification permission not granted"), "warn")
    })
  }

  return (
    <div className="settings-page settings-notifications" data-settings-page="notifications">
      <SettingsPageTitle title={t("Notifications")} />

      <SettingsGroup label={t("When to remind")} first>
        <SettingsRow title={t("When waiting for your response")}>
          <SettingsSwitch
            label={t("When waiting for your response")}
            checked={prefs.notifyWaiting}
            onChange={(checked) => act.setPref("notifyWaiting", checked)}
          />
        </SettingsRow>
        <SettingsRow title={t("On error")}>
          <SettingsSwitch
            label={t("On error")}
            checked={prefs.notifyError}
            onChange={(checked) => act.setPref("notifyError", checked)}
          />
        </SettingsRow>
        <SettingsRow title={t("When task is complete")}>
          <SettingsSwitch
            label={t("When task is complete")}
            checked={prefs.notifyComplete}
            onChange={(checked) => act.setPref("notifyComplete", checked)}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label={t("Reminder conditions")}>
        <div className="settings-notify-radios" role="radiogroup" aria-label={t("Reminder conditions")}>
          <ConditionRow
            title={t("Only when I’m away from the page")}
            checked={prefs.notifyOnlyWhenAway}
            onSelect={() => act.setPref("notifyOnlyWhenAway", true)}
          />
          <ConditionRow
            title={t("Always remind me")}
            checked={!prefs.notifyOnlyWhenAway}
            onSelect={() => act.setPref("notifyOnlyWhenAway", false)}
          />
        </div>
        <SettingsRow title={t("Notification sound")}>
          <SettingsSwitch label={t("Notification sound")} checked={prefs.notifySound} onChange={(checked) => act.setPref("notifySound", checked)} />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label={t("Method")}>
        <SettingsRow title={t("Current method")}>
          <span className="settings-value">{prefs.notifySystem ? t("In-app reminders + system notifications") : t("In-app reminders")}</span>
        </SettingsRow>
        <SettingsRow title={t("Unread tab badge")}>
          <SettingsSwitch label={t("Unread tab badge")} checked={prefs.notifyBadge} onChange={(checked) => act.setPref("notifyBadge", checked)} />
        </SettingsRow>
        <SettingsRow title={t("System desktop notification")} tooltip={t("Send system notifications through the browser when you leave the page (does not include conversation content)")}>
          <SettingsSwitch label={t("System desktop notification")} checked={prefs.notifySystem} onChange={toggleSystemNotify} />
        </SettingsRow>
      </SettingsGroup>
    </div>
  )
}
