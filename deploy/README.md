# Deploy and operate a private personal relay

For Pi and a viewer on the same computer, start with [personal setup](../README.md#personal-setup-on-this-computer). This guide covers a separate personal service. A [private team](../DOC/90-private-team-mode.md) uses its own server, database, member keys and administration API. A personal administrator token cannot sign in to a team.

## 1. System Topology

| Component | Default endpoint | Who connects |
| --- | --- | --- |
| Computer channel | `ws://127.0.0.1:7001` | The Pi extension and the attach launcher |
| Viewer channel | `http://127.0.0.1:7002` | Browser, Android or iOS app, using the same origin for WebSocket |
| Personal systemd unit | `/opt/pi-remote/app` | Local service account `pi-remote` |
| Private team | Separate service on port `8443` | Each member enters their own server address and login key |

Personal clients require [protocol 5](../protocol/v5.json). Update the relay, host extension and clients together. Keep the original data until the new service has been verified. See [Linux installation and commissioning](../DOC/30-server-ops.md) and [Docker Compose](docker/README.md).

### 1.1 Private access and TLS

Without explicit settings both personal listeners stay on loopback. If upgrading a direct installation that relied on an implicit all-interface listener, configure private access before the move. Check `localHost` and `viewerHost` in `relay/config.json` and any `PI_REMOTE_LOCAL_HOST` or `PI_REMOTE_VIEWER_HOST` overrides. Explicit addresses are preserved.

For a computer on a different machine, forward its connection over SSH. On the computer running Pi, use the following command with a trusted SSH host alias.

```sh
ssh -N -L 127.0.0.1:7001:127.0.0.1:7001 -L 127.0.0.1:7002:127.0.0.1:7002 private-relay
```

Point the launcher at `ws://127.0.0.1:7001` and use `http://127.0.0.1:7002` in a browser on that computer. Choose free local ports if necessary. For phones, terminate HTTPS and WebSocket traffic on a private network and proxy to the viewer only. Keep both raw ports off the public internet. Treat a viewer login as permission to interact with a tool-enabled computer.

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

### 1.3 Trusted LAN

- For a local installation, use [the LAN setup command](../README.md#connect-a-phone-on-trusted-wi-fi). For a separate relay you can explicitly bind `PI_REMOTE_VIEWER_HOST` to a trusted private address. Then `http://<lan-ip>:7002` can work directly. Plaintext `ws` exposes `viewerToken`, session contents, and remote commands to anyone sniffing the same Layer-2 network. Public Wi-Fi, shared housing networks, and untrusted routers should not be treated as trusted LANs.
- LAN-only does not eliminate risk: `viewerToken` allows prompting a tool-enabled `pi`. Never port-forward `7002` on your router. For cross-network personal access, prefer WireGuard, Tailscale, or SSH tunneling so transport encryption is handled at the link layer with no relay/UI changes.
- If terminating TLS yourself, use Caddy/Nginx for `https` and proxy WebSockets to `127.0.0.1:7002` (the backend does not need to listen publicly). Use a real domain or trusted CA; for self-signed LAN IP certificates, install and trust the CA on your phone first rather than bypassing browser warnings.
- Once the page is served over `https://`, WebSockets must use `wss://` or browsers will block them as mixed content. The same applies to `7001`: loopback by default, SSH tunnel across networks, or `wss` reverse proxy if exposed publicly.

## 2. systemd and credentials

Use [pi-remote.service](pi-remote.service) with a dedicated `pi-remote` user and group. The unit runs `/usr/local/bin/node relay/server.js` with a private umask. It can write to `/opt/pi-remote/app/data` and `/opt/pi-remote/app/logs`. Check runtime paths and service ownership before first start. Leave secrets out of the unit and Git.

Create `/etc/pi-remote.env` as a root-owned file with mode `0600`. Generate three independent secrets with a password manager. Use at least 16 characters each. The example describes the fields, and the values must be replaced before use.

```dotenv
PI_REMOTE_LOCAL_TOKEN=REPLACE_LOCAL
PI_REMOTE_VIEWER_TOKEN=REPLACE_VIEWER
PI_REMOTE_ADMIN_TOKEN=REPLACE_ADMIN
```

### 2.1 Sign-in and administration

- `PI_REMOTE_LOCAL_TOKEN` is for shared computer login when enabled. Give remote computers individual pairing credentials. With every computer paired, set `PI_REMOTE_ALLOW_LEGACY_LOCAL=0` to turn off the shared login.
- `PI_REMOTE_VIEWER_TOKEN` is for the personal viewer. A registered viewer can also use its own identity.
- `PI_REMOTE_ADMIN_TOKEN` authorizes privileged operations such as pairing and managing registered identities. It cannot sign in as a viewer. Set a strong separate token before enrolling devices. A missing or short administrator token leaves token-based administration unavailable.
- For stricter private installations, set `PI_REMOTE_REQUIRE_ADMIN_FOR_COMMANDS=1` and `PI_REMOTE_REQUIRE_ADMIN_FOR_STT=1`. Review [command permissions](../protocol/relay-sync.md) and test with both a normal viewer and an administrator. The personal defaults leave these additional requirements off.
- To disable shell and Bash access centrally, set `PI_REMOTE_DISABLE_SHELL=1`. Check the permissions of the running Pi account as well.

### 2.2 Changes to the unit and environment

Server deployment replaces the service definition. Put local systemd policy in a drop-in. Keep a single authoritative set of secrets and remove conflicting overrides after saving a private rollback copy. Restart the service after environment changes. Reload systemd when the unit or drop-ins change.

### 2.3 Verify the SSH host before deploying

The deployment scripts use strict host key checking and `deploy/known_hosts`. Verify the server fingerprint through a trusted console, then put the matching known-hosts entry for the name you actually use in that file. Unverified output from a network key scan cannot establish the server's identity.

## 3. Initial Cloud Setup

Follow the [Linux operator guide](../DOC/30-server-ops.md) for a new systemd machine. Start from a complete trusted release. The relay update script requires an existing installation including its dependencies, service directories, credentials and Node.js 22.18 or newer. Back up both data directories before changing an existing service.

### 3.1 Docker Deployment (Optional Alternative to systemd)

Use the [Docker Compose guide](docker/README.md) to create the local configuration, build the relay and check its health. The new template binds both ports to loopback. Set `PI_REMOTE_VIEWER_BIND` to your computer's private IPv4 address for a trusted LAN. Missing and blank values now select loopback, including on upgrade.

The relay's data lives at `/app/data`. Follow the [backup and recovery instructions](docker/README.md#back-up-and-restore) to archive the volume actually mounted by Compose and check a restored copy before switching.

## 4. Updating an existing installation

Use a trusted SSH alias with the deployment privileges required by the server. The examples use `private-relay`. Both clients require a trusted host key in `deploy/known_hosts`. Web updates verify the running viewer on the **server’s loopback listener** by default. There is no need to expose port 7002 or open a local SSH forward for that check.

| Component | PowerShell | macOS or Linux |
| --- | --- | --- |
| Relay and systemd service | `.\deploy\deploy-relay.ps1 -Server private-relay` | `bash deploy/deploy-relay.sh --server private-relay` |
| Viewer assets | `.\deploy\deploy-web.ps1 -Server private-relay` | `bash deploy/deploy-web.sh --server private-relay` |
| Local Pi extension | `.\deploy\sync-extension.ps1` | `bash deploy/sync-extension.sh` |
| Local device diagnostics | `node deploy\attach.cjs --doctor` | `node deploy/attach.cjs --doctor` |

Check the dependencies and the matching client builds first. The relay scripts use the manifest in `deploy/relay-files.txt` and verify a SHA-256 checksum before installing the staged service and code under a deployment lock. They require an existing working Node.js installation and production dependencies. They do not refresh the maintenance tools, so keep a full matching release available separately.

Keep credential assignments out of the service file, including comments. If a relay upload fails,
the installer tries to remove that transfer’s partial archive over SSH. If the connection is down,
check the exact filename reported in the warning in the deployment account’s home directory.

Both installers check the server’s loopback viewer. They use `PI_REMOTE_VIEWER_PORT` in the remote
environment first, then the same setting in `/etc/pi-remote.env`, then the numeric `viewerPort` in
`relay/config.json`. The default is 7002. Keep the port consistent with the running service.
The relay installer needs a complete HTTP 200 response from `/healthz` with `ok: true` and
`proto: 5` before confirming an update. A failed check triggers rollback to the previous
installation. A manual rollback accepts the restored service’s protocol version.

### Updating and recovering the viewer

Run from the source checkout with the UI dependencies installed (`npm --prefix ui ci`). A local build
check works without server access.

```sh
bash deploy/deploy-web.sh --plan
```

The PowerShell equivalent is `.\deploy\deploy-web.ps1 -Plan`. Both use the same Node.js client.
The Linux server needs the normal relay runtime, a writable application directory, `flock`, `tar` and
`sha256sum`. Use the site’s deployment account. The client builds into a private temporary directory,
checks the packaged files and sends them over one SSH connection. The remote installer verifies both
uploads and takes the same directory lock as a relay update. Account files, conversations and systemd
configuration stay untouched.

For a viewer-only update, an explicit remote environment port skips reading the service’s private
settings. For a reverse proxy or a server
that binds only to a specific interface, pass `--viewer-base https://viewer.example` or
`-ViewerBase https://viewer.example` to verify from the deployment computer. Use a credential-free
URL without a query string or fragment. Verification checks that the viewer build and the running relay both use protocol 5. It compares the
actual bytes of the HTML, entry scripts, stylesheets, icon, test page, a lazy chunk and referenced
web workers with the build.
A response containing a fallback page or a stale script fails verification.

Open `verify.html` on the deployed viewer to check the relay and static assets from a browser. These
checks run without credentials. A stale viewer, a missing protocol marker or a failed asset check
keeps sign-in disabled. Once both checks pass, enter a viewer token in the optional sign-in field.
The page sends it only over the current relay’s WebSocket and clears it after submission. Use your
trusted HTTPS address or a loopback connection. Never put a token in a deployment command or URL.

On success, `web.prev` holds the previous site. Recent hashed assets remain available for seven days
from their modification time so open tabs can finish loading. A failed check restores the original
viewer. To undo a completed deployment, use `--rollback` (`-Rollback`). To recover an interrupted
one without uploading another build, use `--recover` (`-Recover`).

```sh
bash deploy/deploy-web.sh --server private-relay --recover
bash deploy/deploy-web.sh --server private-relay --rollback
```

These are separate operations. Run only the one that matches the state of the deployment.
A normal update also resolves an unfinished change first. If another operator replaced the directory,
the recovery check stops and preserves both copies for inspection.

If storage or permissions block recovery, keep `.web-pending/`. The viewer may still show the
unconfirmed version. Restore write access and free space, then run `--recover` before redeploying.
The installer leaves local permissions on the saved viewer unchanged.

Keep the private `.pi-remote-web.json` file in the application directory. It records which viewer
builds the installer can verify. If the receipt file is damaged, restore the original file before
rolling back. A changed or damaged recorded build blocks rollback until you restore the original
files or deploy a fresh build. A restored copy of `web.prev` must still match its recorded files
and permissions. A previous site without a receipt still needs the protocol 5
build marker and must pass the package and HTTP checks. Deploy a matching build if the marker is
missing. When rotating a modified or unrecognized copy, the installer reports a private `web-saved-*`
directory outside `web/`. Review it for any local files you want to keep. If a file changes in
the new viewer during verification, the installer restores the original site and keeps the edited
copy for review.

### 4.1 Linux device kit

Use the SSH alias for the regular Linux user who runs Pi. Set up `deploy/known_hosts` as described above. The remote computer needs Bash, GNU coreutils, tar, `flock`, Node 22.18 or later and npm. Use a separate installation directory for the kit. Keep project files, server data and full source checkouts elsewhere.

For a device with no npm registry access, run the push command from an extracted device release. It carries the original `ws` archive. The installer checks the archive against the lockfile and uses a temporary offline cache before activating the new version. If the archive is damaged, extract a fresh release. Recovery works without npm.

If the SSH login path has no Node executable, the installer checks the device user’s nvm versions
using the same selection as `device.sh`.

1. Finish active work and stop the device launcher. Keep Pi closed while its extension changes.
2. From your checkout, run `bash deploy/linux/push.sh --server private-device`. The default destination is `~/pi-remote` on the device. Select a different absolute directory with `--dir`. When connecting through a privileged account, pass `--user` with the regular device user’s name.
3. Follow the instructions printed on success. Pair only a new device. On an upgraded device, run `deploy/linux/device.sh doctor` before reconnecting. The command checks the existing registration with the relay.

The installer streams a checked archive and installation script in one SSH connection. It takes a device lock, unpacks a private candidate and uses the device’s configured npm registry. Dependencies install with lifecycle scripts disabled before the local configuration is copied. The device keeps its `.env`, paired identity and pause setting. External identity files stay in place. Check any unexpected links or overlapping paths on the device before retrying.

Keep the Pi profile and session history outside both the kit and `<dir>.releases/`, including any
links used to reach them. For a custom location, use absolute paths for `PI_CODING_AGENT_DIR` and
`PI_CODING_AGENT_SESSION_DIR` in the device account. A relative profile path resolves from the SSH
login directory during deployment. Use stable locations for external identity and launcher state files.
A path under `<dir>.releases/previous` changes with each update.

The private `<dir>.releases/previous` directory holds the prior kit, which can contain credentials. Clean older copies with redundant configuration can be removed automatically. Review retained `saved-*` and `failed-*` directories privately. An existing `.prev`, `.prev.1` or `.failed` from a different installer is left untouched.

If SSH exits mid-update, keep `<dir>.releases/pending` and the Pi profile intact. Run `bash deploy/linux/push.sh --server private-device --recover` with the same user, directory and profile. Recovery transfers the current installer over SSH and needs no npm registry. It finishes a confirmed change or restores the previous kit. If another operator has replaced the installation, resolve the conflicting copies first.

`deploy/setup.cjs` generates a template only when `.env` is missing; **it refuses to overwrite an existing `.env`** (which holds device ID, device token, allowlist, and launcher settings). Edit `.env` directly to change only the relay URL, or pass `--force` to recreate from template.

The viewer packager sets `COPYFILE_DISABLE=1` on macOS to keep AppleDouble metadata out of the upload.

For a protocol change, stop the launchers and back up the service. Deploy the relay and web client together. Update each Pi host, restart Pi, and update the mobile app before reconnecting it. Use the private viewer URL to check `/healthz` and the home page. A web deployment via these scripts also supplies `/verify.html`. Do not put a login token in a URL.

### Extension recovery

Check the Pi profile on the computer that runs Pi. Its root is `PI_CODING_AGENT_DIR` or, by default, `~/.pi/agent`. The private `.pi-remote-extension.json` receipt tracks the installed entry and its managed runtime. Keep it with the profile. An unknown file, manual edit or mismatched receipt can stop setup. Review the files before deciding which copy to keep.

| Task | Command |
| --- | --- |
| Inspect the active setup in a full checkout | `npm run personal -- --plan` |
| Preview replacement without changing files | `npm run personal -- --replace-extension --plan` |
| Replace a conflicting copy in a full checkout | `npm run personal -- --replace-extension` |
| Replace it using a complete device kit on macOS or Linux | `bash deploy/sync-extension.sh --replace-extension` |
| Replace it using a complete device kit in PowerShell | `.\deploy\sync-extension.ps1 -ReplaceExtension` |

Close Pi and the launcher before replacing or restoring files. Use only the command for your installation. A replacement saves the conflicting files in a private `pi-remote-extension-backup-*/` directory under the profile root. The files have `.bak` suffixes and are outside the extension search path. The single-file installer cannot replace a conflicting extension.

**To restore a backup**, follow its `RESTORE.txt`. Move the current `extensions/pi-remote-sync.ts`, `extensions/.pi-remote-sync.cjs` and `.pi-remote-extension.json` somewhere private outside the extension directory. Copy back only the files listed as present in that backup. Keep previously absent files absent. Restart Pi and check which version loaded.

**If an update was interrupted**, keep `.pi-remote-extension.pending` in the profile and `.pi-remote-device.pending` in the installation directory if present. Free any missing disk space and run `npm run personal` from the same checkout with the same profile. For a device kit, first run `node deploy/attach.cjs --help` to resolve a pending component update, then run the normal sync script without a replacement flag. Neither `--plan` nor `--check` repairs an interrupted update. A component update that needs the receipt can stop before switching if the requested package lacks support for restoring it.

## 5. Data Directories

| Location under the application directory | Contents |
| --- | --- |
| `data/accounts/index.jsonl` and account subdirectories | Accounts, device and viewer registrations, permissions, device token hashes, preferences, delivery receipts, schedules and inbox state |
| `data/accounts/<account>/sessions/<device>.sqlite` | Per-computer session metadata, titles, paths and search data, which can include unencrypted first-message excerpts |
| `data/rooms/` | Transcript ownership, profiles and any persisted history with its numbered segments |
| `logs/` and the system journal | Operational information that may contain private names or paths |

Transcript persistence defaults to off. Set `PI_REMOTE_PERSIST_TRANSCRIPTS=1` to retain relay transcripts. The default room retention is 30 days. These settings do not erase account records or control Pi's own session files. Scheduled prompts can be stored in plaintext even when transcript persistence is off. Keep both data directories private.

`PI_REMOTE_ACCOUNTS_DIR` and `PI_REMOTE_DATA_DIR` select the account and room directories respectively. The corresponding config keys are `accountsDir` and `dataDir`. Use absolute paths for custom locations. Adjust the systemd write allowlist when moving outside `app/data`. Run one writer per pair of directories. Keep the hidden profile marker and all profiles together. A valid old per-device JSONL catalog can be imported when the current relay opens it. Keep a copy of the original before the first start.

## 6. Token Rotation

Generate a fresh independent value for the affected credential. Update the private server environment and restart the service. Then update only the corresponding clients.

- A launcher using the shared local token needs the new `PI_REMOTE_TOKEN`. Individually paired computer keys and device tokens have their own lifecycle.
- A viewer using the shared viewer token needs to sign in again. Review registered viewer identities separately.
- An administrator uses the new secret for the next privileged action. Review delegated administrator identities separately.

If a credential was exposed, revoke affected identities and replace the secret. Do not restore the exposed value during a code rollback.

### 6.1 Device Pairing, Revocation, and `.env` Permissions

- Creating pairing codes and revoking devices in the web UI both require `adminToken`. Missing or wrong tokens return `admin_required` without performing the action or leaking whether an admin token is configured.
- Local pairing: Windows `node deploy\attach.cjs --pair XXXX-XXXX`, macOS/Linux `deploy/attach.sh --pair XXXX-XXXX`; pass `--relay ws://127.0.0.1:7001` if `.env` has no relay URL yet. Writes `PI_REMOTE_DEVICE_ID` and `PI_REMOTE_DEVICE_TOKEN` without printing the token.
- QR link (added in v2.0.1, alternative to `--pair`): run `attach --link` (Windows: `node deploy\attach.cjs --link`). It requests a pairing code from the relay, prints a QR code, full URL, and verification code in the terminal, and opens a local browser page showing the same code. Scanning on mobile (or entering the code on the landing page) opens a confirmation screen showing device name, platform, and 2-digit check digits; approving with `adminToken` delivers credentials back over the waiting socket using the same persistence and `0600` rules as `--pair`. Codes share the 10-minute single-use table and are invalidated if `attach` disconnects. Use a matching launcher and relay.
- Both `attach --pair` and `--init` restrict `.env` permissions to **`0600`** (created as `0600`, existing broader modes tightened via `chmod`). If tightening fails, the command errors out rather than leaving secrets readable by other local users. Never store `adminToken` in `.env` or pass it as a CLI flag.
- Revoking a device disconnects it immediately; re-pair with a fresh code via `attach --pair`, then restart `pi` so the extension reads the updated credentials.
- Generate a local `.env` using `node deploy\setup.cjs ws://127.0.0.1:7001` from local `PI_REMOTE_LOCAL_TOKEN` or `relay/config.json`. Start `pi` in your project directory via `deploy\start-pi.cmd` (macOS/Linux: `deploy/start-pi.sh`). `.gitattributes` keeps `start-pi.cmd` as CRLF and `.sh` as LF.
- Multiple devices can share the same `localToken`, but **each device must have its own `PI_REMOTE_DEVICE_ID`**: run `attach --init` on each new computer instead of copying another machine's `.env`, or their attach windows will kick each other offline (`device_replaced`).

## 7. Backups

For [Docker](docker/README.md#back-up-and-restore) and [team servers](../DOC/90-private-team-mode.md) use their separate procedures. For a personal service, save both configured directories in the same operation. Use the full installation or matching release archive and Node.js 22.18 or newer. These commands do not run setup or start a listener.

1. Close Pi and stop automatic sharing with `node deploy/attach.cjs --stop` when using a co-located launcher. For systemd, stop `pi-remote.service`. Stop other writers including file synchronization. If a disk is damaged, save a private copy of all original files, including any SQLite journals, before trying repairs.
2. Choose a private parent outside the installation, web roots and shared projects. Run as the owner of the data. Use a new destination for each attempt. The service account must be able to write the private parent.
3. Run the backup, then store its printed SHA-256 separately. Replace `SAVED_SHA256` in the verification and rehearsal commands. Relative paths resolve from the installation containing `deploy/personal.cjs`.

```sh
node deploy/personal.cjs --backup=../private-copy
node deploy/personal.cjs --verify-backup=../private-copy --expect=SAVED_SHA256
node deploy/personal.cjs --restore-backup=../private-copy --expect=SAVED_SHA256 --out=../rehearsal
```

By default the tool reads the current process environment and `relay/config.json`. A systemd environment file is not automatically loaded in an operator shell. Add `--data=/absolute/path/to/data` to the backup command for a root containing `accounts/` and `rooms/`, or supply the two directory variables from Section 5 for split storage. Each operation accepts `--json` and emits counts and a fingerprint without file paths or conversation contents.

The tool acquires both relay locks before copying. It checks registrations, the transcript owner marker when present, scheduled messages, session catalogs, pending relay removals and operation receipts. It verifies the copy against a fingerprint over paths, bytes and rounded file modification times. Keep empty directories, hidden files and timestamps when moving a backup. A fingerprint stored with the copy cannot prove who created it. Keep an independent trusted value and protect the copy with private encrypted storage.

The `pendingRemovals` count covers sessions whose removal Pi has already confirmed. A restored relay will finish cleaning up its own copies. It will not ask Pi to delete the files again. If a cleanup journal cannot be verified, keep the original `pending-removals.json` with its account directory and check for an interrupted copy before retrying.

Keep all files in a transcript directory together. Ordinary logs use `<id>.jsonl`. If a session ID ends in a dot and four digits, its active log uses `<id>.~.jsonl`. For example, `notes.0001.~.jsonl` holds the latest messages for `notes.0001`, while `notes.0001.jsonl` can be a sealed segment of `notes`.

Older installations could use the same filename for both. If the segment index is missing, belongs to a different room or gives a different byte count, explicit cleanup stays pending. Stop the relay and preserve the directory before making changes. Check the original Pi history and a verified backup for the matching log and `.index.json`. Avoid renaming or deleting a file on the strength of its name alone.

The relay creates `accounts/operations.sqlite` on the first file or settings edit. A backup can contain a pending receipt. After recovery, check the current state on the computer before repeating an edit whose result is unknown. If verification reports damaged receipts or an outstanding journal, preserve the database and its journal together. Use a verified copy for recovery.

Back up the original Pi sessions, Pi configuration, installation settings, private credentials and browser identities separately. Keep the release used to make the backup. A failed copy can contain private data. Keep it isolated and retry with a fresh destination. Never point the relay into the backup itself or remove an incomplete-restore marker.

If a restore cannot confirm its final write, leave the destination offline. The tool tries to put back the incomplete-restore marker. A persistent disk error can prevent that write. If you see `restore_uncertain`, keep the folder private even if it has no marker. Resolve the storage fault, verify the original backup and restore into a new directory.

### Check stored conversations

A backup can faithfully reproduce a log that was already incomplete when copied. For an offline check after a storage outage, run this command with the fingerprint you saved separately.

```sh
node deploy/personal.cjs --verify-backup=../private-copy --expect=SAVED_SHA256 --check-history --json
```

The verifier counts stored Pi messages, compares checkpoints with the preceding records and checks sequence numbers across numbered segments. Remote echoes advance the sequence without increasing the message count. The scan uses the same file reads as backup verification. It never opens a live relay or prints paths, session names or message contents.

- `backupVerified: true` means the backup matched the recorded fingerprint. `history.needsReview` counts affected transcripts. Exit status 1 with `history_needs_review` means the copy matched but at least one transcript needs attention. Preserve the original and the backup. Compare the conversation with Pi or an earlier verified copy before recovery.
- An unfinished line, unreadable record, broken sequence, missing intermediate segment or inconsistent checkpoint needs review. A single record larger than 16 MiB is skipped and flagged. This check reads log structure without decrypting sealed messages or repairing files.
- Zero transcripts can be normal when transcript storage was off. A clean sequence cannot establish whether earlier history or an unwritten final message was lost. Keep the original Pi files separately.

### Scheduled messages on recovery

A normal restart resumes active schedules. On a restore, the tool verifies a byte-for-byte copy first. It then marks active messages as `held` in the new copy, verifies their tables again and reports the number awaiting review. The backup keeps its original schedules. When this changes the copy, JSON output includes both `backupSha256` for the original and `sha256` for the recovered data. A fingerprint from the backup is never a claim that a message still needs to be sent.

Open each affected session and review the earlier delivery in Pi. Dismiss any message no longer needed. To send a message again, expand it in the queue and choose a new time or interval. Replacing it commits a fresh schedule and closes the earlier one together. An old browser request cannot silently resume a held message. The backup must be restored through the tool for this protection to apply.

### Switch to a verified copy

A restore prepares `accounts/` and `rooms/` under the new output directory. It leaves the running configuration and original data alone. Check the copy on an isolated machine with no computers connected. Review both viewer and device access, grants that may have since been revoked, and scheduled messages that may already have run. An earlier receipt ledger cannot establish what happened after the backup.

Keep the service stopped while switching. On the standard layout, move the original `data/` to a new private location outside the application on the same filesystem. Move the verified output directory into place as `data/`. Check the owner, permissions and systemd write paths. For a custom layout, set both directory variables to the recovered pair instead. Start on loopback, confirm the intended account and permissions, and reconnect one trusted computer. Check the expected session and a new reply before enabling other connections. Keep the original until satisfied.

## 8. Rollback

A component rollback changes code only. Check the data format and client protocol before starting older code. If a data migration occurred, restore a matching pre-upgrade copy into a **new directory**. Keep any newer data for reconciliation. Do not combine registration files, schedules or queued operations from separate snapshots.

For the relay, run `bash deploy/deploy-relay.sh --server private-relay --rollback` or
`.\deploy\deploy-relay.ps1 -Server private-relay -Rollback`. A manual rollback restores the previous
code and service definition. It keeps the current `relay/config.json`, including an intentional
removal. If the older release fails to restart or pass its health check, the installer attempts to
restore the release that was running. Check the command result before trying another update.

If an interrupted swap leaves `relay.cur`, keep that directory intact. The rollback command uses
it before `relay.prev`. If recovery fails, check free space, file permissions and service logs
before retrying. Keep a private copy of the installation before repairing files manually.

A web deployment keeps a previous build when available. For a local personal installation, `npm run personal -- --rollback-web` changes only the web build. Restore the matching extension and restart Pi. Recheck the service on loopback after each change.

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
| Extension changes don't appear | Check the active Pi profile, run the normal sync script and restart Pi. For conflicts see [extension recovery](#extension-recovery). |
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
npm run relay:qr                               # LAN QR when LAN access is enabled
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
npm run relay:qr                               # LAN QR when LAN access is enabled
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

A device package updates the launcher and extension. A full checkout uses `npm run personal` to build and verify the web app. `--rollback-web` requires the previous local build to be verified for the running protocol. It restores only that web build. It has no effect on the device package or Pi installation.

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

## 12. Acceptance Checklist

1. Confirm the unit runs as the service user. Check the permissions on the private environment file and the two writable directories.
2. Confirm the two listeners use the selected addresses, and the viewer returns HTTP 200 with `ok: true` and `proto: 5` at `/healthz`.
3. Load the home page and a lazy-loaded view. Sign in with the intended identity. Pair a test computer and confirm its shared projects. Confirm a viewer without administrator rights cannot perform protected actions when enforcement is on.
4. Send one test message. Refresh the viewer, restart the relay and check that the same message appears once. Open the saved catalog while the computer is offline. Reconnect the computer to read the original Pi history.
5. Rehearse recovery to a separate directory. Verify the backup fingerprint and review the access and scheduling state of the recovered copy.
6. Check disk space, the journal, outstanding delivery warnings and the configured retention policy. Keep the original deployment and data until these checks pass.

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
