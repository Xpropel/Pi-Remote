import { deviceIdentity } from "./diag";

// Only the device's attach process observes the whole library. A running
// extension can invalidate its own room, without sending a path, title,
// message, deletion, or a partial view of the other workspaces.
export function bridgeSessionChanged(bridge: any, flush = false) {
  if (!bridge.connected || !bridge.authed || bridge.closing || !bridge.roomId) return;
  const { deviceId } = deviceIdentity();
  if (!deviceId) return;
  const { ws, roomId: sessionId, gen } = bridge;
  const send = () => {
    if (bridge.ws !== ws || !bridge.connected || !bridge.authed || bridge.closing ||
        bridge.gen !== gen || bridge.roomId !== sessionId) return;
    bridge.send({ type: "session_changed", deviceId, sessionId }, { essential: true });
  };
  const pending = bridge.sessionChange;
  if (pending) {
    // One trailing notification for a burst of related Pi hooks.
    if (!flush && pending.ws === ws && pending.sessionId === sessionId && pending.gen === gen) return;
    clearTimeout(pending.timer);
    bridge.sessionChange = null;
  }
  if (flush) return send();
  const timer = setTimeout(() => {
    if (bridge.sessionChange?.timer !== timer) return;
    bridge.sessionChange = null;
    send();
  }, 40);
  timer.unref?.();
  bridge.sessionChange = { ws, sessionId, gen, timer };
}
