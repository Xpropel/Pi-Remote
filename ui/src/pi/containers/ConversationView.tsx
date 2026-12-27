import { lazy, Suspense, type ComponentProps } from "react"
import { LoadFailure } from "@/components/pi/shared/LoadFailure"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"

const Transcript = lazy(() => import("./TranscriptContainer").then(
  module => ({ default: module.TranscriptContainer }),
  () => ({ default: () => <LoadFailure /> }),
))

/** The list and the offline onboarding page have no transcript. Keep the
 * composer and navigation mounted while a first conversation is loading. */
export function ConversationView(props: ComponentProps<typeof Transcript>) {
  return (
    <Suspense fallback={<div className="grid h-full place-items-center"><PiSpinner live size={24} /></div>}>
      <Transcript {...props} />
    </Suspense>
  )
}
