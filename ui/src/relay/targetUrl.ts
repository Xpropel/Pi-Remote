import { resolveRelayWsUrl } from "./relayEndpoint.ts"

/** Relay URL: custom multi-server config > build-time VITE_RELAY_URL > same-origin > local fallback. Ignores URL query overrides to avoid leaking viewer tokens. */
export function wsUrl(active?: string): string {
  const env = (import.meta as { env?: { VITE_RELAY_URL?: unknown } }).env?.VITE_RELAY_URL
  const envStr = env ? String(env) : ""
  const loc = typeof location !== "undefined" ? { host: location.host, protocol: location.protocol } : null
  // A different tab can change the saved server. A reconnect must stay
  // on the endpoint chosen by this tab, with its own credentials and drafts.
  return active === undefined ? resolveRelayWsUrl(envStr, loc) : active || resolveRelayWsUrl(envStr, loc, null)
}
