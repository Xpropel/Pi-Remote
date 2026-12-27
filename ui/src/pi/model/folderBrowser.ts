/**
 * P9 C (spec §5.5): pure functions for per-device folder picking -- browser state shape, breadcrumbs, known folders (allowlist + recent), search filtering,
 * browse availability and unavailable reasons, list_dirs error code copy. Loaded directly by node --test (relative imports use .ts extensions).
 */
import { DIR_LIST_MAX, baseName, pathKeyOf, underRoots, type Device, type DirEntry, type SessionEntry } from "../../relay/devices.ts"
import { paletteMatches } from "./composerInput.ts"
import { recentFoldersOf } from "./newSession.ts"
import { t } from "../../i18n/index.ts"

export type { DirEntry, DirListResult } from "../../relay/devices.ts"
export { DIR_LIST_MAX }

/** Full UI state of the folder browser (loading / error / empty / truncated). Maintained by component; pure functions describe shape only */
export interface FolderBrowserState {
  /** Current directory (full path); keeps last successful value on error for Retry */
  path: string
  /** Browse root owning the current directory (root returned by attach; used for refresh) */
  root: string
  /** Parent directory; null at root */
  parent: string | null
  entries: DirEntry[]
  nextAfter?: string
  pages?: string[]
  /** More folders may be available. An older host may omit nextAfter. */
  truncated: boolean
  loading: boolean
  /** Normalized localized reason (folderErrorText); omitted = no error */
  error: string | null
  showHidden: boolean
}

/** Empty state (also used as the gallery / server-async fallback) */
export function emptyFolderBrowserState(patch: Partial<FolderBrowserState> = {}): FolderBrowserState {
  return { path: "", root: "", parent: null, entries: [], truncated: false, loading: false, error: null, showHidden: false, ...patch }
}

/** Keep filesystem roots usable. A backslash can be a literal on POSIX. */
function displayPath(value: string, platform?: string | null): string {
  const raw = String(value || "")
  const posix = ["linux", "darwin", "macos", "mac", "osx"].includes(platform?.toLowerCase() ?? "")
  const path = posix ? raw : raw.replace(/\\/g, "/")
  if (/^\/+$/.test(path)) return "/"
  if (!posix && /^[A-Za-z]:\/+$/.test(path)) return path.slice(0, 3)
  return path.replace(/\/+$/, "")
}

/** Breadcrumb: from browse root to current directory, each segment carries full path for jump navigation */
export interface FolderCrumb {
  label: string
  path: string
}

/**
 * Build breadcrumbs (spec §5.5): first segment is `~` (browse root, defaults to device user's home), followed by each directory name.
 * If path is outside root, return root segment only (normally impossible: root returned by list_dirs is always an ancestor).
 */
export function breadcrumbOf(path: string, root: string, platform?: string | null): FolderCrumb[] {
  const want = displayPath(path, platform)
  const base = displayPath(root, platform)
  if (!want) return []
  if (!base) return [{ label: baseName(want) || want, path: want }]
  if (!underRoots([root], path, platform)) return [{ label: "~", path: base }]
  const crumbs: FolderCrumb[] = [{ label: "~", path: base }]
  if (pathKeyOf(path, platform) === pathKeyOf(root, platform)) return crumbs
  const parts = want.slice(base.length).split("/").filter(Boolean)
  let current = base
  for (const part of parts) {
    current = current.endsWith("/") ? current + part : current + "/" + part
    crumbs.push({ label: part, path: current })
  }
  return crumbs
}

/**
 * Submenu folder list (spec §5.1-3): allowlisted directories (Device.projects) plus recently used folders, deduplicated.
 * Order = allowlist first, then recent folders by descending recency ("Recent" group already shown at top level).
 */
export function knownFoldersOf(
  device: Pick<Device, "projects" | "browseRoots" | "platform">,
  sessions: readonly Pick<SessionEntry, "cwd" | "updatedAt">[],
  exclude?: ReadonlySet<string>,
): string[] {
  return folderMenuOf(device, sessions, exclude).knownFolders
}

/** Build both picker sections from one sorted history. */
export function folderMenuOf(
  device: Pick<Device, "projects" | "browseRoots" | "platform">,
  sessions: readonly Pick<SessionEntry, "cwd" | "updatedAt">[],
  exclude?: ReadonlySet<string>,
) {
  // F3: folders proven missing on the device are not offered in the picker.
  const excluded = exclude && exclude.size ? new Set([...exclude].map((path) => pathKeyOf(path, device.platform))) : null
  const out: string[] = []
  const seen = new Set<string>()
  const push = (path: string) => {
    const key = pathKeyOf(path, device.platform)
    if (!key || seen.has(key)) return
    if (excluded && excluded.has(key)) return
    seen.add(key)
    out.push(path)
  }
  for (const path of device.projects || []) push(path)
  const recent = recentFoldersOf(sessions, device, Infinity, exclude)
  for (const path of recent) push(path)
  return { recent: recent.slice(0, 5), knownFolders: out }
}

/** Search filter (D11: filters known folders client-side only, never searches by name on device): substring match on directory name and full path */
export function filterFolders(query: string, list: readonly string[]): string[] {
  const q = query.trim()
  if (!q) return [...list]
  return list.filter((path) => paletteMatches(q, baseName(path), path))
}

/** Three reasons when browsing is unavailable (verbatim from spec §5.1-6) */
export const BROWSE_REASON = {
  offline: t("Device is not connected; connect to browse folders"),
  update: t("The attach window for this device needs updating"),
  disabled: t("Folder browsing is not enabled on this device"),
} as const

/**
 * Whether the device can browse folders plus reason if not (spec §5.1-6).
 * `features` is the capability map added to Device by P9 lane b (fs.browse declared by attach); absent when this lane stands alone,
 * so distinguishing legacy-with vs new-without waits for merge -- when missing, fall back to "empty browse root = browse disabled".
 */
export type BrowseDevice = Pick<Device, "online" | "browseRoots"> & { features?: readonly string[] }

export function browseAccessOf(device: BrowseDevice | null | undefined): { canBrowse: boolean; reason: string | null } {
  if (!device) return { canBrowse: false, reason: BROWSE_REASON.offline }
  if (!device.online) return { canBrowse: false, reason: BROWSE_REASON.offline }
  const features = device.features
  if (features && !features.includes("fs.browse")) return { canBrowse: false, reason: BROWSE_REASON.update }
  if (!(device.browseRoots ?? []).length) return { canBrowse: false, reason: BROWSE_REASON.disabled }
  return { canBrowse: true, reason: null }
}

/** Starting point when browser opens: use currently selected folder if inside a browse root, else let attach pick the first root (default home dir) */
export function initialBrowsePathOf(device: Pick<Device, "browseRoots" | "platform">, folder: string | null | undefined): string | null {
  const target = typeof folder === "string" ? folder.trim() : ""
  if (!target) return null
  return underRoots(device.browseRoots, target, device.platform) ? target : null
}

/** list_dirs protocol error code -> localized text (spec §5.2 copy table); unknown codes use message from device/relay, else fallback */
const FOLDER_ERROR: Record<string, string> = {
  fs_outside_root: t("Outside the allowed browsing area"),
  fs_not_found: t("Folder doesn't exist"),
  fs_not_dir: t("This is not a folder"),
  fs_denied: t("No permission to read this folder"),
  browse_disabled: t("Folder browsing is not enabled on this device"),
  device_update_required: t("The attach window for this device needs updating"),
  device_offline: t("Device is not connected; connect to browse folders"),
}

export function folderErrorText(code?: string | null, message?: string | null): string {
  const known = code ? FOLDER_ERROR[code] : ""
  return known || (message && message.trim()) || t("Failed to read folder")
}

/** Middle truncation (current path at bottom of browser): keeps head and tail with ... in the middle so the final directory name stays visible */
export function middleEllipsis(text: string, max = 56): string {
  const s = String(text || "")
  if (max < 7 || s.length <= max) return s
  const head = Math.ceil((max - 1) * 0.55)
  const tail = max - 1 - head
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`
}
