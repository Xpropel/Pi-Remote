import { t } from "@/i18n"

export function ControllerTokenOption({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <div className="my-2 min-w-0 text-(length:--cw-text-sm)">
      <label className="flex min-h-11 cursor-pointer items-center gap-2">
        <input type="checkbox" checked={checked} onChange={event => onChange(event.currentTarget.checked)} />
        {t("Include viewer token in the app link")}
      </label>
      {checked && <p className="mt-0 mb-2 text-(length:--cw-text-xs) text-(--cw-pi-text-secondary)" role="status">
        {t("Anyone with this link or QR code can connect as a viewer.")}
      </p>}
    </div>
  )
}
