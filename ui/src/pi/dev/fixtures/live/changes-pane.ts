/** b/changes-pane: session changes for r-s1 (aggregated from edit / write records, not git status): 3 files, viewport edited twice. */
import { BASE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "changes-pane",
  now: MOCK_NOW,
  note: "+32 −9 and line numbers come from edit's details.patch (transcript promotes it to the tool block's patch field, fixed in frontend G5); write has no details, only +N.",
  relay: { ...BASE },
}
export default fixture
