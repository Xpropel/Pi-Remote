/**
 * Browser sign-in. The active server is a preference shared by tabs. It must
 * never be used to determine which server authenticated an in-flight socket.
 * The remembered credentials and their endpoint are one storage write.
 */
import { ADMIN_TOKEN_STORAGE_KEY } from "./devices.ts"
import { newCid } from "./protocol.ts"
import {
  RELAY_ACTIVE_URL_KEY,
  hasTeamCredential, forgetServerToken, loadSavedServers, readActiveRelayUrl, saveServerProfile, writeActiveRelayUrl,
  type StorageLike,
} from "./relayEndpoint.ts"

export const LOGIN_KEY = "pi_remote_login_v2"
export const SIGN_OUT_KEY = "pi_remote_sign_out_v2"
const LEGACY_VIEWER_KEY = "pi_remote_viewer_token"

interface LoginRecord {
  id: string
  url: string
  viewer?: string
}

function read(storage: StorageLike | null, key: string): string {
  try { return storage?.getItem(key) || "" } catch { return "" }
}

function remove(storage: StorageLike | null, key: string) {
  try { storage?.removeItem(key) } catch {
    // Restricted storage may allow replacing a value but not removing it.
    try { storage?.setItem(key, "") } catch { /* storage is unavailable */ }
  }
}

function parseRecord(raw: string): LoginRecord | null {
  try {
    const rec = JSON.parse(raw)
    if (!rec || typeof rec.url !== "string" || !rec.url || typeof rec.id !== "string" || !rec.id) return null
    if (rec.viewer !== undefined && typeof rec.viewer !== "string") return null
    return { id: rec.id, url: rec.url, ...(rec.viewer && { viewer: rec.viewer }) }
  } catch { return null }
}

/** Remove only the obsolete administrator field. Preserve the viewer's
 * actual login, remembered endpoint and any other local metadata. If
 * storage is read-only the in-memory parser still ignores that field. */
function retireSavedAdmin(storage: StorageLike | null) {
  if (!storage) return
  remove(storage, ADMIN_TOKEN_STORAGE_KEY)
  try {
    const raw = storage.getItem(LOGIN_KEY)
    if (!raw || !parseRecord(raw)) return
    const record = JSON.parse(raw)
    if (!Object.hasOwn(record, "admin")) return
    delete record.admin
    if (storage.getItem(LOGIN_KEY) === raw) storage.setItem(LOGIN_KEY, JSON.stringify(record))
  } catch { /* restricted storage */ }
}

/** One instance per tab. The selected URL only changes at an explicit sign-in. */
export class LoginSession {
  private storage: StorageLike | null
  private record: LoginRecord
  private temporaryAdmin = ""
  private legacy = false
  private entryChecked = false
  private pending = false
  readonly legacyIdentityUrl: string
  custom: string

  constructor(storage: StorageLike | null, defaultUrl: string, landing?: { url: string; join: boolean }) {
    this.storage = storage
    retireSavedAdmin(storage)
    const active = readActiveRelayUrl(storage)
    const oldToken = read(storage, LEGACY_VIEWER_KEY)
    const oldMatch = active && oldToken && loadSavedServers(storage).some(p => p.url === active && p.token === oldToken)
    // Do not let a newly scanned destination claim the old identity.
    this.legacyIdentityUrl = oldMatch ? active : defaultUrl
    this.custom = landing ? (landing.url === defaultUrl ? "" : landing.url) : active
    const url = this.custom || defaultUrl
    this.record = { id: newCid(), url }
    // A QR login always starts clean. A pair link can use a prior sign-in
    // only if the page that supplied the link owns that exact login.
    if (!url || landing?.join || (active || defaultUrl) !== url) return
    if (!active && read(storage, RELAY_ACTIVE_URL_KEY)) return
    const raw = read(storage, LOGIN_KEY)
    if (raw) {
      const saved = parseRecord(raw)
      const ended = parseRecord(read(storage, SIGN_OUT_KEY))
      if (saved?.url === url && saved.viewer && ended?.id !== saved.id) this.record = saved
      return
    }
    const viewer = oldToken
    if (!viewer) return
    // Older builds used separate active URL and token keys. Refuse ambiguous
    // combinations, including an interrupted switch or a corrupt profile.
    const profiles = loadSavedServers(storage)
    if (active && !profiles.some(p => p.url === url && p.token === viewer)) return
    if (!active && profiles.some(p => p.url !== url && p.token === viewer)) return
    this.record = { id: newCid(), url, viewer }
    this.legacy = this.pending = true
  }

  /** Only an explicit fresh submission needs validation before key login.
   * An established key can reconnect when the server rotates viewer tokens. */
  get fresh() { return this.pending && !this.legacy }
  get needsEntryCheck() { return this.fresh && !this.entryChecked }
  get verifiedEntry() { return this.pending && this.entryChecked }
  confirmEntry() { this.entryChecked = true }

  get id() { return this.record.id }
  get viewer() { return this.record.viewer && !hasTeamCredential(this.record.viewer) ? this.record.viewer : "" }
  get admin() { return this.temporaryAdmin }
  get url() { return this.record.url }

  private ownsLogin(): boolean {
    const raw = read(this.storage, LOGIN_KEY)
    if (this.legacy) {
      return !raw && this.custom === readActiveRelayUrl(this.storage) && this.viewer === read(this.storage, LEGACY_VIEWER_KEY)
    }
    const saved = parseRecord(raw)
    return saved?.id === this.record.id && saved.url === this.url
  }

  private write(record: LoginRecord) {
    try { this.storage?.setItem(LOGIN_KEY, JSON.stringify(record)) } catch { /* remain signed in in memory */ }
  }

  private retireLegacy() {
    remove(this.storage, LEGACY_VIEWER_KEY)
    remove(this.storage, ADMIN_TOKEN_STORAGE_KEY)
    this.legacy = false
  }

  /** Start a new sign-in with a credential-free marker, never the input value. */
  begin(custom: string, url: string) {
    this.temporaryAdmin = ""
    this.custom = custom
    this.record = { id: newCid(), url }
    this.pending = true
    this.entryChecked = false
    this.retireLegacy()
    // If the replacement write fails, don't resurrect the previous sign-in.
    remove(this.storage, LOGIN_KEY)
    this.write(this.record)
    writeActiveRelayUrl(custom, this.storage)
  }

  /** Only a successful token handshake can persist a newly entered token. */
  accept(url: string, token: string, name?: string) {
    if (!url || url !== this.url || !token || !this.pending || hasTeamCredential(token)) return
    this.pending = false
    if (!this.ownsLogin() || readActiveRelayUrl(this.storage) !== this.custom) return
    this.record = { ...this.record, viewer: token }
    this.write(this.record)
    if (this.legacy) this.retireLegacy()
    if (this.custom) return saveServerProfile({ url, name, token }, this.storage)
  }

  setAdmin(secret: string) {
    if (hasTeamCredential(secret)) return
    this.temporaryAdmin = secret.trim()
  }

  /** A stale tab may forget its own profile, never another tab's login. */
  forget(token: string, explicit: boolean) {
    if (this.ownsLogin()) {
      this.retireLegacy()
      remove(this.storage, LOGIN_KEY)
    }
    if (explicit && token) {
      try {
        this.storage?.setItem(SIGN_OUT_KEY, JSON.stringify({ id: this.record.id, url: this.url }))
      } catch { /* other tabs may have no storage access */ }
    }
    const profiles = forgetServerToken(this.url, token, this.storage)
    this.detach()
    return profiles
  }

  signedOutElsewhere(raw: string | null): boolean {
    const mark = parseRecord(raw || "")
    return !!mark && mark.url === this.url && mark.id === this.record.id
  }

  detach() {
    this.temporaryAdmin = ""
    this.entryChecked = this.pending = this.legacy = false
    this.record = { id: newCid(), url: this.url }
  }
}
