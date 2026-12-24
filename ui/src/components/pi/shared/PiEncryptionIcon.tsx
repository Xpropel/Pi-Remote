import { Lock, LockOpen } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import type { SessionEncryption } from "@/relay/devices"

/** Lock beside the session title: green = encrypted, amber open lock = the relay can read this session. */
export function PiEncryptionIcon({ state, size = 13, className }: { state: SessionEncryption; size?: number; className?: string }) {
  const Icon = state.encrypted ? Lock : LockOpen
  return (
    <span
      role="img"
      data-pi-encryption={state.encrypted ? "encrypted" : "plaintext"}
      title={state.label}
      aria-label={state.label}
      className={cn("inline-flex shrink-0 items-center", state.encrypted ? "text-(--cw-green)" : "text-(--cw-pi-attention-text)", className)}
    >
      <Icon size={size} strokeWidth={1.8} aria-hidden />
    </span>
  )
}
