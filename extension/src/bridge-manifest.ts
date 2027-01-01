import { deviceIdentity } from "./diag";

// Pi calls message_end before its JSONL append. A leaf id is enough to
// notice another extension holding that hook open. Do not inspect the file
// or enumerate entries from the terminal.
function pendingLeaf(bridge: any, room: string) {
  try {
    const sm = bridge.ctx?.sessionManager;
    if (sm?.getSessionId?.() !== room || !sm.getSessionFile?.()) return;
    const id = sm.getLeafId?.();
    return { id: id === null || typeof id === "string" ? id : undefined };
  } catch { /* A switched or reloaded session can retire its context. */ }
}

// Only the device's attach process observes the whole library. A running
// extension can invalidate its own room, without sending a path, title,
// message, deletion, or a partial view of the other workspaces.
export function bridgeSessionChanged(bridge: any, flush = false, write?: "user" | "assistant") {
  if (!bridge.connected || !bridge.authed || bridge.closing || !bridge.roomId) return;
  const { ws, roomId: sessionId, gen } = bridge;
  const leaf = write && pendingLeaf(bridge, sessionId);
  if (write && !leaf) return;
  const { deviceId } = deviceIdentity();
  if (!deviceId) return;
  // Let a quick answer and ordinary tool bursts share the final 40ms
  // notice. A slow reply still exposes the first question promptly.
  const delay = write === "user" ? 250 : write === "assistant" ? 4000 : 40;
  const due = Date.now() + delay;
  const prior = bridge.sessionChange;
  const same = prior && prior.ws === ws && prior.sessionId === sessionId && prior.gen === gen;
  if (prior) {
    if (!flush && same && !prior.waiting && prior.due <= due) {
      // Keep the first deadline, but check the most recent write.
      if (leaf) prior.leaf = leaf;
      return;
    }
    clearTimeout(prior.timer);
    bridge.sessionChange = null;
    if (flush && !same) return;
  }
  const send = () => bridge.send({ type: "session_changed", deviceId, sessionId }, { essential: true });
  if (flush) return send();
  const timer = setTimeout(() => {
    const pending = bridge.sessionChange;
    if (pending?.timer !== timer) return;
    bridge.sessionChange = null;
    if (bridge.ws !== ws || !bridge.connected || !bridge.authed || bridge.closing ||
        bridge.gen !== gen || bridge.roomId !== sessionId) return;
    if (pending.leaf && pending.leaf.id !== undefined) {
      const actual = pendingLeaf(bridge, sessionId);
      if (!actual) return;
      if (actual.id === pending.leaf.id) {
        // Resume once Pi moves on to the next hook. No polling while
        // another extension is waiting for user interaction.
        pending.waiting = true;
        bridge.sessionChange = pending;
        return;
      }
    }
    send();
  }, delay);
  timer.unref?.();
  bridge.sessionChange = { ws, sessionId, gen, timer, due, leaf: leaf ?? (same ? prior.leaf : undefined) };
}
