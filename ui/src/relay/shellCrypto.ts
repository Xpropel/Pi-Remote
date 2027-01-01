/** Input, output and initial scrollback use distinct, authenticated
 *  JSON bodies. The outer coordinates are routing hints until verified. */
import { decryptCtText, sealCtText } from "./contentDecrypt.ts"
import { DATA_LIMITS } from "./data/contract.generated.ts"

export type ShellTicket = { shellId: string; inputId: string }
export type ShellInputPart = ShellTicket & { seq: number }
export type ShellOpenBufferLike = ShellInputPart & { buffer?: string; enc?: 1; bufferEnc?: string }
export type ShellOutputDecryptResult = { event: Record<string, unknown>; failures: number; drop: boolean }
export type EncryptedShellOutputEvent = Record<string, unknown> & {
  type: "shell_output"; enc: 1; ct: string; shellId: string; seq: number
}

export function isShellTicket(value: ShellTicket) {
  return typeof value.shellId === "string" && /^sh_[a-f0-9]{12}$/.test(value.shellId) &&
    typeof value.inputId === "string" && /^[a-f0-9]{32}$/.test(value.inputId)
}

export function isEncryptedShellOutputEvent(event: Record<string, unknown>): event is EncryptedShellOutputEvent {
  return event.type === "shell_output" && event.enc === 1 && typeof event.ct === "string" &&
    typeof event.shellId === "string" && typeof event.seq === "number" && Number.isSafeInteger(event.seq)
}

async function openText(
  key: CryptoKey | null, type: "shell.output" | "shell.buffer", room: string,
  packet: { shellId: string; seq: number; inputId?: string }, ct: unknown, subtle?: SubtleCrypto,
): Promise<string | null> {
  if (!key || !room || typeof ct !== "string" || !ct || ct.length > DATA_LIMITS.shellPacketCtMax) return null
  const text = await decryptCtText(key, ct, subtle)
  if (!text) return null
  try {
    const body = JSON.parse(text)
    if (body?.type !== type || body.room !== room || body.shellId !== packet.shellId ||
        body.seq !== packet.seq || body.inputId !== packet.inputId || typeof body.data !== "string" ||
        Object.keys(body).length !== (type === "shell.buffer" ? 6 : 5)) return null
    return body.data
  } catch {
    return null
  }
}

export async function decryptShellOutputEvent(
  key: CryptoKey | null, room: string, event: Record<string, unknown>, subtle?: SubtleCrypto,
): Promise<ShellOutputDecryptResult> {
  if (event.type !== "shell_output" || (event.enc === undefined && event.ct === undefined)) {
    return { event, failures: 0, drop: false }
  }
  if (isEncryptedShellOutputEvent(event) && event.seq > 0 && event.data === undefined) {
    const data = await openText(key, "shell.output", room, event, event.ct, subtle)
    if (data !== null) {
      return { event: { type: event.type, shellId: event.shellId, seq: event.seq, data }, failures: 0, drop: false }
    }
  }
  return { event, failures: 1, drop: true }
}

export async function sealShellInputArgs(
  key: CryptoKey | null, room: string, part: ShellInputPart, data: string, subtle?: SubtleCrypto,
): Promise<(ShellInputPart & { enc: 1; ct: string }) | null> {
  if (!key || !room || !isShellTicket(part) || !Number.isSafeInteger(part.seq) || part.seq <= 0 ||
      !data || data.length > DATA_LIMITS.shellInputChars) return null
  const coords = { shellId: part.shellId, inputId: part.inputId, seq: part.seq }
  const ct = await sealCtText(key, JSON.stringify({ type: "shell.input", room, ...coords, data }), subtle)
  if (!ct || ct.length > DATA_LIMITS.shellPacketCtMax) return null
  return { ...coords, enc: 1, ct }
}

export async function decryptShellOpenBuffer(
  key: CryptoKey | null, room: string, res: ShellOpenBufferLike, subtle?: SubtleCrypto,
): Promise<{ ok: boolean; text: string }> {
  const failed = { ok: false, text: "" }
  if (!isShellTicket(res) || !Number.isSafeInteger(res.seq) || res.seq < 0) return failed
  if (res.enc === 1) {
    if (res.buffer !== "") return failed
    const text = await openText(key, "shell.buffer", room, res, res.bufferEnc, subtle)
    return text === null ? failed : { ok: true, text }
  }
  return typeof res.buffer === "string" && !res.bufferEnc ? { ok: true, text: res.buffer } : failed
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
