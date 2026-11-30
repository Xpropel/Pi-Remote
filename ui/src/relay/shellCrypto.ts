/**
 * Pure WebCrypto helpers for end-to-end encrypted interactive PTY shells
 * (zero React dependencies so Node ESM tests can exercise them directly).
 *
 * Wire contract (shared with extension/src/pty-shell.ts):
 *   - `shell_open` args on an encrypted room include `{ enc: 1 }`.
 *   - `shell_open` reply carries `{ enc: 1, bufferEnc }` (bare AES-256-GCM ct
 *     sealed under the room RCK, opened with `decryptCtText`).
 *   - `shell_output` room_event carries `{ type: "shell_output", shellId, enc: 1, ct, seq }`
 *     and MUST be decrypted in strict arrival order per room before reaching xterm.
 *   - `shell_input` args on an encrypted shell carry `{ shellId, enc: 1, ct }`
 *     (sealed with `sealCtText`, NO plaintext `data`).
 */
import { decryptCtText, sealCtText } from "./contentDecrypt.ts"

export interface EncryptedShellOutputEvent extends Record<string, unknown> {
  type: "shell_output"
  enc: 1
  ct: string
  shellId?: unknown
  seq?: unknown
}

export interface ShellOutputDecryptResult {
  event: Record<string, unknown>
  failures: number
  drop: boolean
}

export interface ShellOpenBufferLike {
  enc?: unknown
  buffer?: unknown
  bufferEnc?: unknown
}

/** True when a room_event is an encrypted `shell_output` frame. */
export function isEncryptedShellOutputEvent(event: Record<string, unknown>): event is EncryptedShellOutputEvent {
  return event.type === "shell_output" && event.enc === 1 && typeof event.ct === "string"
}

/**
 * Decrypt an encrypted `shell_output` event under the room RCK.
 * Plaintext `shell_output` or other event types pass through untouched by
 * reference. When an encrypted chunk cannot be opened (missing key or corrupt
 * ciphertext), `drop: true` prevents ciphertext from ever reaching xterm.
 */
export async function decryptShellOutputEvent(
  key: CryptoKey | null,
  event: Record<string, unknown>,
  subtle?: SubtleCrypto,
): Promise<ShellOutputDecryptResult> {
  if (!isEncryptedShellOutputEvent(event)) return { event, failures: 0, drop: false }
  const plain = key ? await decryptCtText(key, event.ct, subtle) : null
  if (plain === null) return { event, failures: 1, drop: true }
  const out: Record<string, unknown> = { ...event, data: plain }
  delete out.enc
  delete out.ct
  return { event: out, failures: 0, drop: false }
}

/**
 * Seal `shell_input` plaintext into the encrypted wire args `{ shellId, enc: 1, ct }`.
 * Returns null if no room key is available or WebCrypto sealing fails -- callers
 * must fail closed and NEVER fall back to plaintext `data`.
 */
export async function sealShellInputArgs(
  key: CryptoKey | null,
  shellId: string,
  data: string,
  subtle?: SubtleCrypto,
): Promise<{ shellId: string; enc: 1; ct: string } | null> {
  if (!key || !shellId) return null
  const ct = await sealCtText(key, data, subtle)
  if (ct === null) return null
  return { shellId, enc: 1, ct }
}

/**
 * Decrypt the initial scrollback buffer carried on a `shell_open` reply.
 * Encrypted replies (`enc === 1`) open `bufferEnc` under the room RCK; an empty
 * `bufferEnc` succeeds with empty text. Plaintext replies return `buffer`.
 */
export async function decryptShellOpenBuffer(
  key: CryptoKey | null,
  res: ShellOpenBufferLike,
  subtle?: SubtleCrypto,
): Promise<{ ok: boolean; text: string }> {
  if (res.enc === 1) {
    if (typeof res.bufferEnc === "string" && res.bufferEnc) {
      if (!key) return { ok: false, text: "" }
      const plain = await decryptCtText(key, res.bufferEnc, subtle)
      return plain !== null ? { ok: true, text: plain } : { ok: false, text: "" }
    }
    return { ok: true, text: "" }
  }
  return { ok: true, text: typeof res.buffer === "string" ? res.buffer : "" }
}

/**
 * Per-room serialized async queue for shell frame decryption / delivery.
 * Guarantees that concurrent WebCrypto decryptions never reorder terminal
 * output chunks or let `shell_exit` overtake preceding `shell_output` frames.
 */
export function createOrderedShellChain() {
  const chains = new Map<string, Promise<void>>()
  return {
    enqueue(roomId: string, task: () => Promise<void> | void): Promise<void> {
      const prev = chains.get(roomId) ?? Promise.resolve()
      const next = prev.then(task, task).then(undefined, () => {})
      chains.set(roomId, next)
      void next.then(() => {
        if (chains.get(roomId) === next) chains.delete(roomId)
      })
      return next
    },
    hasPending(roomId: string): boolean {
      return chains.has(roomId)
    },
    clear(): void {
      chains.clear()
    },
  }
}
