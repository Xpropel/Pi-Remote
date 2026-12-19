import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import { ARCHIVE, NOW } from "@/pi/dev/fixtures/gallery/b"
import { PiStreamTopLine } from "@/components/pi/conversation/PiStreamLines"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "session-archived",
  area: "b",
  title: "Unloaded session (local archive)",
  states: [
    "Sending phase (status line \"Starting session on Mac Studio… 6s\" -> \"Loading session and sending…\")",
    "Timed out after 60s (red \"Failed to load within 60s · Retry\")",
    "No local record (shows title + first-message card only)",
    "Reading archive (Spinner)",
    "Older messages outside render window (D01 \"Show 120 earlier messages\")",
  ],
  notes:
    "C13 D01 D07 D16 D19. s7 (Mac Studio/infra, openable:false, local SessionArchiveView). Compaction summary, local !nginx -t (ran by you), table (horizontal scroll, horizontal rules only), 14-line code block (fade + chevron over 12 lines), task list, extension message (remote-bash), oversized image placeholder (omitted image inside read result), collapsed long reply. Supported record entry types depend on sessionArchive.ts (unverified). Collapsed long reply, image placeholder, and code fade are inferred.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = (
    <PiComposerDock
      variant={variant}
      state="S0"
      model={C_MODEL_LABEL}
      placeholder="Loads on send"
      // Put reason only in the status line (§1.6 D-02); note already includes device name, so omit device to avoid repeating "… · Mac Studio" on desktop
      status={{ note: "Mac Studio · not loaded, loads on first message", tone: "default" }}
    />
  )
  const topLine = (
    <PiStreamTopLine
      lines={[
        { text: "Saved record from your computer; loads on Mac Studio when you send the first message" },
        ...(ARCHIVE.truncated ? [{ text: `${ARCHIVE.olderCount} earlier messages are not shown on this page` }] : []),
      ]}
    />
  )
  const transcript = (
    <PiTranscript static items={ARCHIVE.items} variant={variant} now={NOW} topLine={topLine} folded={["a-s7-7:0"]} scroll={0} />
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        // Phone scrolls to bottom to expose extension message, oversized image placeholder, and folded long reply (desktop starts at top for top notice, compaction summary, table, and code fade)
        <BPhoneChat roomId="s7" dock={dock} scrollTop="bottom">
          {transcript}
        </BPhoneChat>
      ) : (
        <BDesktop roomId="s7" dock={dock}>
          {transcript}
        </BDesktop>
      )}
    </PiRoot>
  )
}
