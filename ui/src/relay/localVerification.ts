// A running local relay can lose its port to another program. Remember
// support only after a successful login on this exact loopback endpoint.
// A failed check never sends the saved token to the replacement listener.
type Store = { get(k: string): string | null; set(k: string, v: string): boolean }
const known = new Set<string>()
const STORE = "pi_remote_local_verification"

function endpoint(raw: string): string {
  try {
    const url = new URL(raw)
    if (!/^wss?:$/.test(url.protocol) || !["127.0.0.1", "localhost"].includes(url.hostname)) return ""
    return url.origin + url.pathname
  } catch { return "" }
}

function remembered(store: Store): string[] {
  const saved = store.get(STORE) || ""
  if (!saved.startsWith("[")) return saved ? [saved] : []
  try {
    const list = JSON.parse(saved)
    if (Array.isArray(list)) return list.filter(value => typeof value === "string" && endpoint(value) === value).slice(0, 12)
  } catch { /* ignore invalid preferences */ }
  return []
}

export function rememberLocalRelay(raw: string, store: Store): void {
  const key = endpoint(raw)
  if (!key || !globalThis.crypto?.subtle) return
  known.add(key)
  if (known.size > 12) known.delete(known.keys().next().value ?? "")
  store.set(STORE, JSON.stringify([key, ...remembered(store).filter(url => url !== key)].slice(0, 12)))
}

export function localViewerCheck(raw: string, store: Store) {
  const key = endpoint(raw)
  if (!key || (!known.has(key) && !remembered(store).includes(key))) return null
  const url = new URL(raw)
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(20)), b => b.toString(16).padStart(2, "0")).join("")
  url.searchParams.set("pi_check", nonce)
  return {
    url: url.href,
    async verify(frame: Record<string, unknown>, token: string) {
      if (!token || frame?.type !== "local_ready" || typeof frame.proof !== "string" || !/^[a-f0-9]{64}$/.test(frame.proof)) return false
      try {
        const bytes = new TextEncoder()
        const secret = await crypto.subtle.importKey("raw", bytes.encode(token.trim()), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
        const signature = Uint8Array.from(frame.proof.match(/../g)!, hex => parseInt(hex, 16))
        return await crypto.subtle.verify("HMAC", secret, signature, bytes.encode("pi-remote/ws/v1/viewer/" + nonce))
      } catch { return false }
    },
  }
}
