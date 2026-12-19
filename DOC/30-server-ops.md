# Server-Side Detailed Design: Cloud Deployment and Operations (Ubuntu 24.04 · Single Host, No Docker)

> Scope: cloud server infrastructure and operations (Node runtime, systemd, data directories, deployment, backups, security).
> Boundary with application logic: see `DOC/10-relay-backend.md` for `relay/*.js` internals; this document covers only how to run it reliably, long-term, and with clean rollbacks.
> Shared conventions for frames and commands are in `DOC/50-protocol-delta.md`. Topology: relay and web share port 7002.

## 1. Target Topology

```
Internet
   │  7002 (viewer: web page + WS) <- phone / desktop browsers
   │  7001 (local: **binds 127.0.0.1 by default**; exposing publicly requires PI_REMOTE_LOCAL_HOST=0.0.0.0 or an SSH tunnel)
   │        <- attach command and pi extensions on home/office devices
   ▼
<your-server-ip> (Ubuntu 24.04)
   systemd: pi-remote.service    WorkingDirectory=/opt/pi-remote/app
   ├── relay/*.js (entry point server.js; remaining modules split by responsibility) + relay/protocol.json
   ├── web/         (frontend build artifacts, served statically by relay on port 7002)
   └── data/
       ├── accounts/index.jsonl + accounts/<account>/...  [only persisted data: index, KB-scale]
       └── rooms/*.jsonl                                  [legacy transcript storage: stopped by default, expires in 30d]
```

Security group allows only inbound 7001/7002; SSH (22) is restricted to trusted IPs (or keys).

## 2. Runtime and Directories

| Item | Value |
|---|---|
| Node | `/opt/pi-remote/bin/node` (v22 LTS, installed via npmmirror) |
| Code | `/opt/pi-remote/app/` (`relay/` + `web/` + `package.json` + `node_modules`) |
| Data | `/opt/pi-remote/app/data/` |
| Logs | journald (`journalctl -u pi-remote.service`) + app `logs/` directory |
| Unit | `/etc/systemd/system/pi-remote.service` (+ drop-in override for tokens) |

## 3. systemd Unit (with Token Isolation)

`/etc/systemd/system/pi-remote.service`:

```ini
[Unit]
Description=pi-remote relay (viewer page and local channel)
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/pi-remote/app
ExecStart=/usr/local/bin/node relay/server.js
Restart=on-failure
RestartSec=2
Environment=NODE_ENV=production
# Keep tokens out of the repo: load via drop-in / env file (see below)
EnvironmentFile=-/etc/pi-remote.env

[Install]
WantedBy=multi-user.target
```

`/etc/pi-remote.env` (**stored only on the server**, mode `600`, never committed):

```
PI_REMOTE_LOCAL_TOKEN=<real localToken>
PI_REMOTE_VIEWER_TOKEN=<real viewerToken>
# PI_REMOTE_PERSIST_TRANSCRIPTS unset = stop persisting transcripts (default)
# PI_REMOTE_ALLOW_LEGACY_LOCAL unset = still accept shared localToken on 7001 during migration;
#   once every device is paired (all auth values in the web roster are "token"), set to 0 so 7001 accepts device tokens only
```

- **Critical prerequisite** for this change: once the extension shifts from "always connected" to "window-gated", the server must already load tokens from env (as designed here), otherwise everything disconnects the moment step 1 ships.
- Permissions: `chmod 600 /etc/pi-remote.env`; apply with `systemctl daemon-reload && systemctl restart pi-remote.service`.

## 4. Deployment

### 4.1 Initial Cloud Setup

1. Install Node (via npmmirror, per existing steps in README / deploy README).
2. Upload project -> `npm install --registry=https://npmmirror.com ws dotenv`.
3. Install unit + `/etc/pi-remote.env` + `daemon-reload` + `enable --now`.
4. Open 7001/7002 in security group; verify `curl 127.0.0.1:7002/` returns 200.
5. Deploy web (`deploy-web.ps1`, see §4.3).

### 4.2 Everyday Trio (Run from Local PowerShell)

| Change | Command | Notes |
|---|---|---|
| Extension `extension/**` | `deploy\sync-extension.ps1` | Local sync + MD5; **never touches the server**; restart pi to apply |
| Relay `relay/**` (incl. new `index.js`) | `deploy\deploy-relay.ps1 -Server "root@<IP>"` | Validates systemd unit (without tokens) -> uploads to `relay.new/` -> verifies MD5 -> swaps `relay/` (preserves non-code files like `config.json`, keeping the prior version in `relay.cur/`) -> `systemctl restart` -> checks loopback 7002 returns 200 -> rotates `relay.cur/` to `relay.prev/` (and prior to `relay.prev.1/`) only after confirmation |
| Frontend `ui/src/**` | `deploy\deploy-web.ps1 -Server "root@<IP>" -ViewerBase "http://<IP>:7002"` | Builds locally -> tars -> uploads and extracts into `web.next/`, then atomically replaces `web/` (no mixed old/new assets mid-deploy) -> checks `/` and `/favicon.svg` return 200 |

> `deploy-relay.ps1` must **also upload `relay/index.js`** (new backend file); existing MD5 / restart / loopback verification stays the same.

### 4.3 Deployment Order (Aligned with Rollout Phases)

- Step 0: deploy relay (with `index.js`) first -> then deploy extension (manifest reporting) -> `data/accounts/admin/...` appears automatically.
- Step 1: verify `/etc/pi-remote.env` is in place -> then deploy gated extension + `attach` command; **run `attach` locally once** before declaring completion.
- Always: server first, local second (token consistency rule).

## 5. Data and Migration

| Directory | Contents | Policy |
|---|---|---|
| `data/accounts/` | Index (account / device / session manifest); `<account>/device-tokens.jsonl` stores device token SHA-256 hashes (mode `600`, no plaintext tokens) | **Never expires** (KB-scale); preserved across deploys and restarts. Deleting the token file forces all devices to re-pair |
| `data/rooms/` | Legacy transcript jsonl | Writes stopped by default (`PI_REMOTE_PERSIST_TRANSCRIPTS` unset); `retentionDays=30` expires them naturally; legacy room IDs stay subscribable meanwhile (read-only until expired) |
| `logs/` | App logs | logrotate (10MB x 5) |

**Zero manual migration**: the first window connection after upgrade writes that device's manifest into the index; legacy files age out naturally.

## 6. Token Management (Rotation Flow, Server-Led)

1. Server: edit both values in `/etc/pi-remote.env` -> `daemon-reload` -> `restart`.
2. Local: update `PI_REMOTE_TOKEN` in `.env` -> restart pi / re-run `attach`.
3. Viewer: all logged-in browsers must **re-enter the token** (stale `localStorage` value fails auth and clears automatically).
4. Order is always **server first, local second**; reverse for rollback.

Device tokens (protocol v4 `device.token`) do not follow the rotation flow above: click "Add device" in the web UI to generate a one-time pairing code, then run `attach --pair` locally to exchange it for a token; if a device is lost or a token leaks, revoke it in the web UI (`device_revoke`) or re-pair it (old tokens are revoked automatically). Either action immediately disconnects the device's window and extension connections using the old token.

## 7. Backup and Restore

| Target | Frequency | Method | Restore |
|---|---|---|---|
| `data/accounts/` | Daily (cron tar) | `tar czf /opt/backups/accounts-$(date +%F).tgz -C /opt/pi-remote/app/data accounts` | Run `systemctl stop pi-remote` first, extract back into `data/`, then start. Because the relay caches roster, manifests, and tokens in memory, live extraction is invisible to it and subsequent writes can overwrite restored files |
| `/etc/pi-remote.env` | After every change | Save manually off-host (password manager) | Write back + restart |
| `relay/*.js` + `deploy/*.ps1` | Via git | Repository is the backup | Redeploy |
| Chat transcripts | **Not backed up** | Content lives only on the local device in its own session files | — |

Keep 7 days of backups; do not back up `data/rooms` (legacy transitional data, safe to drop).

## 8. Monitoring and Ops Commands

```bash
systemctl status pi-remote.service        # Status
systemctl restart pi-remote.service       # Restart
journalctl -u pi-remote.service -f        # Live logs
ss -ltnp | grep 700                       # Listening ports
du -sh /opt/pi-remote/app/data/*          # Disk usage (accounts should be KB-scale)
ls /opt/pi-remote/app/data/accounts/admin/devices.jsonl   # Roster existence
```

Health check: `curl -s http://127.0.0.1:7002/healthz` -> `{"ok":true,"proto":4,"version":…,"uptimeSec":…,"rooms":{"online":…,"total":…},"devices":{"online":…,"total":…},"viewers":…}`. No token needed; returns only counts and version (`RELAY_VERSION` in `relay/wire.js`) with no room names, paths, or device names. The deploy script's loopback check inspects the body: during deploy, `proto` must match the uploaded protocol version (older relays return the 200 homepage for every path, so status code alone cannot distinguish old from new); only when rolling back to an older version without `/healthz` does it fall back to checking `GET /` for 200.

Files under `data/accounts/` are cached in full in memory by the relay (write-through): editing or replacing them at runtime has no effect until restart.

Troubleshooting matrix:

| Symptom | Check First |
|---|---|
| All viewers dropped | `systemctl status`; whether token changed; `ss` ports |
| Device registers but is invisible on web | Whether `room_list.devices` contains the `deviceId`; whether `data/accounts/admin/devices.jsonl` has a row |
| Session manifest is empty | Whether the extension is reporting inside a window (is local `attach` running?); whether `sessions/<deviceId>.jsonl` has rows |
| Disk usage growing | `data/rooms` still receiving writes (was `PI_REMOTE_PERSIST_TRANSCRIPTS` set?) |

## 9. Rollback

| What to Roll Back | Procedure |
|---|---|
| Relay code | `deploy-relay.ps1 -Rollback`: restores `relay.cur/` if the current deploy never confirmed success, otherwise restores `relay.prev/` (including `config.json`) -> restart (index format is additively compatible; no data rollback needed) |
| Web artifacts | Server retains `web-legacy-backup/` (moved on first deploy); copy it back |
| Config / token | Restore previous values in `/etc/pi-remote.env` -> restart (and revert locally) |
| Extension | Run `sync-extension.ps1` locally with the previous extension file -> restart pi |

## 10. Security Boundaries (Server Side)

- Port 7001 accepts only `role=local` + device token (or shared `localToken` during migration), plus unauthenticated one-shot `pair` frames, and **listens on loopback by default**; port 7002 accepts only `role=viewer` + `viewerToken`.
- Connections authenticated with a device token can register windows, rooms, and manifests only for their bound device. During migration, the shared `localToken` can register only devices that have **never been paired**: once `pairedAt` is recorded in the roster (even after token revocation), legacy `device_register` / `room_register` / `session_manifest` always return `device_mismatch`. To end the migration window completely, set `PI_REMOTE_ALLOW_LEGACY_LOCAL=0`.
- Re-pairing an existing device requires presenting the old device token alongside the code (`attach --pair` automatically includes the old token from `.env`); a pairing code alone cannot take over a known `deviceId`.
- Pairing codes exist only in relay memory, expire in 10 minutes, and are single-use; 10 failed pairing attempts from the same source within 1 minute block that source for 1 minute while other sources continue unaffected. The source is the peer IP (IPv6 grouped by `/64`); behind a local reverse proxy (Caddy) in front of 7001, it uses the last hop of `X-Forwarded-For` — if the proxy is not local, every device appears as the proxy's single source. `"Pairing failed"` log lines include the source so you can block IPs at the security group.
- Over plaintext WS, `viewerToken` can be sniffed, and possessing it allows sending prompts to tool-enabled pi processes (equivalent to remote code execution): use over a private network/tunnel or terminate TLS with Caddy (recipe in `deploy/README.md` §1.1).
- File ownership: code under `/opt/pi-remote/app` is owned by `root`; only `data/` and `logs/` are owned by `pi-remote`, so a compromised relay cannot modify its own code for persistence. The systemd unit sets `UMask=0077`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `NoNewPrivileges`, and `ReadWritePaths` restricted to `data/` and `logs/`; deploy scripts ensure legacy index files are readable by the service owner.
- No file upload, download, or arbitrary path APIs; relay never touches model keys.
- Index files hold only device names, directories, and session metadata (no chat transcripts); leaking the database does not expose conversation content.
- TLS upgrade path: once a domain is ready, put Caddy in front to terminate `wss` (zero changes to relay or UI).

## 11. Acceptance Checklist (Server Side)

1. Unit installed and `enable --now`; `/etc/pi-remote.env` is mode `600` and tokens work (`auth` passes).
2. `deploy-relay.ps1` (including `index.js`) -> MD5 matches, loopback 7002 returns 200 after restart, legacy rooms still subscribable.
3. `deploy-web.ps1` -> `/` and favicon return 200.
4. After a real window connects: `data/accounts/admin-<hash>/devices.jsonl` and `sessions/<deviceId>.jsonl` appear and stay KB-scale (directory name carries the account hash, not literal `admin`).
5. Backup cron installed; one restore drill completed (extract -> query API works).
6. `data/rooms` stops growing (two-day `du` comparison).
