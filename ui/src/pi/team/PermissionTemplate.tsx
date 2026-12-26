import { t } from "@/i18n/index"
import { permissionTemplates } from "./generated/models"

const templates = [
  [permissionTemplates.none, t("No access")],
  [permissionTemplates.reader, t("Read only")],
  [permissionTemplates.contributor, t("Contributor")],
  [permissionTemplates.reviewer, t("Reviewer")],
  [permissionTemplates.full, t("Full access")],
] as const

export function PermissionTemplate({ bits, choose }: { bits: number; choose: (bits: number) => void }) {
  return (
    <label className="pt-field pt-template">
      {t("Permission template")}
      <select value={templates.find(([mask]) => mask === bits)?.[0] ?? "custom"}
        onChange={event => {
          const value = Number(event.target.value)
          if (templates.some(([mask]) => mask === value)) choose(value)
        }}>
        <option value="custom" disabled>{t("Custom")}</option>
        {templates.map(([mask, label]) => <option key={mask} value={mask}>{label}</option>)}
      </select>
    </label>
  )
}
