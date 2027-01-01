import { t } from "@/i18n/index"
import { has, rights, type Entry, type Member, type Pending, type Right } from "./api"

export const draftLimitMessage = () =>
  t("Draft limit reached. Your last change was not saved. Shorten the message or clear another draft.")

export function roleLabel(role: Member["role"]) {
  return role === "admin" ? t("Administrator") : t("Member")
}
export function memberStatus(m: Entry) {
  if (!m.active) return t("Disabled")
  if (!m.activated) return m.expires ? t("Invited") : t("Invitation expired")
  return roleLabel(m.role)
}

export const taskNames: Record<Pending["state"], string> = {
  approval: t("Awaiting approval"), queued: t("Queued"), running: t("Running"), failed: t("Failed"),
  missed: t("Missed"), interrupted: t("Interrupted"), rejected: t("Rejected"),
}

export const taskIssues: Record<NonNullable<Pending["issue"]>, string> = {
  cancelled: t("Canceled"), permissions_changed: t("Permissions changed"),
  worker_disconnected: t("The worker disconnected during this request."),
  server_restart: t("The server restarted during this request."),
  response_too_large: t("The reply exceeded the team size limit."),
  invalid_result: t("The worker returned invalid data."),
  provider_proxy: t("The worker’s proxy denied the connection. Check its network policy."),
  provider_connection: t("Check the connection between the worker and the model service."),
  provider_access: t("Check the worker’s model ID and account access."),
  provider_rate_limit: t("The model service is limiting requests. Try again later."),
  provider_quota: t("Check the remaining quota on the worker’s model account."),
  provider_unavailable: t("The model service is temporarily unavailable. Try again later."),
  provider_context: t("The conversation exceeds the model’s context limit. Shorten the message or start a new session."),
  worker_failed: t("The worker could not complete the request."),
  worker_interrupted: t("The worker stopped the request."),
}

export const permissionLabels: Record<Right, string> = {
  view: t("View conversations"), prompt: t("Send messages"), launch: t("Start sessions"),
  files: t("Open shared files"), schedule: t("Schedule messages"), approve: t("Approve requests"), delete: t("Delete sessions"),
}

export function permissionList(bits: number) {
  return (Object.keys(rights) as Right[]).filter(key => has(bits, key)).map(key => permissionLabels[key]).join(" · ") || t("No access")
}
