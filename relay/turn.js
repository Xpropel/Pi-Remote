"use strict";

// Both the room summary and the optional notifier consume this reducer.
// A host can report a user message or a bare agent_settled even if no
// answer arrived. Only an assistant message is evidence of a result.
const ACTIVITY = new Set(["agent_start", "turn_start", "message_start", "before_agent_start"]);
const INTERMEDIATE = new Set(["toolUse", "pending", "deferred"]);

function turnTransition(state, event) {
  const type = event.type;
  if (type === "turn_stopped" || event.stopped === true || (type === "agent_settled" && event.aborted === true)) {
    state.turnStopped = true;
  } else if (type === "agent_start" || type === "before_agent_start") {
    // Consecutive tool rounds after a stop still belong to the stopped run.
    state.turnStopped = false;
  }
  if (ACTIVITY.has(type)) {
    state.turnOutcome = null;
    state.turnSettled = false;
    return "started";
  }
  if (type === "message_end" && event.message?.role === "assistant") {
    const { stopReason, errorMessage } = event.message;
    if (stopReason === "aborted") state.turnStopped = true;
    // Older extensions sometimes omit stopReason. A completed assistant
    // message is still usable, including the last step of a tool round.
    if (!state.turnOutcome || !INTERMEDIATE.has(stopReason)) {
      state.turnOutcome = stopReason === "error" || errorMessage ? "error" : "done";
    }
  }
  if (type !== "agent_settled" || state.turnSettled) return null;
  state.turnSettled = true;
  const result = state.turnOutcome;
  state.turnOutcome = null;
  return state.turnStopped || !result ? "silent" : result;
}

module.exports = { turnTransition };
