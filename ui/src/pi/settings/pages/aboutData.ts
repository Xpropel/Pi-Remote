/**
 * Settings > About · Diagnostics export and update check (pure functions; no React / DOM, loadable by node --test).
 *
 * Boundaries:
 *   - Diagnostics file includes only allowlisted fields: app / relay / device / host diag; never includes viewer token,
 *     admin token, device token, device project paths / browse roots, or session body text;
 *   - Export stable codes and counters only. Never rewrite a serialized JSON string with a text filter.
 *   - Update check uses GitHub Releases list API (api.github.com supports CORS): when the repo has no releases,
 *     list returns 200 + [] instead of triggering an expected browser network error on 404 like releases/latest;
 *     CSP / network / timeout / 404 all convert to readable copy instead of pretending "Up to date".
 */
import { normalizeHostDiag, type HostDiag } from "../../model/hostDiag.ts"
import { diagnosticVersion, diagnosticPlatform, shareableHostDiag } from "../../model/diagnosticSummary.ts"
import type { Device } from "../../../relay/devices.ts"
import { t, tpl } from "../../../i18n/index.ts"

/**
 * Repository Releases list API (reverse chronological by creation time).
 * Uses list instead of `releases/latest`: the latter returns 404 when no releases exist yet, forcing the browser
 * to log a network error to console (unsuppressable from JS); list returns 200 + [] in the same case.
 * per_page=10: enough to skip prereleases / drafts to find the first stable release without fetching everything.
 */
export const GITHUB_RELEASES_API =
  "https://api.github.com/repos/Xpropel/Pi-Remote/releases?per_page=10"

export interface OpenSourceLicense {
  readonly name: string
  readonly license: string
}

export const OPEN_SOURCE_LICENSES: readonly OpenSourceLicense[] = [
  { name: "React", license: "MIT" },
  { name: "Vite", license: "MIT" },
  { name: "Tailwind CSS", license: "MIT" },
  { name: "lucide-react", license: "ISC" },
  { name: "marked", license: "MIT" },
  { name: "react-markdown", license: "MIT" },
  { name: "shiki", license: "MIT" },
  { name: "@xterm/xterm", license: "MIT" },
] as const

export type UpdateCheckStatus = "newer" | "latest" | "none" | "error"

export interface UpdateCheckResult {
  status: UpdateCheckStatus
  /** One-line copy placed directly into "Check for updates" row / notice. */
  text: string
  /** Version string on GitHub (v prefix stripped); null if none. */
  version: string | null
}

/* ------------------------------------------------------------------ */
/* Version comparison                                                  */
/* ------------------------------------------------------------------ */

/** Parse x.y.z (optional v prefix and -pre/+build suffix); returns null if invalid. */
export function versionPartsOf(value: string | null | undefined): [number, number, number] | null {
  if (typeof value !== "string") return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/i.exec(value.trim())
  if (!match) return null
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number]
  return parts.every((part) => Number.isFinite(part) && part >= 0) ? parts : null
}

/** Semver core version comparison; returns null if either side is invalid (page displays "Unrecognized version"). */
export function compareVersions(left: string, right: string): -1 | 0 | 1 | null {
  const a = versionPartsOf(left)
  const b = versionPartsOf(right)
  if (!a || !b) return null
  for (let index = 0; index < 3; index += 1) {
    if (a[index] > b[index]) return 1
    if (a[index] < b[index]) return -1
  }
  return 0
}

/* ------------------------------------------------------------------ */
/* Update check                                                        */
/* ------------------------------------------------------------------ */

interface ReleasePayload {
  tag_name?: unknown
  name?: unknown
  html_url?: unknown
  draft?: unknown
  prerelease?: unknown
}

function isRelease(value: unknown): value is ReleasePayload {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/** List -> stable releases (skip draft / prerelease); malformed shapes treated as empty list without throwing. */
function publishedReleasesOf(payload: unknown): ReleasePayload[] {
  if (!Array.isArray(payload)) return []
  return payload.filter((item) => isRelease(item) && item.draft !== true && item.prerelease !== true)
}

function tagOf(payload: ReleasePayload): string {
  const tag = typeof payload.tag_name === "string" ? payload.tag_name.trim() : ""
  if (tag) return tag
  const name = typeof payload.name === "string" ? payload.name.trim() : ""
  // Some repos write release names like "Pi-Remote v4.1.0"; extract a version-like token only.
  const match = /v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/i.exec(name)
  return match ? match[0] : ""
}

export interface UpdateCheckOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/**
 * Fetch GitHub Releases list, take the first stable release, and compare against current version.
 * No DOM dependency; tests inject fetchImpl. All failures yield status=error so network errors are never misreported as "Up to date".
 * When no stable release exists, status=none (list 200 + []), avoiding /releases/latest 404.
 */
export async function checkLatestRelease(
  currentVersion: string,
  options: UpdateCheckOptions = {},
): Promise<UpdateCheckResult> {
  const fetchImpl =
    options.fetchImpl ?? (typeof fetch === "function" ? fetch.bind(globalThis) : null)
  if (!fetchImpl) {
    return { status: "error", text: t("Unable to check for updates in this environment (fetch unavailable)"), version: null }
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(0, options.timeoutMs ?? 0) : 8000
  const controller = typeof AbortController === "function" ? new AbortController() : null
  const timer =
    controller && timeoutMs > 0
      ? setTimeout(() => controller.abort(), timeoutMs)
      : null
  try {
    const response = await fetchImpl(GITHUB_RELEASES_API, {
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store",
      signal: controller?.signal,
    })
    if (response.status === 404) {
      // Private / renamed / deleted repos also return 404 anonymously; cannot assert "no releases".
      return {
        status: "error",
        text: t("Update check failed (couldn't read GitHub release information; the repository may not be public or may not have any releases)"),
        version: null,
      }
    }
    if (!response.ok) {
      return { status: "error", text: tpl`Update check failed (GitHub returned ${response.status})`, version: null }
    }
    const payload = (await response.json()) as unknown
    if (!Array.isArray(payload)) {
      return { status: "error", text: t("Update check failed (unrecognized GitHub release list format)"), version: null }
    }
    const release = publishedReleasesOf(payload)[0]
    if (!release) return { status: "none", text: t("No releases on GitHub yet"), version: null }
    const tag = tagOf(release)
    if (!tag) return { status: "error", text: t("Update check failed (couldn't recognize release version)"), version: null }
    const latest = tag.replace(/^v/i, "")
    const compared = compareVersions(latest, currentVersion)
    if (compared === null) {
      return { status: "error", text: tpl`Update check failed (couldn't compare versions: ${tag})`, version: latest }
    }
    if (compared > 0) return { status: "newer", text: tpl`New version ${tag} available (current: ${currentVersion})`, version: latest }
    return { status: "latest", text: tpl`You're up to date (${currentVersion})`, version: latest }
  } catch (error) {
    const aborted = !!error && typeof error === "object" && "name" in error && (error as { name?: unknown }).name === "AbortError"
    return {
      status: "error",
      text: aborted
        ? t("Update check timed out (the network or CSP may be blocking api.github.com)")
        : t("Update check failed (the network or CSP may be blocking api.github.com)"),
      version: null,
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/* ------------------------------------------------------------------ */
/* Diagnostics export                                                  */
/* ------------------------------------------------------------------ */

export function formatRelayVersionText(
  healthVersion: string | null | undefined,
  serverProto: number | null | undefined,
): string {
  const ver = clean(healthVersion, 40)
  const proto = finiteOrNull(serverProto)
  if (ver && proto != null) return `${ver} (proto v${proto})`
  if (ver) return ver
  if (proto != null) return `proto v${proto}`
  return "—"
}

export async function fetchRelayHealthVersion(
  fetchImpl: typeof fetch | undefined = typeof fetch === "function" ? fetch : undefined,
  baseUrl?: string,
): Promise<{ version: string | null; proto: number | null } | null> {
  if (!fetchImpl) return null
  try {
    const cleanBase = typeof baseUrl === "string" ? baseUrl.trim().replace(/\/+$/, "") : ""
    const res = await fetchImpl(cleanBase ? `${cleanBase}/healthz` : "/healthz", { cache: "no-store" })
    if (!res.ok) return null
    const data = (await res.json()) as { ok?: unknown; version?: unknown; proto?: unknown } | null
    if (!data || typeof data !== "object") return null
    const version = clean(data.version, 40)
    const proto = finiteOrNull(data.proto)
    if (!version && proto == null) return null
    return { version, proto }
  } catch {
    return null
  }
}

export interface DiagnosticsRelay {
  serverName: string | null
  serverProto: number | null
  relayVersion?: string | null
  clientVersion: string
  browserOnline: boolean
  authed: boolean
  deviceMode: boolean
}

export interface DiagnosticsInput {
  hostDiag: HostDiag | null
  relay: DiagnosticsRelay
  devices: readonly Device[]
  selectedDeviceId: string | null
  appVersion: string
  now?: number
}

export interface DiagnosticsFile {
  fileName: string
  mime: string
  text: string
}

function clean(value: unknown, max = 200): string {
  if (typeof value !== "string") return ""
  let out = ""
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code >= 0x20 && code !== 0x7f) out += char
  }
  return out.trim().slice(0, max)
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null
}

/** Aliases are local to this export. Keep the relationship between the
 * selected computer and its status without disclosing its name or ID. */
function safeDevice(device: Device, index: number): Record<string, string | number | boolean | null> {
  return {
    id: "device-" + (index + 1),
    name: "Device " + (index + 1),
    platform: diagnosticPlatform(device.platform),
    online: device.online === true,
    paired: device.paired === true,
    auth: device.auth === "token" || device.auth === "key" || device.auth === "legacy" ? device.auth : null,
    lastAttachAt: null,
    firstSeenAt: null,
    windowExpiresAt: null,
    latencyMs: finiteOrNull(device.latencyMs),
  }
}

/** YYYYMMDD-HHmmss (local timezone; used for filename only). */
function stampOf(now: number): string {
  const date = new Date(now)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * "Export diagnostics" bundle: host diag + relay info + device roster + version.
 * Invoked only on user click; generated JSON downloads locally without logging or uploading.
 */
export function buildDiagnosticsExport(input: DiagnosticsInput): DiagnosticsFile {
  const now = typeof input.now === "number" && Number.isFinite(new Date(input.now).getTime()) ? input.now : Date.now()
  const index = input.devices.findIndex(device => device.id === input.selectedDeviceId)
  const selectedDeviceId = index < 0 ? "" : "device-" + (index + 1)
  const source = normalizeHostDiag(input.hostDiag)
  const diag = source ? shareableHostDiag(source, selectedDeviceId) : null
  const payload = {
    app: "Pi-Remote",
    format: "pi-remote-diagnostics.v1",
    exportedAt: new Date(now).toISOString(),
    appVersion: diagnosticVersion(input.appVersion),
    privacy: "summary",
    relay: {
      serverName: "",
      serverProto: finiteOrNull(input.relay.serverProto),
      relayVersion: diagnosticVersion(input.relay.relayVersion),
      clientVersion: diagnosticVersion(input.relay.clientVersion),
      browserOnline: input.relay.browserOnline === true,
      authed: input.relay.authed === true,
      deviceMode: input.relay.deviceMode === true,
    },
    selectedDeviceId,
    devices: input.devices.map(safeDevice),
    hostDiag: diag,
    hostDiagUnavailable: diag === null,
  }
  const text = JSON.stringify(payload, null, 2)
  return {
    fileName: `pi-remote-diagnostics-${stampOf(now)}.json`,
    mime: "application/json",
    text,
  }
}
