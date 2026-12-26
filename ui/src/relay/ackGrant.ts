/** A normal delivery can fill an empty slot. Only a rotation naming the
 * current fingerprint can replace a held key. Both peers authenticate
 * that intent with the same AES-GCM additional data. */
export type GrantOptions = { purpose?: "rotation"; supersedes?: string }
export type AckInstallAction = "current" | "noop" | "conflict"

export function isFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{16}$/.test(value)
}

export function grantOptions(input?: { purpose?: unknown; supersedes?: unknown }): GrantOptions | null {
  if (input?.purpose === undefined && input?.supersedes === undefined) return {}
  return input?.purpose === "rotation" && isFingerprint(input.supersedes)
    ? { purpose: "rotation", supersedes: input.supersedes }
    : null
}

export function grantCipher(nonce: Uint8Array, options: GrantOptions): AesGcmParams {
  const params: AesGcmParams = { name: "AES-GCM", iv: nonce as BufferSource }
  if (options.purpose === "rotation") {
    params.additionalData = new TextEncoder().encode("pi-remote-ack-rotation-v1:" + options.supersedes)
  }
  return params
}

export function planAckInstall(current: string | null, incoming: string, options?: GrantOptions): AckInstallAction {
  if (!grantOptions(options) || !isFingerprint(incoming)) return "conflict"
  if (incoming === current) return "noop"
  if (options?.purpose === "rotation") return options.supersedes === current ? "current" : "conflict"
  return current ? "conflict" : "current"
}
