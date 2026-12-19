/**
 * P11 identity-row "relay server name" display rules (frozen arch, pure functions, loaded directly by node --test).
 *
 * Source priority: optional serverName from relay config (auth_result/healthz additive) -> window.location.hostname.
 * Rule: identity slot shows the relay server, not a username/account/email; fall back to hostname (without port) honestly when empty.
 */
import { t } from "../../i18n/index.ts"
export const SERVER_NAME_FALLBACK = t("Local relay")

function stripControl(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim()
}

/** Strip port from hostname (`example.com:7002` -> `example.com`); preserve bracketless IPv6 and bare IPs. */
export function hostnameOnlyOf(hostname: string | undefined | null): string {
  const value = stripControl(String(hostname || ""))
  if (!value) return ""
  // [::1]:7002 / [::1] / example.com:7002
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(value)
  if (bracket) return bracket[1]
  const host = value.replace(/:\d+$/, "")
  return host || value
}

/** Display name for identity row: non-empty serverName (<= 64), else hostname without port, else fallback. Never returns user identity. */
export function serverDisplayName(serverName: string | undefined | null, hostname: string | undefined | null): string {
  const configured = stripControl(String(serverName || "")).slice(0, 64)
  if (configured) return configured
  return hostnameOnlyOf(hostname) || SERVER_NAME_FALLBACK
}

/** Tooltip for identity row: prefer full relay URL (may include scheme/port, never token); else display name. */
export function serverTooltipOf(serverName: string | undefined | null, hostname: string | undefined | null, serverUrl?: string | null): string {
  const url = stripControl(String(serverUrl || ""))
  if (url) return url
  return serverDisplayName(serverName, hostname)
}
