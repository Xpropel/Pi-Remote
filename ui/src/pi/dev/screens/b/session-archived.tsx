import type { PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import { ARCHIVE, NOW } from "@/pi/dev/fixtures/gallery/b"
import { PiStreamTopLine } from "@/components/pi/conversation/PiStreamLines"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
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
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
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
