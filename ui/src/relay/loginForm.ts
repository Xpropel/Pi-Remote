import { hasTeamCredential, parseRelayInput } from "./relayEndpoint.ts"
import { t } from "../i18n/index.ts"

export function addressKey(raw: string): string {
  const parsed = parseRelayInput(raw)
  return "error" in parsed ? "" : parsed.wsUrl
}

/** A bare opaque token can look like a host name to URL(). Never display
 * a pasted token or a malformed join link in the plain-text server box. */
export function looksLikeViewerToken(text: string): boolean {
  return /^[A-Za-z0-9_+=-]{16,}$/.test(text.trim())
}

export function changeRelayAddress(previous: string, token: string, next: string) {
  const parsed = parseRelayInput(next)
  const secret = hasTeamCredential(next) || /[?#@]/.test(next) || /^pi-remote:/i.test(next.trim())
  if ("error" in parsed) {
    return { address: secret ? "" : next, token: "", error: secret ? parsed.error : "" }
  }
  if (parsed.pairCode && !parsed.token) {
    return {
      address: parsed.wsUrl, token: "",
      error: t("This link pairs a computer. Open it in your browser to approve the device."),
    }
  }
  return {
    address: secret ? parsed.wsUrl : next,
    token: parsed.token || (parsed.wsUrl === addressKey(previous) ? token : ""),
    error: "",
  }
}
