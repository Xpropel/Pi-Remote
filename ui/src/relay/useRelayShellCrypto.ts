/**
 * React hook + re-exports for end-to-end encrypted interactive PTY shells.
 */
import { useCallback } from "react"
import { decryptShellOpenBuffer, sealShellInputArgs, type ShellInputPart, type ShellOpenBufferLike } from "./shellCrypto.ts"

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
    async (roomId: string, part: ShellInputPart, data: string) =>
      sealShellInputArgs(await resolveRoomKey(roomId), roomId, part, data),
    [resolveRoomKey],
  )
  const decryptShellText = useCallback(
    async (roomId: string, res: ShellOpenBufferLike) =>
      decryptShellOpenBuffer(await resolveRoomKey(roomId), roomId, res),
    [resolveRoomKey],
  )
  return { encryptShellInput, decryptShellText }
}
