import type { HostDiag } from "./hostDiag.ts"

// A file or clipboard summary may leave this computer. Whitelist the values
// as well as the field names. Unknown text, names, paths, IDs and log records
// belong only in the local diagnostic view.
const errorCodes = new Set([
  "auth_failed", "auth_timeout", "bad_json", "bad_args", "binary_not_allowed", "payload_too_large",
  "rate_limited", "unknown_type", "unknown_command", "unsupported", "no_room", "room_full", "room_offline",
  "session_switched", "busy", "compacting", "no_model", "not_ready", "queue_timeout", "queue_locked",
  "queue_conflict", "dialog_claimed", "dialog_gone", "timeout", "not_found", "no_device", "device_offline",
  "device_no_active_session", "session_not_found", "cwd_not_allowed", "spawn_failed", "harness_busy",
  "pair_invalid", "pair_expired", "device_revoked", "device_mismatch", "offline", "result_unknown",
  "session_running", "session_outside_root", "device_update_required", "fs_outside_root", "fs_not_found",
  "fs_not_dir", "fs_denied", "browse_disabled", "crypto_required", "key_mismatch", "internal", "server_error",
  "admin_required", "closed", "not_loaded",
])
const platforms = new Set(["linux", "win32", "windows", "macos", "darwin", "android", "ios", "freebsd"])
const architectures = new Set(["arm64", "aarch64", "x64", "x86", "ia32", "arm", "ppc64", "riscv64", "s390x"])
const tapStates = new Set(["off", "ok", "failed"])

export function diagnosticVersion(value: unknown): string {
  return typeof value === "string" ? /^v?\d{1,5}(?:\.\d{1,5}){0,3}(?=$|[-+ ])/.exec(value.trim())?.[0] || "" : ""
}

export function diagnosticPlatform(value: string): string {
  return platforms.has(value) ? value : "unknown"
}

export function shareableHostDiag(input: HostDiag, alias = ""): HostDiag {
  return {
    piVersion: diagnosticVersion(input.piVersion),
    nodeVersion: diagnosticVersion(input.nodeVersion),
    extensionVersion: diagnosticVersion(input.extensionVersion),
    platform: diagnosticPlatform(input.platform),
    arch: architectures.has(input.arch) ? input.arch : "",
    attach: { active: input.attach.active, deviceId: alias, expiresAt: null },
    tap: input.tap ? {
      state: tapStates.has(input.tap.state) ? input.tap.state : "unknown",
      captures: input.tap.captures, missed: input.tap.missed, open: input.tap.open,
    } : null,
    recentErrors: input.recentErrors.map(e => ({
      at: null,
      code: errorCodes.has(e.code) ? e.code : "other",
      message: "[redacted]",
    })),
    logTail: input.logTail ? "[redacted]" : "",
  }
}
