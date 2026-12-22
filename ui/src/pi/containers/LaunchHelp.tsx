import { useState } from "react"
import { piCopyText } from "@/components/pi/conversation/clipboard"
import { t } from "@/i18n/index"
import { tmuxCommand } from "@/relay/devices"

export function LaunchHelp({ session }: { session?: string }) {
  const command = tmuxCommand(session)
  const [copied, setCopied] = useState<boolean | null>(null)
  if (!command) return null
  return (
    <div role="status" data-pi-launch-help className="mx-1 my-1 min-w-0 rounded-lg border border-(--cw-divider-soft) px-3 py-2 text-left text-(length:--cw-text-sm) leading-5 text-(--cw-text)">
      {t("Pi may need your input. On the computer, open a terminal outside tmux and run this command. Review any project trust prompt there.")}
      <div className="mt-1 flex flex-wrap items-center gap-x-3">
        <code dir="ltr" className="min-w-0 flex-1 select-all text-xs [overflow-wrap:anywhere]">{command}</code>
        <button type="button" className="min-h-9 shrink-0 cursor-pointer underline underline-offset-2" onClick={() => {
          void piCopyText(command).then(setCopied).catch(() => setCopied(false))
        }}>
          {copied ? t("Copied") : t("Copy")}
        </button>
      </div>
      {copied === false && <div>{t("Select the command and copy it manually.")}</div>}
    </div>
  )
}
