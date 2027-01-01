import { hasTeamCredential, parseRelayInput } from "./relayEndpoint.ts"

export function addressKey(raw: string): string {
  const parsed = parseRelayInput(raw)
  return "error" in parsed ? "" : parsed.wsUrl
}

/** A bare opaque token can look like a host name to URL(). Never display
 * a pasted token or a malformed join link in the plain-text server box. */
export function looksLikeViewerToken(text: string): boolean {
  return /^[A-Za-z0-9_+=-]{16,}$/.test(text.trim())
}

export interface RelayLoginFields {
  address: string
  token: string
  error: string
  /** One-time code held by this form only. Never serialize it with the address. */
  pairCode?: string
}

export function changeRelayAddress(previous: string, token: string, next: string): RelayLoginFields {
  const parsed = parseRelayInput(next)
  const secret = hasTeamCredential(next) || /[?#@]/.test(next) || /^pi-remote:/i.test(next.trim())
  if ("error" in parsed) {
    return { address: secret ? "" : next, token: "", error: secret ? parsed.error : "" }
  }
  if (parsed.pairCode) {
    // Even on the same endpoint a pairing link must not submit a token
    // that was already in the editor for an unrelated login.
    return { address: parsed.wsUrl, token: parsed.token || "", error: "", pairCode: parsed.pairCode }
  }
  return {
    address: secret ? parsed.wsUrl : next,
    token: parsed.token || (parsed.wsUrl === addressKey(previous) ? token : ""),
    error: "",
  }
}
