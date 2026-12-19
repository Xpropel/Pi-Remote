import { useEffect, useState } from "react"
import { Dialog } from "radix-ui"
import {
  PiButton,
  PiDesktopShell,
  PiDeviceMenu,
  PiDialog,
  PiMenu,
  PiOverlay,
  PiPhonePage,
  PiSheet,
  PiStatusLine,
  PiTopBar,
} from "@/components/pi/shared"
import type { PiLayout } from "@/components/pi/shared/viewport"
import { usePiShellShortcuts } from "@/pi/hooks/usePiShellShortcuts"
import { MOCK_DEVICES, MOCK_NOW, mockSessionCounts } from "@/pi/dev/fixtures/gallery/shared"

/*
 * #/play/overlays: p4-base overlay primitives self-test page (not a design screen, excluded from screenshot diffing). Used by ui-interact prim-* cases:
 * PiDialog / PiSheet focus entry & return, Tab trap, Esc, background inert, fallback to top bar title when trigger vanishes; direct PiOverlay usage (focus=content, lightbox pattern);
 * PiMenu arrow-key navigation / Enter select / Esc / focus return to trigger;
 * PiStatusLine countdown kept out of live region, "Reconnected" auto-dismisses (immediately under reduced motion).
 */

const OPENER = "inline-flex h-8 items-center rounded-(--cw-radius-button) border border-(--cw-border) bg-(--cw-surface) px-3 text-(length:--cw-text-md) text-(--cw-text)"
const FIELD = "h-(--cw-pi-field-h) w-full rounded-(--cw-radius-input) border border-(--cw-border) bg-(--cw-surface) px-2.5 text-(length:--cw-text-md) text-(--cw-text)"

type DialogId = "input" | "info" | "danger" | "remove" | "viewer"
type LinkDemo = "waiting" | "restored" | "leaving" | null

/** Status line demo: waiting counts down each second (9 -> 1 loop); clicking "Reconnected" fades out after 1s for 300ms then unmounts */
function useLinkDemo() {
  const [link, setLink] = useState<LinkDemo>("waiting")
  const [seconds, setSeconds] = useState(9)
  useEffect(() => {
    if (link !== "waiting") return
    const t = window.setInterval(() => setSeconds((s) => (s <= 1 ? 9 : s - 1)), 1000)
    return () => window.clearInterval(t)
  }, [link])
  useEffect(() => {
    if (link === "restored") {
      const t = window.setTimeout(() => setLink("leaving"), 1000)
      return () => window.clearTimeout(t)
    }
    if (link === "leaving") {
      const t = window.setTimeout(() => setLink(null), 300)
      return () => window.clearTimeout(t)
    }
  }, [link])
  const line = link == null ? null : link === "waiting" ? <PiStatusLine state="waiting" seconds={seconds} attempt={3} /> : <PiStatusLine state="restored" leaving={link === "leaving"} />
  return { line, restore: () => setLink("restored"), link }
}

function DesktopPrimitives() {
  const [dialog, setDialog] = useState<DialogId | null>(null)
  const [removable, setRemovable] = useState(true)
  const [device, setDevice] = useState(MOCK_DEVICES[0]?.id ?? "")
  const demo = useLinkDemo()
  // No shell actions: registered solely for Esc layering and disabling Cmd shortcuts while an overlay is open
  usePiShellShortcuts({ enabled: true, canStop: false })
  const close = () => setDialog(null)
  const onOpenChange = (open: boolean) => {
    if (!open) close()
  }
  return (
    <PiDesktopShell
      sidebar={<div aria-hidden className="h-full w-(--cw-pi-sidebar-w) shrink-0 bg-(--cw-sidebar-bg)" />}
      topBar={<PiTopBar variant="desktop" title="Overlay Primitives Self-Test" showActions={false} />}
      statusLine={demo.line}
    >
      <div data-pi-play-primitives="" className="flex flex-col items-start gap-3 p-10">
        <button type="button" data-cw-id="pi-play-open-dialog" className={OPENER} onClick={() => setDialog("input")}>
          Open rename dialog (with input)
        </button>
        <button type="button" data-cw-id="pi-play-open-info" className={OPENER} onClick={() => setDialog("info")}>
          Open info dialog (primary button only)
        </button>
        <button type="button" data-cw-id="pi-play-open-danger" className={OPENER} onClick={() => setDialog("danger")}>
          Open delete confirmation (danger)
        </button>
        {removable && (
          <button type="button" data-cw-id="pi-play-open-remove" className={OPENER} onClick={() => setDialog("remove")}>
            Open dialog that removes this row
          </button>
        )}
        <button type="button" data-cw-id="pi-play-open-viewer" className={OPENER} onClick={() => setDialog("viewer")}>
          Open full-screen overlay (PiOverlay, focus on container, lightbox pattern)
        </button>
        <PiMenu
          trigger={
            <button type="button" data-cw-id="pi-play-open-menu" className={OPENER}>
              Device menu ∨
            </button>
          }
          align="start"
        >
          <PiDeviceMenu devices={MOCK_DEVICES} counts={mockSessionCounts()} value={device} title="Run on" now={MOCK_NOW} onSelect={setDevice} />
        </PiMenu>
        <button type="button" data-cw-id="pi-play-restore" className={OPENER} onClick={demo.restore} disabled={demo.link !== "waiting"}>
          Simulate "Reconnected"
        </button>
        <p data-pi-play-device="" className="m-0 text-(length:--cw-text-sm) text-(--cw-pi-text-secondary)">
          Current device: {device}
        </p>
      </div>
      <PiDialog
        open={dialog === "input"}
        onOpenChange={onOpenChange}
        title="Rename (self-test)"
        viewport="desktop"
        width={360}
        footer={
          <>
            <PiButton kind="outline" onClick={close}>
              Cancel
            </PiButton>
            <PiButton onClick={close}>Save</PiButton>
          </>
        }
      >
        <input data-cw-id="pi-play-dialog-input" aria-label="Session name" defaultValue="Clean up pairing steps in README" className={FIELD} />
      </PiDialog>
      <PiDialog open={dialog === "info"} onOpenChange={onOpenChange} title="Info (self-test)" viewport="desktop" width={360} footer={<PiButton onClick={close}>Got it</PiButton>}>
        <p className="m-0 text-(length:--cw-text-md) text-(--cw-text-2)">Dialog without an input focuses the primary button.</p>
      </PiDialog>
      <PiDialog
        open={dialog === "danger"}
        onOpenChange={onOpenChange}
        title="Delete session (self-test)"
        danger
        viewport="desktop"
        width={360}
        footer={
          <>
            <PiButton kind="outline" data-pi-autofocus="" onClick={close}>
              Cancel
            </PiButton>
            <PiButton onClick={close}>Delete</PiButton>
          </>
        }
      >
        <p className="m-0 text-(length:--cw-text-md) text-(--cw-text-2)">Danger confirmation dialog focuses Cancel.</p>
      </PiDialog>
      <PiDialog
        open={dialog === "remove"}
        onOpenChange={onOpenChange}
        title="Remove trigger element (self-test)"
        viewport="desktop"
        width={360}
        footer={
          <PiButton
            data-cw-id="pi-play-remove-confirm"
            onClick={() => {
              setRemovable(false)
              close()
            }}
          >
            Delete this row
          </PiButton>
        }
      >
        <p className="m-0 text-(length:--cw-text-md) text-(--cw-text-2)">After closing, the triggering button is gone so focus returns to the top bar title.</p>
      </PiDialog>
      <PiOverlay
        open={dialog === "viewer"}
        onOpenChange={onOpenChange}
        label="Full-screen overlay (self-test)"
        focus="content"
        backdrop={false}
        contentData={{ "data-pi-play-viewer": "" }}
        className="absolute inset-0 flex items-center justify-center bg-(--cw-pi-lightbox-bg)"
      >
        <div className="flex items-center gap-3">
          <button type="button" className={OPENER}>
            Previous
          </button>
          <button type="button" className={OPENER}>
            Next
          </button>
          <Dialog.Close asChild>
            <button type="button" className={OPENER}>
              Close
            </button>
          </Dialog.Close>
        </div>
      </PiOverlay>
    </PiDesktopShell>
  )
}

function PhonePrimitives() {
  const [sheet, setSheet] = useState<"list" | "rename" | null>(null)
  const close = () => setSheet(null)
  return (
    <PiPhonePage
      topBar={<PiTopBar variant="phone-page" title="Overlay Primitives Self-Test" />}
      sheet={
        <>
          <PiSheet
            open={sheet === "list"}
            onOpenChange={(open) => !open && close()}
            title="Choose device (self-test)"
            footer={
              <PiButton variant="phone" className="flex-1" onClick={close}>
                Done
              </PiButton>
            }
          >
            <div data-pi-play-sheet-list="" className="flex flex-col gap-2 px-2 pb-2">
              {MOCK_DEVICES.slice(0, 3).map((d) => (
                <PiButton key={d.id} kind="outline" variant="phone" className="w-full" onClick={close}>
                  {d.name}
                </PiButton>
              ))}
            </div>
          </PiSheet>
          <PiDialog
            open={sheet === "rename"}
            onOpenChange={(open) => !open && close()}
            title="Rename (self-test)"
            viewport="phone"
            footer={
              <PiButton variant="phone" className="flex-1" onClick={close}>
                Save
              </PiButton>
            }
          >
            <input data-cw-id="pi-play-sheet-input" aria-label="Session name" defaultValue="Clean up pairing steps in README" className={FIELD} />
          </PiDialog>
        </>
      }
    >
      <div data-pi-play-primitives="" className="flex flex-col items-start gap-3 p-4">
        <button type="button" data-cw-id="pi-play-open-sheet" className={OPENER} onClick={() => setSheet("list")}>
          Open sheet (button list)
        </button>
        <button type="button" data-cw-id="pi-play-open-rename-sheet" className={OPENER} onClick={() => setSheet("rename")}>
          Open rename (phone dialog = full-height sheet)
        </button>
      </div>
    </PiPhonePage>
  )
}

export function PlayPrimitives({ viewport }: { viewport: PiLayout }) {
  return viewport === "phone" ? <PhonePrimitives /> : <DesktopPrimitives />
}
