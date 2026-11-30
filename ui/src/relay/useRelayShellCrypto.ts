/**
 * React hook + re-exports for end-to-end encrypted interactive PTY shells.
 */
import { useCallback } from "react"
import { decryptCtText, sealCtText } from "./contentDecrypt.ts"

export {
  createOrderedShellChain,
  decryptShellOpenBuffer,
  decryptShellOutputEvent,
  isEncryptedShellOutputEvent,
  sealShellInputArgs,
  type EncryptedShellOutputEvent,
  type ShellOpenBufferLike,
  type ShellOutputDecryptResult,
} from "./shellCrypto.ts"

/**
 * React hook exposing room-keyed shell encryption/decryption helpers on `Relay`.
 * Uses the room's already-unwrapped non-extractable RCK (`awaitRoomKey(roomId, false)`).
 */
export function useRelayShellCrypto(resolveRoomKey: (roomId: string) => Promise<CryptoKey | null>) {
  const encryptShellInput = useCallback(
    async (roomId: string, data: string): Promise<string | null> => {
      if (!roomId) return null
      const key = await resolveRoomKey(roomId)
      if (!key) return null
      return sealCtText(key, data)
    },
    [resolveRoomKey],
  )

  const decryptShellText = useCallback(
    async (roomId: string, ct: string): Promise<string | null> => {
      if (!roomId || !ct) return null
      const key = await resolveRoomKey(roomId)
      if (!key) return null
      return decryptCtText(key, ct)
    },
    [resolveRoomKey],
  )

  return { encryptShellInput, decryptShellText }
}
