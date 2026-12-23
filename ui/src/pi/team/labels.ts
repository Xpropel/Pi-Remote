import { t } from "@/i18n/index"
import type { Member, Pending } from "./api"

export function roleLabel(role: Member["role"]) {
  return role === "admin" ? t("Administrator") : t("Member")
}

export const taskNames: Record<Pending["state"], string> = {
  approval: t("Awaiting approval"), queued: t("Queued"), running: t("Running"), failed: t("Failed"),
  missed: t("Missed"), interrupted: t("Interrupted"), rejected: t("Rejected"),
}
