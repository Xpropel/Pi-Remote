/** b/conversation-streaming: r-s1 running, mid-tool execution (terminal card running), Tasks 2/4, Terminal 1, Changes; one explorer subagent. */
import { STREAMING } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "conversation-streaming",
  now: MOCK_NOW,
  note: "agent_state currently has no producer; the fixture writes one entry matching AgentEntry shape so the UI renders only when reported.",
  relay: { ...STREAMING },
}
export default fixture
