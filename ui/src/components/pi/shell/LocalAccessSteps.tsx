import { t } from "../../../i18n/index.ts"

export function LocalAccessSteps() {
  return (
    <section
      data-local-access-steps=""
      role="status"
      className="flex min-w-0 flex-col gap-2 rounded-[14px] border border-(--cw-divider-soft) bg-(--pi-nested-bg) p-4 text-(length:--cw-text-sm) leading-relaxed text-(--cw-text)"
    >
      <strong>{t("This address works on this computer only.")}</strong>
      <p className="m-0 text-(--cw-text-2)">{t("To add a phone on trusted Wi-Fi, close Pi and stop the relay. Run these commands in the Pi Remote folder.")}</p>
      <code className="block select-all whitespace-pre-wrap break-words rounded-[10px] bg-(--cw-surface) p-3 font-mono text-(length:--cw-text-xs)">
        {"node deploy/attach.cjs --stop\nnpm run personal -- --lan"}
      </code>
      <p className="m-0 text-(--cw-text-2)">{t("Start Pi again, then reopen this panel to scan the new code. LAN access uses unencrypted HTTP.")}</p>
    </section>
  )
}
