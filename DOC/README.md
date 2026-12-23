# DOC: Design Documents

This directory holds architecture and design documentation for pi-remote, recording why each module is designed the way it is and how its interfaces are structured.

It is not the wire contract itself — the contract is defined in `protocol/` and `readyUI/data-interface.md` — and it is not a deployment manual — see `deploy/README.md` for deployment steps.

| File | Contents |
|---|---|
| `10-relay-backend.md` | Relay application logic: device window, session manifest, command routing |
| `20-local-device.md` | Local device side: connect command, extension window gate, and manifest reporting (Windows / macOS / Linux) |
| `30-server-ops.md` | Cloud server deployment and operations design |
| `50-protocol-delta.md` | Protocol delta: frames and state machines for devices / connection window / session manifest (merged into data-interface v3.1; kept for design background) |
| `71-protocol-v4.md` | Protocol v4: handshake, error codes, message IDs, device tokens |
| `76-settings-write-bridge.md` | Design and implementation notes for the `settings_set` settings write bridge |
| [Private teams](90-private-team-mode.md) | Set up a separate team service, issue member keys, enroll a device and manage access. [简体中文](90-private-team-mode.zh-CN.md) |
| `device-harness.md` | Overall design for multi-device support and launching pi remotely |
| `session-registry.md` | Session registry: server-side index layer design |
