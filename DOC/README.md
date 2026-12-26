# Pi Remote design and API guides

Use the [installation guide](../deploy/README.md) for deployment. Personal and team installations have separate credentials and endpoints. Use matching server, desktop and mobile builds.

| Current contract | Scope |
| --- | --- |
| [Personal data API](personal-data-api.md) | Viewer queries, mutations, access revisions, pagination and cancellation |
| [Personal relay protocol 5](../protocol/relay-sync.md) | Authentication, encrypted commands, migration, message delivery, synchronization and recovery |
| [Personal activity](../protocol/usage-activity.md) | Computer reports, coverage and offline copies |
| [Team API](team-api.md) | Project access, team resources and worker operations |
| [Private teams](90-private-team-mode.md) | Set up the team service, issue member keys, enroll a computer and manage access. [简体中文](90-private-team-mode.zh-CN.md) |

## Architecture and earlier designs

These notes describe design decisions across several releases. Use the current contracts above for implementation. The personal relay accepts protocol 5 only.

| File | Contents |
|---|---|
| `10-relay-backend.md` | Relay application logic: device window, session manifest, command routing |
| `20-local-device.md` | Local device side: connect command, extension window gate, and manifest reporting (Windows / macOS / Linux) |
| `30-server-ops.md` | Cloud server deployment and operations design |
| `50-protocol-delta.md` | Protocol delta: frames and state machines for devices / connection window / session manifest (merged into data-interface v3.1; kept for design background) |
| `71-protocol-v4.md` | Archived handshake and delivery design for protocol 4 |
| `76-settings-write-bridge.md` | Earlier settings write design, replaced by `profile.update` |
| `device-harness.md` | Overall design for multi-device support and launching pi remotely |
| `session-registry.md` | Session registry: server-side index layer design |
