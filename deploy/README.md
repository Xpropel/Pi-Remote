# Deployment & Operations Manual

pi-remote runs across two locations: your local host and a cloud server. This manual covers initial cloud setup, routine deployments, data directories, tokens (`local` / `viewer` / `admin`), backups, rollbacks, and troubleshooting.

By default, the server persists only the index (`data/accounts/`). Conversation transcripts are not written to disk: neither the systemd unit nor `/etc/pi-remote.env` sets `PI_REMOTE_PERSIST_TRANSCRIPTS`. Only when that variable is set to a non-empty value (such as `1`) does the new relay resume writing to `data/rooms/`.

PowerShell scripts take `-Server` (and `-ViewerBase` for web); macOS / Linux `.sh` scripts take `--server` (and `--viewer-base` for web). Never store real tokens or hardcode server addresses in the repository, unit files, or scripts. Replace `<your-server-ip>` below with your actual host.

## 1. System Topology

```
Local Host (Windows)                              Cloud Server (<your-server-ip> · Ubuntu 24.04)
┌─────────────────────────────┐                  ┌──────────────────────────────────────────────┐
│ pi CLI (official, unmodified)│                  │ systemd: pi-remote.service                   │
│  └ ext: pi-remote-sync.ts   │══ ws://IP:7001 ══▶ │  relay/*.js (server/store/index...)          │
│     (~/.pi/agent/extensions/│   local channel  │   · 7001 local (attach & extension connect)  │
│      synced by              │                  │   · 7002 viewer (page + WS, serves web/)     │
│      sync-extension.ps1)    │                  │   · /etc/pi-remote.env (tokens, untracked)   │
│ deploy/start-pi.cmd (starts │ ◀═ ws://IP:7002 ══ │  data/accounts/   index (keep)               │
│   pi with .env variables)   │   viewer channel │  data/rooms/      legacy transcripts (off)   │
└─────────────────────────────┘                  └──────────────────────────────────────────────┘
            ▲                                                  ▲
            │ Browser opens http://<your-server-ip>:7002/ ◀────┘ (phone / other PC)
```

| Item | Value |
|---|---|
| Node | `/opt/pi-remote/bin/node` (v22 LTS). Symlinked to `/usr/local/bin/node` during initial setup; `ExecStart` uses that symlink |
| Code | `/opt/pi-remote/app/` (`relay/` + `web/` + `package.json` + `node_modules`) |
| Data | `/opt/pi-remote/app/data/` |
| Logs | journald (`journalctl -u pi-remote.service`). Startup creates `logs/`, while application logs go mainly to stdout/journald |
| Unit | `/etc/systemd/system/pi-remote.service` |
| Tokens | `/etc/pi-remote.env` (local / viewer / admin), mode `600`, server-only |

Open only inbound ports `7001`/`7002` in your security group. Restrict SSH (`22`) to trusted sources only.

The local host only makes outbound connections: port `7001` accepts only `role=local`; browsers connect only to port `7002`. The relay never touches model API keys. On-disk indexes store device names, directories, and session metadata; conversation bodies are not persisted to `data/rooms/` by default.

### 1.1 Exposure Surface & TLS (Important -- Read First)

- Port `7001` now **binds to `127.0.0.1` by default**: extensions and `attach` cannot reach it from the public internet unless you explicitly set `PI_REMOTE_LOCAL_HOST=0.0.0.0` in `/etc/pi-remote.env`.
  To connect remotely to `7001`, pick one of these options:
  1. **SSH tunnel (recommended, no extra components)**: run `ssh -N -L 7001:127.0.0.1:7001 root@<your-server-ip>` locally, then set `PI_REMOTE_RELAY=ws://127.0.0.1:7001` in `.env`. Port `7001` does not need to be exposed publicly.
  2. **Reverse proxy + TLS**: use Caddy to terminate TLS automatically and proxy `wss://<domain>/local` to `127.0.0.1:7001`.
- Port `7002` binds to all interfaces by default so phones can connect. **Over plaintext `ws`, `viewerToken` can be sniffed**, and anyone holding it can prompt a tool-enabled `pi` -- equivalent to remote execution. Use it only over a trusted LAN/tunnel, or put TLS in front of `7002`:

```caddy
# /etc/caddy/Caddyfile
<your-domain> {
  reverse_proxy 127.0.0.1:7002
}
```

  Then open `https://<domain>/` in the browser; the frontend switches to same-origin `wss://`. Your local `.env`'s `PI_REMOTE_RELAY` still points to the `7001` channel. If `7001` should also use `wss`, proxy `/local` to `127.0.0.1:7001` and set `.env` to `wss://<domain>/local`.
- Rotating tokens: see Section 2.1 for generation commands and constraints. After editing `/etc/pi-remote.env`, run `systemctl restart pi-remote`. When `localToken` changes, also update local `.env` and restart `pi`; when `viewer` or `admin` token changes, simply re-enter it in the browser.

**Actual setting on the current deployment** (since 2026-10-09): devices connect to `IP:7001` over the public internet, so `/etc/pi-remote.env` explicitly sets `PI_REMOTE_LOCAL_HOST=0.0.0.0` -- an intentional override of the loopback default, restricted via `localToken` and security group rules. To revert to the default, switch the local host to an SSH tunnel (`PI_REMOTE_RELAY=ws://127.0.0.1:7001`) first, then remove that line from the env file.
**Known pitfall**: changing only the code default without updating the server env file causes `7001` to listen only on loopback and leaves devices stuck reconnecting. After changing the bind address, always verify `ss -ltn | grep 7001` and confirm devices are online.

### 1.2 Tailscale Private-Network Mode (Recommended for Remote Personal & Team Access)

Tailscale encrypts traffic with WireGuard and `tailscale serve` terminates trusted HTTPS certificates automatically — no public ports, no third-party tunnel decryption, and browser/mobile voice recording works out of the box over HTTPS:

```sh
# Option A: generate a Tailscale-ready personal relay config (loopback + allowLegacyLocal=false)
node deploy/setup.cjs --local --tailscale

# Or enable in an existing relay/config.json (server-only settings; frontends cannot modify them):
#   "deploymentMode": "tailscale"
#   "publicUrl": "https://<machine>.<tailnet>.ts.net"
# (env override: PI_REMOTE_MODE=tailscale)

# Expose the loopback viewer port over your tailnet only (never funnel publicly):
tailscale serve --bg https / http://127.0.0.1:7002
```

- Both personal (`7001`/`7002`) and private team (`8443`) services can stay strictly on `127.0.0.1`. For team mode, set `"deploymentMode": "tailscale"` and `"publicOrigin": "https://<machine>.<tailnet>.ts.net"` in `<team-data-dir>/config.json` (see `team/config.example.json`) and run `tailscale serve --bg https / http://127.0.0.1:8443`.
- For cross-machine `7001` connections, forward `127.0.0.1:7001` over an SSH tunnel or private Tailscale TCP forward rather than binding `0.0.0.0`.
- **Complete server-only settings templates**: see `relay/config.example.json` (personal relay) and `team/config.example.json` (private team server). In personal mode, convenience defaults stay enabled (`requireAdminForCommands=false`, `requireAdminForStt=false`, `allowRemoteBash=true`, `allowRemoteShell=true`, `adminToken` optional); operators who want stricter separation can enable those flags directly in server config without changing any frontend code.

### 1.3 Personal LAN Usage (TLS Context -- Not Required Here)

- When the relay and phone/laptop share a trusted home LAN, `http://<lan-ip>:7002` works directly; however, plaintext `ws` exposes `viewerToken`, session contents, and remote commands to anyone sniffing the same Layer-2 network. Public Wi-Fi, shared housing networks, and untrusted routers should not be treated as trusted LANs.
- LAN-only does not eliminate risk: `viewerToken` allows prompting a tool-enabled `pi`. Never port-forward `7002` on your router. For cross-network personal access, prefer WireGuard, Tailscale, or SSH tunneling so transport encryption is handled at the link layer with no relay/UI changes.
- If terminating TLS yourself, use Caddy/Nginx for `https` and proxy WebSockets to `127.0.0.1:7002` (the backend does not need to listen publicly). Use a real domain or trusted CA; for self-signed LAN IP certificates, install and trust the CA on your phone first rather than bypassing browser warnings.
- Once the page is served over `https://`, WebSockets must use `wss://` or browsers will block them as mixed content. The same applies to `7001`: loopback by default, SSH tunnel across networks, or `wss` reverse proxy if exposed publicly.

## 2. systemd & Tokens

`deploy/pi-remote.service` declares only:

- `WorkingDirectory=/opt/pi-remote/app`
- `ExecStart=/usr/local/bin/node relay/server.js`
- `Restart=on-failure`, `RestartSec=2`
- `Environment=NODE_ENV=production`
- `EnvironmentFile=-/etc/pi-remote.env` (file may be absent initially; loaded if present)

The unit file contains no tokens and does not set `PI_REMOTE_PERSIST_TRANSCRIPTS`. Do not set `PI_REMOTE_DATA_DIR`: the relay treats it as the legacy transcript directory, whereas the index directory is fixed at `data/accounts` under the working directory alongside `data/rooms`.

`/etc/pi-remote.env` (create on the server only, LF line endings, no BOM, no quotes, no `export`):

```
PI_REMOTE_LOCAL_TOKEN=<real localToken, at least 16 chars>
PI_REMOTE_VIEWER_TOKEN=<real viewerToken, at least 16 chars, distinct from local>
PI_REMOTE_ADMIN_TOKEN=<real adminToken, at least 16 chars, distinct from both above>
```

Replace the placeholders with real values. All three tokens must be independently random -- **never reuse `viewerToken` as `adminToken`**. Do not add `PI_REMOTE_PERSIST_TRANSCRIPTS`. Then run:

```bash
chmod 600 /etc/pi-remote.env
systemctl daemon-reload
systemctl restart pi-remote.service
```

If an older setup created `/etc/systemd/system/pi-remote.service.d/override.conf`, its `Environment=` lines override the env file. After copying your local/viewer tokens into `/etc/pi-remote.env` and verifying login, delete that drop-in to avoid split config. `deploy-relay.ps1` only warns when it finds a drop-in; it does not delete it or print its contents.

### 2.1 adminToken (Pairing & Revocation) and Token Strength

`adminToken` is used only for two admin operations: generating pairing codes (`pair_create`) and revoking devices (`device_revoke`). It is not the viewer login token and is unnecessary for viewing, sending messages, or running remote commands.

- **At least 16 characters, independently random, and distinct from `localToken` / `viewerToken`.** Generate one token with (run three times, once per variable):
  ```bash
  node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
  ```
- **If `adminToken` is unset**: the relay starts normally and regular viewing/messaging continue to work, but pairing-code generation and device revocation are disabled (returning `admin_required`) and startup logs note that admin features are disabled. The web UI also disables those buttons locally when no admin token is entered.
- **If set but shorter than 16 characters (or still `change-me`)**: treated as unset; admin features are disabled and logs report that `adminToken` is shorter than 16 characters without echoing its value.
- **Upgrade note (legacy short tokens are rejected)**: `localToken` and `viewerToken` enforce the same 16-character minimum. Legacy values shorter than 16 characters or equal to `change-me` are treated as unset, and `relay/server.js` exits immediately (exit 1) if either is empty so it never starts with a weak secret. Update all three tokens in `/etc/pi-remote.env` to random values >= 16 characters before restarting, then re-enter viewer/admin tokens in the browser.
- Deploy scripts check only whether the variable names appear in the env file, legacy drop-in, or `relay/config.json`; they **do not check length or strength** and never print values. After restarting, inspect `journalctl -u pi-remote.service` for any token-length or admin-disabled warnings.
- `relay/config.example.json` leaves `adminToken` empty with the same note; `change-me` is only a placeholder. Keep real tokens strictly in `/etc/pi-remote.env` on the server -- never commit them or pass them on the command line.

## 2.2 Unit File & Env Deployment Constraints

Every run of `deploy-relay.ps1` uploads the repo's unit file to `/etc/systemd/system/pi-remote.service` (converting to LF before upload) and runs `daemon-reload`. The repo unit uses CRLF; do not bypass the script with raw `scp` or systemd may fail to parse it. Manual edits to the primary unit on the server will be overwritten. Put extra configuration in the env file. If the env file already exists, the script runs `chmod 600` without modifying or printing its contents.

If the primary unit already contains `Environment=PI_REMOTE_LOCAL_TOKEN` or `PI_REMOTE_VIEWER_TOKEN`, the script stops before backing up or uploading without printing values. Move the tokens to `/etc/pi-remote.env` and remove those lines from the primary unit. Drop-ins are not deleted by the script.

## 2.3 known_hosts (Required Before First Deploy)

All three deploy scripts use `-o StrictHostKeyChecking=yes -o UserKnownHostsFile=deploy/known_hosts`. Pin the host fingerprint before your first deploy or SSH will fail with `Host key verification failed`.

```powershell
# Run once from repo root (replace with your server IP; deploy/known_hosts is gitignored)
ssh-keyscan -H <your-server-ip> >> deploy/known_hosts
```

Safer alternative: run `ssh root@<your-server-ip>` manually first, verify the fingerprint, answer `yes`, and append the matching line from `~/.ssh/known_hosts` to `deploy/known_hosts`.

## 3. Initial Cloud Setup (One-Time)

```bash
# 1) Install Node (using China mirror if desired)
curl -fsSL https://npmmirror.com/mirrors/node/v22.20.0/node-v22.20.0-linux-x64.tar.xz -o /tmp/node.tar.xz
mkdir -p /opt/pi-remote && tar xf /tmp/node.tar.xz -C /opt/pi-remote --strip-components=1
ln -sf /opt/pi-remote/bin/node /usr/local/bin/node && ln -sf /opt/pi-remote/bin/npm /usr/local/bin/npm

# 2) Place project files and install dependencies (needs relay/ and package.json; index.js ships in repo)
cd /opt/pi-remote/app && npm install --registry=https://registry.npmmirror.com ws dotenv
mkdir -p /opt/pi-remote/app/data/accounts /opt/pi-remote/app/relay /opt/pi-remote/app/logs

# 3) Write /etc/pi-remote.env (see previous section, chmod 600).
#    Do NOT enable yet. The unit file is uploaded by deploy-relay.ps1 in the next section (CRLF->LF).
#    After that script succeeds, run once on the server:
#    systemctl enable --now pi-remote.service
#    curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7002/

# 4) Open only 7001/7002 in the security group
```

Wait until `deploy-relay.ps1` succeeds before running `enable` and the loopback `curl` (should print `200`), then deploy the web UI.

### 3.1 Docker Deployment (Optional Alternative to systemd)

Use the [Docker Compose guide](docker/README.md) to create the local configuration, build the relay and check its health. The new template binds both ports to loopback. Set `PI_REMOTE_VIEWER_BIND` to your computer's private IPv4 address for a trusted LAN. Existing configurations without this setting retain the earlier all-interface viewer binding.

The relay's data lives at `/app/data`. Follow the [backup and recovery instructions](docker/README.md#back-up-and-restore) to archive the volume actually mounted by Compose and check a restored copy before switching.

## 4. Day-to-Day Three Commands (PowerShell; macOS / Linux in 4.1)

| Changed | Command | What it does |
|---|---|---|
| `extension/**` | `powershell -ExecutionPolicy Bypass -File deploy\sync-extension.ps1` | Syncs only to the local pi extensions directory and verifies MD5; matches `.sh` behavior (skips if target is symlinked/hardlinked to source, writes temp file then renames). Does not connect to the server. Restart `pi` to apply |
| `relay/**` (incl. `index.js`) | `powershell -ExecutionPolicy Bypass -File deploy\deploy-relay.ps1 -Server "root@<your-server-ip>"` | Validates systemd unit (no tokens) -> uploads all `.js` files and `protocol.json` under `relay/` to `relay.new/` -> MD5 -> swaps into `relay/` (carrying over `config.json`; snapshots previous version to `relay.cur/`) -> restarts -> loopback verification (`/healthz` must match the deployed protocol version; falls back to HTTP 200 on `/` when rolling back to older relays without `/healthz`) -> rotates `relay.cur/` to `relay.prev/` only after success. **If restart, permission normalization, or verification fails, automatically restores `relay.cur/`, restarts, and exits non-zero without clobbering `relay.prev/`.** Everything under app except `data/` and `logs/` is owned by root; `config.json` is `root:pi-remote 640`, and `data/` + `logs/` belong to `pi-remote` |
| `ui/src/**` | `powershell -ExecutionPolicy Bypass -File deploy\deploy-web.ps1 -Server "root@<your-server-ip>" -ViewerBase "http://<your-server-ip>:7002"` | Builds locally -> tar -> upload; snapshots current `web/` to `web.prev/` -> extracts to `web.next/` and swaps atomically (first deploy archives any existing `web/` to `web-legacy-backup/`) -> normalizes permissions (dirs traversable, files readable, including hashed lazy chunks) -> checks HTTP 200 for `/`, `/favicon.svg`, `/verify.html`, entry JS/CSS, and one non-`index-*` lazy chunk. **Auto-restores `web.prev/` and exits non-zero on failure; keeps `web.prev/` on success for manual rollback.** |

All three scripts throw on failure. `deploy-relay.ps1` aborts before connecting if required `relay/` files are missing or `-Server` is still a placeholder. `deploy-web.ps1` likewise stops before building/connecting if `-Server` is a placeholder, and derives `http://<server-host>:7002` if `-ViewerBase` is still a placeholder. Neither script passes tokens in arguments.

The remote script body executed on the server matches verbatim between `.ps1` and `.sh` (enforced by `test/deploy-scripts.test.js`; keep both in sync). Windows scripts have passed static checks (BOM, here-strings, bracket balance, `bash -n`) because this machine lacks `pwsh`, and have **not yet been executed on Windows**; run through Section 12 on your first Windows deploy.

Initial cloud setup: after `deploy-relay.ps1` succeeds, run `systemctl enable --now pi-remote.service` on the server and verify `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7002/` returns `200`, then run `deploy-web.ps1`.

### 4.1 macOS / Linux

Same three tasks using `.sh`. Remote script bodies match `.ps1` verbatim (`test/deploy-scripts.test.js`). `--server` accepts either `root@host` or an alias from `~/.ssh/config`; `known_hosts` still uses `deploy/known_hosts`.

| Changed | Command |
|---|---|
| `extension/**` | `deploy/sync-extension.sh` (syncs to `${PI_CODING_AGENT_DIR:-~/.pi/agent}/extensions/` and checks MD5; restart `pi` to apply) |
| `relay/**` | `deploy/deploy-relay.sh --server root@<your-server-ip>`; add `--rollback` to roll back |
| `ui/src/**` | `deploy/deploy-web.sh --server root@<your-server-ip> [--viewer-base http://<your-server-ip>:7002]` |
| Device bundle -> Linux server device | `deploy/linux/push.sh --server root@<your-server-ip> --user <device-user>` (stages and installs deps before atomic swap, keeps `<dir>.prev/`; copies `.env` with mode `0600`) |
| Pair / revoke device | Generating pairing codes in web UI ("Add or manage devices") requires `adminToken`; locally run `node deploy\attach.cjs --pair XXXX-XXXX` (macOS/Linux: `deploy/attach.sh --pair XXXX-XXXX`); sets `.env` to `0600` |
| Cannot connect or launch session | `deploy/attach.sh --doctor` (read-only checks: node / pi path & executability / extension version / .env / relay port / attach window / Terminal or tmux with distro-specific install hint / keep-awake / allowlist) |

`deploy/linux/push.sh` never edits the live directory in place: it unpacks into `<dir>.new.<pid>/`, runs `npm ci --omit=dev`, and only swaps atomically after everything succeeds (previous becomes `.prev/`, prior becomes `.prev.1/`). Failures leave the old directory and `.env` untouched; if extension sync fails, it rolls back and re-syncs the old extension. It does not modify the relay or `/etc/pi-remote.env`.

`deploy/setup.cjs` generates a template only when `.env` is missing; **it refuses to overwrite an existing `.env`** (which holds device ID, device token, allowlist, and launcher settings). Edit `.env` directly to change only the relay URL, or pass `--force` to recreate from template.

When packaging `web/` on macOS, `COPYFILE_DISABLE=1` and `--no-mac-metadata --no-xattrs` suppress `._*` AppleDouble files and xattrs so GNU tar extracts cleanly on the server.

Deployment order:

1. Step 0: run `deploy-relay.ps1` (with `index.js`) first -> then `sync-extension.ps1` so the extension reports its manifest. After the first attach window connects, `data/accounts/admin-<hash>/...` appears on the server. No manual migration of old rooms is needed.
2. Step 1: confirm `/etc/pi-remote.env` is in place and auth works before deploying the window-gated extension. Run `attach` once locally afterward.
3. For token rotation order, see Section 6.

**Post-deploy smoke test**: open `http://<your-server-ip>:7002/verify.html` from the same origin as the relay, enter `viewerToken`, and click Start Verification. Check index page, entry JS/CSS, favicon, path-traversal rejection, viewer auth, and wrong-token rejection. Tokens are no longer accepted in URL query parameters (which leak into browser history and Referer headers). Spec files `readyUI/*.md` are not part of the deployed bundle.

## 5. Data Directories

| Directory | Contents | Retention |
|---|---|---|
| `data/accounts/` | Account / device roster / session manifests | Never expires. Both `deploy-relay.ps1` and `deploy-web.ps1` run `mkdir -p` and never delete it. Persists across restarts |
| `data/accounts/index.jsonl` | Account rows | Display name is `admin`; directory is `admin-<hash>` |
| `data/accounts/admin-<hash>/devices.jsonl` | Device roster | Window disconnect marks offline in memory only; `pairedAt` is irreversible so legacy tokens cannot spoof a revoked paired device |
| `data/accounts/admin-<hash>/sessions/<deviceId>-<hash>.jsonl` | Per-device session manifest | One JSON line per session; later lines override earlier ones |
| `data/rooms/` | Legacy conversation transcripts | Off by default. 30-day retention applies only here (never touches `data/accounts`). Existing rooms remain subscribable within retention |
| `logs/` | Application log dir | See Section 7. Primary logs go to journald |

Zero manual migration: the first window connection populates the index. Legacy `data/rooms` files expire on their own.

Deploy scripts abort immediately if `data`, `data/accounts`, `data/rooms`, or `web` is a symlink, without deleting them or writing through symlinks.

Transcript persistence is controlled by the new `relay/store.js`: when `PI_REMOTE_PERSIST_TRANSCRIPTS` is unset, nothing is appended to `data/rooms`. Ensure neither the systemd unit nor `/etc/pi-remote.env` sets it. Older `store.js` versions ignore the flag and keep writing until upgraded.

Do not set `PI_REMOTE_DATA_DIR` to move `rooms`, or transcripts and `data/accounts` will be split apart.

## 6. Token Rotation

The three tokens can be rotated independently: update the server first, then the local host, and finally re-enter the token in the browser. Roll back in reverse order: revert local first, then server + restart, then re-enter the old token in the browser.

1. Server: update `/etc/pi-remote.env` -> `systemctl daemon-reload` -> `systemctl restart pi-remote.service`.
2. Local host: update `PI_REMOTE_TOKEN` in `.env` only when `localToken` changed -> restart `pi` / re-run `attach`. Paired `PI_REMOTE_DEVICE_TOKEN` is device-specific and does not rotate with `localToken`.
3. When `viewerToken` changes, open browser tabs clear the old token on auth failure and prompt for the new one. Rotating `adminToken` does not log out viewers; enter the new value next time you generate a pairing code or revoke a device.
4. Save updated values in your password manager. Never copy the env file back into the repository.

`adminToken` affects only pairing-code creation and device revocation and never disconnects logged-in viewers. It cannot be used as a viewer login token. If unset, the relay starts normally with those two admin actions disabled (Section 2.1).

### 6.1 Device Pairing, Revocation, and `.env` Permissions

- Creating pairing codes and revoking devices in the web UI both require `adminToken`. Missing or wrong tokens return `admin_required` without performing the action or leaking whether an admin token is configured.
- Local pairing: Windows `node deploy\attach.cjs --pair XXXX-XXXX`, macOS/Linux `deploy/attach.sh --pair XXXX-XXXX`; pass `--relay ws://<your-server-ip>:7001` if `.env` has no relay URL yet. Writes `PI_REMOTE_DEVICE_ID` and `PI_REMOTE_DEVICE_TOKEN` without printing the token.
- QR link (added in v2.0.1, alternative to `--pair`): run `attach --link` (Windows: `node deploy\attach.cjs --link`). It requests a pairing code from the relay, prints a QR code, full URL, and verification code in the terminal, and opens a local browser page showing the same code. Scanning on mobile (or entering the code on the landing page) opens a confirmation screen showing device name, platform, and 2-digit check digits; approving with `adminToken` delivers credentials back over the waiting socket using the same persistence and `0600` rules as `--pair`. Codes share the 10-minute single-use table and are invalidated if `attach` disconnects. Older relays without `--link` support prompt you to use `--pair`.
- Both `attach --pair` and `--init` restrict `.env` permissions to **`0600`** (created as `0600`, existing broader modes tightened via `chmod`). If tightening fails, the command errors out rather than leaving secrets readable by other local users. Never store `adminToken` in `.env` or pass it as a CLI flag.
- Revoking a device disconnects it immediately; re-pair with a fresh code via `attach --pair`, then restart `pi` so the extension reads the updated credentials.
- Generate a local `.env` using `node deploy\setup.cjs ws://<your-server-ip>:7001` from local `PI_REMOTE_LOCAL_TOKEN` or `relay/config.json`. Start `pi` in your project directory via `deploy\start-pi.cmd` (macOS/Linux: `deploy/start-pi.sh`). `.gitattributes` keeps `start-pi.cmd` as CRLF and `.sh` as LF.
- Multiple devices can share the same `localToken`, but **each device must have its own `PI_REMOTE_DEVICE_ID`**: run `attach --init` on each new computer instead of copying another machine's `.env`, or their attach windows will kick each other offline (`device_replaced`).

## 7. Backups

| Target | Frequency | Method | Restore |
|---|---|---|---|
| `data/accounts/` | Daily | Cron below | Extract back into `data/` (no downtime required for index) |
| `/etc/pi-remote.env` | Every change | Password manager | Restore file, `chmod 600`, restart service |
| `relay/**`, `protocol/**`, `deploy/**` | Via git | Repository itself | Re-run deploy scripts |
| Conversation transcripts | Not backed up | Lives only in local session files | -- |

Keep 7 days of archives. Do not back up `data/rooms`.

Deploy scripts do not install or run cron. Install it manually on the server and test restoring once:

```bash
mkdir -p /opt/backups
cat > /etc/cron.d/pi-remote-accounts <<'EOF'
SHELL=/bin/bash
PATH=/usr/sbin:/usr/bin:/sbin:/bin
15 3 * * * root tar czf /opt/backups/accounts-$(date +\%F).tgz -C /opt/pi-remote/app/data accounts && find /opt/backups -name 'accounts-*.tgz' -mtime +7 -delete
EOF
chmod 644 /etc/cron.d/pi-remote-accounts
```

Escape `%` as `\%` inside crontab. Restore with:

```bash
tar xzf /opt/backups/accounts-YYYY-MM-DD.tgz -C /opt/pi-remote/app/data
```

If any `*.log` files appear in `logs/`, rotate at 10 MB x 5 (main logs remain in journald):

```
# /etc/logrotate.d/pi-remote
/opt/pi-remote/app/logs/*.log {
    size 10M
    rotate 5
    missingok
    notifempty
    copytruncate
    compress
}
```

## 8. Rollback

| Component | How to roll back |
|---|---|
| Relay code | `powershell -ExecutionPolicy Bypass -File deploy\deploy-relay.ps1 -Server "root@<your-server-ip>" -Rollback` (macOS/Linux: `deploy/deploy-relay.sh --server root@<your-server-ip> --rollback`). Failed deploys automatically restore `relay.cur/` and restart; manual rollback also prefers `relay.cur/`, otherwise restores `relay.prev/` (preserving `config.json`) and restarts. The index format is additive, so `data/accounts` is never rolled back |
| Web build | `deploy-web.sh` / `deploy-web.ps1` snapshots `web/` to `/opt/pi-remote/app/web.prev/` before every deploy and auto-restores on failure. Manual rollback on the server: `cd /opt/pi-remote/app && test -d web.prev && rm -rf web.failed && mv web web.failed && mv web.prev web && chmod -R a+rX,go-w web && systemctl restart pi-remote.service`. The first deploy has no `web.prev/`; the original site is saved in `web-legacy-backup/`. Never delete `data/accounts` or `data/rooms` |
| Tokens | Revert local `.env` first, then restore `/etc/pi-remote.env` -> `daemon-reload` -> `restart`, then re-enter the old viewer/admin tokens in the browser |
| Extension | Re-run `sync-extension.ps1` (macOS/Linux: `deploy/sync-extension.sh`) with the older extension file, then restart `pi` |

**Auto-rollback**: on relay restart/permission/check failure, the script restores `relay.cur/`, re-checks HTTP 200 on loopback, and exits non-zero. If the very first deploy has no `relay.cur/`, it reports `FAIL relay_prev_missing`. On web failure, it restores `web.prev/` (falling back to `web.old/`, or instructing restore from `web-legacy-backup/`). Neither auto-rollback touches `data/accounts`, `data/rooms`, or `/etc/pi-remote.env`.

`-Rollback` does not modify `/etc/pi-remote.env` or delete `data/rooms`. Backups (`relay.prev/` and `relay.prev.1/`) rotate only after a confirmed deploy so failed deploys never overwrite them. `web.prev/` refreshes before each deploy and is moved back into place on rollback (so it is recreated on the next successful deploy).

## 9. Monitoring & Troubleshooting

```bash
systemctl status pi-remote.service
systemctl restart pi-remote.service
journalctl -u pi-remote.service -f
ss -ltnp | grep 700
du -sh /opt/pi-remote/app/data/*
ls /opt/pi-remote/app/data/accounts/admin-*/devices.jsonl
curl -s http://127.0.0.1:7002/healthz
```

The account directory grows with the number of computers and indexed sessions. Check for JSON with `ok:true` and `proto:5` at `/healthz`. A successful HTML response does not establish relay readiness.

| Symptom | Check first |
|---|---|
| Relay exits immediately on start | `journalctl -u pi-remote.service -n 50`. Most commonly `localToken`/`viewerToken` is missing, still `change-me`, or shorter than 16 chars (Section 2.1) |
| Adding device returns `admin_required` / buttons disabled | Verify `PI_REMOTE_ADMIN_TOKEN` is configured (>= 16 chars, distinct from the other two) and matches the token entered in web UI; restart relay after editing env |
| Web 403 / blank screen / lazy chunk 404 | Re-run `deploy-web.sh` (or `.ps1`); it normalizes permissions and carries over assets from the last 7 days. Check `/opt/pi-remote/app/web.prev/` and `web-legacy-backup/` |
| All web clients disconnect | `systemctl status`; check whether tokens changed; verify `ss` is still listening on `7001`/`7002` |
| Device registers but is hidden in the web UI | Check the signed-in account, the selected computer and its shared projects. Compare `auth_result.devices` with a fresh `roster.get` response. |
| Session list is empty | Check that attach is running and can read the selected folders. The per-device catalog is `data/accounts/<account>/sessions/<device>.sqlite`. Directory and file names include short ID digests. |
| `data/rooms` keeps growing | Check if `PI_REMOTE_PERSIST_TRANSCRIPTS` is set in `/etc/pi-remote.env` or a drop-in. Deploy scripts warn but will not edit it |
| Extension connects and drops | Local `PI_REMOTE_TOKEN` mismatches server `localToken`. Restart `pi` after editing `.env` |
| Page 404 / blank | Re-run `deploy-web.ps1` and check `verify.html` |
| Extension edits don't take effect | Run `sync-extension.ps1` and restart `pi` |
| UI room list is empty | Ensure `pi` is running; check `~/.pi/agent/pi-remote-sync.log`; verify `PI_REMOTE_RELAY` points to your relay |

Set `PI_REMOTE_DEBUG=1` to mirror extension logs to stderr. Set `PI_REMOTE_LOG` to override the extension log path.

## 10. Local Loopback & Serverless QR Join (Temporary Random Domain / LAN)

Without a cloud server, use one-step local setup + mobile QR join so you **never have to type a random domain or 43-character viewer token on your phone**:

```bash
# 1) One-time setup (generates relay/config.json with 3 random tokens + local .env at mode 0600)
npm install
node deploy/setup.cjs --local          # add --lan to accept phones on the same Wi-Fi

# 2) Start and print one-tap mobile join QR codes (pick one):
deploy/attach.sh --tunnel      # Recommended: starts local relay + Cloudflare temp domain, prints terminal & 127.0.0.1 QR page
deploy/attach.sh --qr          # LAN only (same Wi-Fi, needs --lan at setup): prints terminal QR & opens local 127.0.0.1 QR page
# Windows PowerShell:
#   deploy\attach.cmd --tunnel
#   deploy\attach.cmd --qr
```

You can also run the standalone relay or QR CLI directly (useful for local-only relay, Docker Compose, or third-party tunnels like `ngrok` / `cpolar` / `frp`):

```bash
npm run relay:tunnel                                           # Local relay + Cloudflare tunnel + terminal/web QR
npm run relay:qr                                               # Local relay + LAN QR
node relay/server.js --public-url https://xxx.ngrok-free.app   # Auto QR for third-party temp domain

# Existing relay / Docker: print QR codes or attach a temporary tunnel anytime:
npm run qr                                                     # Uses local config, LAN IP (and active tunnel)
node deploy/qr.cjs --web                                       # Opens local 127.0.0.1 QR page (join / App link / URL only)
node deploy/qr.cjs --tunnel --env deploy/docker/.env           # Adds Cloudflare tunnel + QR to local Docker relay
node deploy/qr.cjs https://xxx.cpolar.top                      # Generates mobile join QR for any custom temp domain
```

- **Mobile one-tap join**:
  1. **Inside Android / iOS App -> "Scan to fill"** (or pick a QR screenshot): automatically fills the temporary domain and viewer token and connects.
  2. **System camera scan**: scanning "One-tap join" opens the browser, consumes `#t=`, and immediately clears the hash via `history.replaceState` (the `#fragment` never hits HTTP proxy logs). Scanning the "App link" (`pi-remote://connect?...`) opens the installed Android / iOS App directly.
- **Privacy / screen-sharing mode**: plain terminal text never echoes the token. Pass `--url-only-qr` (`--url-only` for `deploy/qr.cjs`) or switch to "URL only" on the `127.0.0.1` QR page when sharing your screen.

To run manually using environment variables (without `relay/config.json`) in PowerShell:

```powershell
$env:PI_REMOTE_LOCAL_TOKEN = "<at least 16 chars>"
$env:PI_REMOTE_VIEWER_TOKEN = "<at least 16 chars, distinct from local>"
$env:PI_REMOTE_ADMIN_TOKEN = "<at least 16 chars, distinct from both above>"   # optional; disables pairing/revocation if omitted
```

```powershell
cd D:\pi-myself
npm install
npm run relay:qr                               # 127.0.0.1:7001 + 7002 + LAN QR (use npm run relay:tunnel when remote)
# In another terminal:
deploy\start-pi.cmd
```

macOS / Linux:

```bash
cd ~/CLI/Pi-Remote
npm install
export PI_REMOTE_LOCAL_TOKEN="<at least 16 chars>"
export PI_REMOTE_VIEWER_TOKEN="<at least 16 chars, distinct from local>"
export PI_REMOTE_ADMIN_TOKEN="<at least 16 chars, distinct from both above>"   # optional
npm run relay:qr                               # 127.0.0.1:7001 + 7002 + LAN QR (use npm run relay:tunnel when remote)
# In another terminal:
deploy/start-pi.sh
```

Local `.env`'s `PI_REMOTE_TOKEN` must match `localToken` for the extension to connect; browsers enter `viewerToken`. `start-pi.cmd` / `start-pi.sh` simply load `.env` into the `pi` process environment.

```bash
npm test            # unit / protocol tests (does not require pi)
```

End-to-end `relayRestart` requires `E2E_RELAY_RESTART` pointing to a command that restarts the local relay.

### 10.1 Local Live-Test Safety (Hard Rule)

- **Never** run `deploy/attach.cjs` directly in local live tests: it defaults to the repo-root `.env`, which may hold production relay URLs and tokens.
- Use only a **127.0.0.1 relay + temp `data/` + isolated env file**:

  ```bash
  node deploy/attach.cjs --env /tmp/pi-local-test.env   # or export ATTACH_ENV_FILE=/tmp/pi-local-test.env
  ```

- The default env stays repo-root `.env` for compatibility, printing the source and safety reminder at startup.
- **Non-localhost relays exit before connecting (exit 2)** unless `--allow-remote` is passed explicitly (which prints a prominent warning). The guard covers `attach`, `--pair`, and `--doctor` (`--doctor` only warns because it does an unauthenticated TCP probe).
- Guard self-test (no live connection): `node --test test/deploy-attach-guard.test.mjs`.

### 10.2 Personal maintenance and recovery

A personal connection has no scheduled stop. `--max-hours` is ignored for compatibility. Background Pi workers also stay open by default. Set `PI_REMOTE_IDLE_TIMEOUT_MINUTES=0` if an existing installation explicitly enables idle cleanup. For a profile-wide pause use `node deploy/attach.cjs --pause` and restore access with `--resume`. A separate service manager may have its own restart policy.

For several installed copies of Pi, set `PI_REMOTE_PI_BIN` to the intended executable in the chosen environment file. Relative values resolve beside that file. The launcher, doctor, personal setup and updater use the selected copy. Reopen the launcher after changing the selection. In a full checkout run `npm run personal -- --diagnose` to check the installation. A standalone device kit uses `node deploy/attach.cjs --doctor` with its own `--env` path.

Keep the whole device kit together, including the protocol copies, relay support modules, `deploy/lib/attach-paths.cjs` and `deploy/lib/launch-values.sh`. The supervisor handles exit code 75 for a requested restart. An update verifies the release archive and checks the combined runtime before writing. The private `.pi-remote-device.pending` record covers the changed runtime files, installed extension and restart marker. After an interruption, rerun the original attach command with the same environment and Pi profile. Preserve both the current files and the device's `component-backup/` directory if an independent edit blocks recovery. Do not publish the recovery record or logs.

A device package updates the launcher and extension. A full checkout uses `npm run personal` to build and verify the web app. `--rollback-web` restores the earlier web build only. It has no effect on the device package or Pi installation.

### Registration recovery

Run `npm run personal -- --diagnose` on a co-located installation. The read-only report distinguishes an unreadable registry from invalid data and never includes record contents or paths. A new installation may have no registration files yet. On a separate relay host, check the account directory configured by `accountsDir`. The default is `data/accounts`.

1. If the issue is temporary, check disk space, volume mounts, owner permissions and synchronization activity. Restore normal access and retry. Do not issue a replacement credential to fix a read error.
2. Before restoring data, stop the relay and save a private copy of the **entire** data directory, including the damaged files. Keep the configuration, account and device records together.
3. Restore the latest verified matching backup. `viewers.jsonl` contains registered viewers and their roles. `device-tokens.jsonl` contains device credential hashes and revocations. The relay requires a complete, private regular file for each existing registry. A missing record can change which devices still have access. Never delete suspect lines or replace a registry with an empty file.
4. If the backup predates any revocations, keep the service isolated until you have reapplied them. Review both device and viewer access. Replace the account content key when removing a former key holder's access to future encrypted content.
5. Run diagnostics again and check a trusted device before making the relay reachable. If you cannot verify the backup, keep it offline while rebuilding access from trusted records.

## 11. Security boundaries

Personal protocol 5 serves the computer channel on `7001` and the viewer channel on `7002` by default. A computer can use its paired identity, its device token, or the shared local token when the operator enables it. A viewer can authenticate with a registered key or the viewer token. Use a private connection and TLS outside loopback.

The relay can forward prompts, read requests and authorized changes to a connected computer. Review the shared project list and remote command settings. Keep account data private even when transcript persistence is off. The index can contain paths, names and first-message excerpts. The [personal data contract](../DOC/personal-data-api.md) describes authorization, encrypted content and server checks.

## 12. Acceptance Checklist (Run on Server; Scripts Do Not Replace This)

1. Unit is enabled with `enable --now`; `/etc/pi-remote.env` is mode `600` with three distinct >= 16-char tokens (`local` connects to `7001`, `viewer` authenticates on `7002`, `admin` creates pairing codes and revokes devices).
2. `deploy-relay.ps1` / `.sh` uploads all `.js` files and `protocol.json` (including `index.js`) with matching MD5; after restart, `/healthz` returns `200` with the expected `proto`. Legacy rooms remain subscribable within retention.
3. After `deploy-web.ps1` / `.sh`, `/`, `/favicon.svg`, `/verify.html`, entry JS/CSS, and one non-`index-*` lazy chunk return `200`; `web.prev/` exists when a prior `web/` was present, with readable/traversable permissions for the service user.
4. Once a live window connects, `data/accounts/admin-<hash>/devices.jsonl` and `sessions/*.jsonl` appear and stay in the KB range.
5. Generating a pairing code and running `attach --pair` stores credentials with `.env` at `0600`; revoking disconnects the device, and re-pairing restores access.
6. Backup cron is installed and a test restore has been verified.
7. Comparing `du` across two days confirms `data/rooms` does not grow.
8. Windows deploy scripts match `.sh` verbatim, but have only been statically checked without `pwsh`; on the first Windows deploy, verify both success and failure/auto-rollback output paths.

## 13. Notes

- `data/rooms/*.jsonl` and `data/accounts/` are runtime data, not source code (same for local `data/` under `npm run relay`).
- Tests live in `test/`.
- The legacy gateway was replaced by `relay/` and archived under gitignored `backup/`.

## 14. Off-Page Notifications (webhook -> ntfy)

The relay includes a notification dispatcher (`relay/notify.js`): when the page is closed or your phone is locked, `turn_done`, `turn_error`, and `dialog_waiting` events can be pushed via webhook using ntfy's **JSON publish semantics** -- the topic is split from the last path segment of the configured URL and POSTed to the site root with `topic`, `title`, `message`, `priority`, and `tags` in the JSON body (`dialog_waiting` uses highest priority). Do not POST JSON directly to `/<topic>`: ntfy treats that as plaintext and drops title/priority. Works independently from in-app toasts and sounds.

### Configuration (Two Keys, Server-Side Only)

```ini
# /etc/pi-remote.env (chmod 600), or matching key in relay/config.json (env wins)
PI_REMOTE_NOTIFY_WEBHOOK_URL=https://ntfy.example.com/<topic>
```

```json
// relay/config.json (gitignored)
{ "notifyEvents": { "turn_done": true, "turn_error": true, "dialog_waiting": true } }
```

- **The webhook URL itself is a secret** (the ntfy topic acts as a password): keep it only in server env / `config.json`, never in repo files, scripts, or docs.
- Disabled by default: missing URL disables the channel completely; even with a URL set, each event in `notifyEvents` defaults to `false` until explicitly enabled. Restart relay after changes.
- Temporary disable: setting `PI_REMOTE_NOTIFY_WEBHOOK_URL=` (empty string) overrides `config.json` without editing the file, or flip all three event flags back to `false`, then restart relay.
- Failed sends log one line (without printing the URL), do not retry, and never block the main flow.

### Receiver: Two ntfy Options

1. **ntfy.sh public service (zero setup)**: install the ntfy App -> subscribe to a long random topic -> set `PI_REMOTE_NOTIFY_WEBHOOK_URL=https://ntfy.sh/<same-topic>`. Anyone who learns the topic can publish to it, so keep it long, random, and server-side only. Trade-off: metadata (title/session name) transits a third party.
2. **Self-hosted ntfy (co-located with relay; data stays on your server)**: run the single Go binary under systemd following official `server.yml` docs, bind localhost behind Caddy TLS + access control (never expose unauthenticated publishing), and set `https://<your-domain>/<topic>`.

Switching later from Option 1 to Option 2 requires changing only `PI_REMOTE_NOTIFY_WEBHOOK_URL`.

### Self-Test (Run on Server with Real URL; Never Commit Real URL)

```bash
curl -s -X POST 'https://ntfy.example.com/' \
  -H 'content-type: application/json' \
  -d '{"topic":"<topic>","title":"Pi-Remote · Test","message":"webhook self-test","priority":3,"tags":["white_check_mark"]}'
# Follows ntfy JSON publish semantics: POST to site root with topic in the JSON body.
# Receiving this in the mobile ntfy App confirms connectivity; then enable the three flags,
# restart relay, close the web page, and finish a turn to verify "turn_done".
```

## 15. Serverless Mode (Local Relay + LAN + Cloudflare Tunnel)

Use pi-remote with no cloud server: the relay runs on your own computer and `attach` starts and manages it automatically. On the same Wi-Fi your phone connects over LAN; away from home, a Cloudflare quick tunnel temporarily exposes the viewer port. Server mode (Sections 1-14) and serverless mode coexist; whichever URL `.env` points to selects the mode.

**Prerequisites**

- Node >= 22.18 (same requirement across device bundles);
- `pi` installed (`npm install -g @earendil-works/pi-coding-agent`);
- `cloudflared` (only needed for remote tunnels): no manual install required -- `attach` downloads a pinned official release and verifies its SHA256 hash on first use (system-installed binary takes precedence).

**Four Steps**

```bash
# 1) One-time setup: generates local relay config (relay/config.json with 3 random tokens)
#    and device .env pointing at ws://127.0.0.1:7001. Refuses to overwrite unless --force (rotates tokens).
#    Add --lan for step 3. Remote bash/shell then start disabled; --allow-remote-exec enables them.
node deploy/setup.cjs --local

# 2) Open the attach window (Windows: deploy\attach.cmd; macOS/Linux: deploy/attach.sh)
#    Local mode starts the relay and waits for readiness before letting the extension connect.
deploy/attach.sh

# 3) Same Wi-Fi: scan the LAN QR code (or use attach --link) to link the device;
#    to just open the viewer on mobile, use attach --share.

# 4) Away from home: enable the tunnel (or run attach --share --tunnel).
#    Each start generates a fresh public URL and QR code.
```

New setups accept this computer only. `--lan` at setup opens the viewer port on all interfaces; an existing setup can use `npm run personal -- --lan` to open one trusted address. Existing `relay/config.json` files keep their settings. If relay logs warn about missing `web/` assets, API calls still work while mobile pages return 404 -- reinstall the full bundle.

**Security Notes (Read First)**

- **Port `7002` only**: only the viewer port is tunneled; local channel `7001` stays bound strictly to `127.0.0.1` and never leaves this computer.
- **URL is the address; token is the key**: knowing the tunnel URL shows only the login screen without `viewerToken`. Existing viewer protections (disconnect on error, 30s lockout after 10 failures, unauthenticated connection cap) apply behind the tunnel.
- **Cloudflare terminates TLS at the edge**: phone -> Cloudflare is HTTPS; traffic is decrypted at Cloudflare's edge and tunneled back to your machine -- inherent to quick tunnels.
- **Close window, stop everything**: closing `attach` (or Ctrl-C) stops the relay and tunnel it spawned, leaving no background processes.
- **URL changes on every restart**: quick tunnels are ephemeral by design; re-scan or share the new URL after restarting. Tunnel failures do not affect LAN access.

## 16. Remote Controller Devices & Web QR Sharing (v2.2.2)

Starting in `v2.2.2`, the relay (`relay/controllers.js`) tracks live remote controllers (Web, phone, tablet, and native Android/iOS Apps) and splits **Settings > Devices** into two sections:

- **Top (My Devices · Pi Hosts)**: machines running `pi`, with **Add Device** pairing at the bottom.
- **Bottom (Remote Controllers)**: live count (`Web` / `Phone` / `Tablet`) and list (no IPs, raw UAs, or tokens exposed), with **Add Controller** at the bottom to display QR codes (**One-tap join** / **App link** / **URL only**, plus copy link and save PNG).

### Advertising a Public / Temporary URL (`PI_REMOTE_PUBLIC_URL` / `publicUrl`)

So browsers opened at `http://127.0.0.1:7002/` can still generate mobile-reachable QR codes by default, the relay prioritizes advertised URLs as follows:

1. **Live tunnel URL**: when started via `npm run relay:tunnel` (`node relay/server.js --tunnel`) or `node relay/server.js --public-url <URL>`, pushes the new URL live to all connected controllers.
2. **Explicitly configured URL**: `PI_REMOTE_PUBLIC_URL=https://<domain>` in `/etc/pi-remote.env`, or `"publicUrl": "https://<domain>"` in `relay/config.json` (for reverse proxies / fixed domains).
3. **Local serverless tunnel**: if `attach --tunnel` is running locally, automatically reads the live temporary tunnel URL.
4. **LAN IPv4 address**: auto-detects physical LAN interfaces (filtering `127.*`, `169.254.*`, and `198.18.0.0/15` proxy TUN fake IPs) for same-Wi-Fi scanning; users can also type any custom temporary domain directly in the web QR panel.
