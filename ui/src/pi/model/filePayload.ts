/**
 * File viewer model (PaneContainer "File" tab, design §3.4 file-pane, §7.2; G10). Pure functions loaded directly by node --test.
 * get_file response verified against extension code (readFileInRoot in extension/pi-remote-sync.ts):
 *   { name, mimeType, size, encoding: "utf8" | "base64", data, truncated }
 *   - Reads only regular files inside the session cwd; png / jpeg / gif / webp return base64, others UTF-8 text;
 *   - Text over 5 MB returns the first 5 MB (truncated: true); binary, non-UTF-8, and directories return unsupported; images over 5 MB return payload_too_large.
 * Validation matches legacy conversation/FileViewer.tsx normalizeFilePayload (kept here after P7 deletes legacy files):
 * encoding / data are required (else null for malformed payload); invalid size becomes null (unknown) rather than guessed.
 */

import { t } from "../../i18n/index.ts"
export type PiFilePayload = {
  name: string
  mimeType: string
  size: number | null
  encoding: "utf8" | "base64"
  data: string
  truncated: boolean
  /** Relative path resolved by backend suffix lookup (returned only on fallback hit) */
  resolvedPath?: string
}

/** Extension text read limit (FILE_MAX_BYTES): UI shows "first 5 MB only" when truncated */
export const FILE_TEXT_MAX_BYTES = 5 * 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/** get_file response -> typed payload; returns null if malformed */
export function filePayloadOf(value: unknown): PiFilePayload | null {
  if (!isRecord(value) || typeof value.data !== "string") return null
  const encoding = value.encoding === "utf8" || value.encoding === "base64" ? value.encoding : null
  if (!encoding) return null
  const size = typeof value.size === "number" && Number.isFinite(value.size) && value.size >= 0 ? Math.trunc(value.size) : null
  const resolvedPath = typeof value.resolvedPath === "string" && value.resolvedPath.trim() ? value.resolvedPath.trim() : undefined
  return {
    name: typeof value.name === "string" ? value.name : "",
    mimeType: typeof value.mimeType === "string" ? value.mimeType : "",
    size,
    encoding,
    data: value.data,
    truncated: value.truncated === true,
    ...(resolvedPath ? { resolvedPath } : {}),
  }
}

/** Prefer the original file size, even for an excerpt. Older hosts
 * sometimes omit it. Padding and whitespace are not part of the bytes. */
export function filePayloadBytes(file: PiFilePayload) {
  if (file.size != null) return file.size
  if (file.encoding === "utf8") return new TextEncoder().encode(file.data).length
  const characters = file.data.replace(/[=\s]/g, "").length
  return Math.floor(characters * 3 / 4)
}

/** Treat utf8 as text; for base64, only image/* can be previewed and everything else is binary */
export function fileKindOf(file: PiFilePayload): "text" | "image" | "binary" {
  if (file.encoding === "utf8") return "text"
  return /^image\//i.test(file.mimeType) ? "image" : "binary"
}

/** Data URL for images; returns "" for non-images so text is never passed to img */
export function fileImageSrcOf(file: PiFilePayload): string {
  return fileKindOf(file) === "image" ? `data:${file.mimeType};base64,${file.data}` : ""
}

const FILE_ERROR_COPY: Record<string, string> = {
  path_required: t("Select a file first"),
  not_found: t("File not found: check that the path is inside the current session directory"),
  file_not_found: t("File not found: check that the path is inside the current session directory"),
  enoent: t("File not found: check that the path is inside the current session directory"),
  payload_too_large: t("File exceeds the per-read limit; open it on your computer"),
  file_too_large: t("File exceeds the per-read limit; open it on your computer"),
  too_large: t("File exceeds the per-read limit; open it on your computer"),
  cwd_not_allowed: t("This path is outside the current session directory"),
  path_not_allowed: t("This path is outside the current session directory"),
  file_not_allowed: t("This path is outside the current session directory"),
  is_directory: t("This is a directory and cannot be previewed"),
  eisdir: t("This is a directory and cannot be previewed"),
  not_ready: t("The current session has no working directory, so files can't be read"),
  bad_args: t("Invalid file path"),
  unsupported: t("This file can't be previewed: only UTF-8 text and PNG / JPEG / GIF / WebP images are supported"),
  internal: t("Failed to read file; please try again later"),
  unknown_command: t("The Pi extension on your computer doesn't have get_file yet; update the extension and try again"),
  unknown_type: t("The Pi extension on your computer doesn't have get_file yet; update the extension and try again"),
  not_loaded: t("This session hasn't been loaded yet: send a message to load it"),
  no_room: t("Select a session first"),
  room_offline: t("This session has ended, so files on your computer can't be read"),
  device_offline: t("Device is not connected; can't read files"),
  offline: t("Connection lost; reconnect and try reading again"),
  timeout: t("Computer didn't respond; please try again"),
  result_unknown: t("No read result received; please try again"),
  closed: t("Connection closed; reconnect and try reading again"),
  bad_payload: t("The returned file data is incomplete"),
}

/** Server messages for these codes are more specific (permissions / size / path); prefer them when present */
const SPECIFIC = new Set(["unsupported", "payload_too_large", "bad_args", "internal"])

/** Read failure -> single-line copy: mapped code first, then raw error message, then generic fallback */
export function fileErrorTextOf(error: unknown): string {
  const code = isRecord(error) && typeof error.code === "string" ? error.code : ""
  const message = error instanceof Error ? error.message.trim() : isRecord(error) && typeof error.message === "string" ? error.message.trim() : ""
  if (code && SPECIFIC.has(code) && message) return message
  if (code && FILE_ERROR_COPY[code]) return FILE_ERROR_COPY[code]
  return message || t("Failed to read file. Please try again")
}
