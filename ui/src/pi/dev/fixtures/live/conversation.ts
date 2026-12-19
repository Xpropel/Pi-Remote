/** b/conversation: r-s1's last turn is finished (S0); tray only has the Changes pill. */
import { BASE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

/**
 * get_image response (matches extension cmdGetImage shape: { entryId, blockIndex, mimeType, bytes, data, compressed }).
 * Pixels are a 78×168 neutral mobile screenshot placeholder (279-byte PNG, not a real screenshot):
 * in #live interactive mode, click "Load full image" -> thumbnail -> lightbox (P5.4 case);
 * static screenshots don't click it, so the user card stays an oversized placeholder block.
 */
const SHOT_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAE4AAACoCAIAAADB1U/VAAAA3klEQVR42u3WMQqAMBBFwdz/dkIEwTbgBZJaWxs7MbI74V1gmp8trR1JKqioqKioqKioqKioYam9jyShoqKioqKioqKiouaj1rr9PFRUVAuMioqKmvFaQkVFNUuoqKiorqU53w8qakyqBUZFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRb11BnqoqKioqKioqO9T3cCoqKion1GXdU8SKioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKupjF/LpPC4bdsKrAAAAAElFTkSuQmCC"

const fixture: PiLiveFixture = {
  id: "conversation",
  now: MOCK_NOW,
  note: "Replica's \"Thought for 6s\" relies on live UI timing (observedMs), absent from snapshots, so the real helper shows \"Thought\" (gap G4). The user card screenshot is an omitted image fetched via get_image (placeholder PNG bytes).",
  relay: {
    ...BASE,
    getImage: async (entryId: string, blockIndex: number) => {
      if (entryId !== "u-r1-46" || blockIndex !== 1) throw Object.assign(new Error("Content block does not exist"), { code: "not_found" })
      return { entryId, blockIndex, mimeType: "image/png", bytes: Math.floor((SHOT_PNG.length * 3) / 4), data: SHOT_PNG, compressed: false }
    },
  },
}
export default fixture
