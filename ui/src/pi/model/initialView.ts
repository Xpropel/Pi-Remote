export const DEVICE_HUB_PICKED_KEY = "pi_remote_hub_picked"

/** Whether the URL query contains a deep link (non-empty ?session= or ?device=). */
export function hasHubDeepLink(search: string): boolean {
  const raw = search.startsWith("?") ? search.slice(1) : search
  if (!raw) return false
  const params = new URLSearchParams(raw)
  const session = (params.get("session") ?? "").trim()
  const device = (params.get("device") ?? "").trim()
  return Boolean(session || device)
}

/** Auto-opens DeviceHub only in product mode, non-static stage, authenticated, no deep link, and either startView="hub" or no device picked yet in this tab. */
export function shouldAutoOpenDeviceHub(input: {
  isProduct: boolean
  isStatic: boolean
  token: string
  search: string
  hubPicked: boolean
  startView?: string
}): boolean {
  if (!(input.isProduct && !input.isStatic && input.token.trim().length > 0 && !hasHubDeepLink(input.search))) {
    return false
  }
  if (input.hubPicked) return false
  if (input.startView === "last" || input.startView === "list") return false
  return true
}

export function readDeviceHubPicked(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    return storage?.getItem(DEVICE_HUB_PICKED_KEY) === "1"
  } catch {
    return false
  }
}

export function writeDeviceHubPicked(picked: boolean, storage?: Pick<Storage, "setItem" | "removeItem"> | null): void {
  try {
    if (!storage) return
    if (picked) storage.setItem(DEVICE_HUB_PICKED_KEY, "1")
    else storage.removeItem(DEVICE_HUB_PICKED_KEY)
  } catch {
    // Ignore private mode or restricted storage
  }
}
