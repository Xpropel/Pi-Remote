# Run a private personal relay on Linux

This guide is for one personal account using a separate server. If Pi runs on the same computer as your viewer, start with [personal setup](../README.md#personal-setup-on-this-computer). A [private team](90-private-team-mode.md) uses separate membership, storage and services. Docker users can follow [the Compose guide](../deploy/docker/README.md).

## 1. Plan access

The Pi extension and attach launcher initiate outbound WebSocket connections to the computer port, normally `7001`. Browsers and phones load the viewer and use its WebSocket on `7002`. Both default to loopback. Do not expose these raw listeners to the public internet. The viewer can send prompts to a tool-enabled Pi process.

For a separate computer, forward both ports through a trusted SSH alias. Run this on the computer hosting Pi.

```sh
ssh -N -L 127.0.0.1:7001:127.0.0.1:7001 -L 127.0.0.1:7002:127.0.0.1:7002 private-relay
```

Use `ws://127.0.0.1:7001` for the launcher and `http://127.0.0.1:7002` on that computer. For phones, use a private HTTPS endpoint such as Tailscale Serve that proxies the viewer port and supports WebSocket upgrades. Leave the computer port private. See [network options](../deploy/README.md#1-system-topology).

## 2. Install a fresh server

Use a trusted **relay** release ZIP with prebuilt `web/` assets, Node.js 22.18 or newer and npm. Install the runtime using a trusted package source and verify `node --version`. The service needs a stable absolute Node path outside a personal home directory. The [unit](../deploy/pi-remote.service) uses `/usr/local/bin/node`. Adjust it if the system package supplies `/usr/bin/node`.

These examples assume a new systemd machine with `useradd`, `install`, `unzip` and `curl`. Run setup as a system administrator. Keep local credentials, private projects and archives outside the release staging directory.

1. Extract `Pi-Remote-relay-v<version>.zip` into a new private staging directory as an ordinary user. Change to the directory containing `package-lock.json` and run `npm ci --omit=dev --ignore-scripts`. The relay ZIP already contains the viewer.
2. Compare `command -v node` with `ExecStart` in `deploy/pi-remote.service`. Check the absolute runtime path and adjust the staged unit if necessary.
3. Run the following block from the clean staging directory. It checks the required files and stops if it finds an existing application or service definition. For a running service, use the [update procedure](../deploy/README.md#4-updating-an-existing-installation).

```sh
(
  set -eu
  app=/opt/pi-remote/app
  unit=/etc/systemd/system/pi-remote.service
  for file in package-lock.json relay/server.js deploy/pi-remote.service web/index.html node_modules/ws/package.json; do
    if [ ! -s "$file" ]; then
      printf 'Missing %s in the staged release.\n' "$file" >&2
      exit 1
    fi
  done
  for target in "$app" "$unit"; do
    if sudo test -e "$target" || sudo test -L "$target"; then
      printf 'Existing installation at %s. Use the update procedure.\n' "$target" >&2
      exit 1
    fi
  done
  getent passwd pi-remote >/dev/null || sudo useradd --system --user-group \
    --home-dir "$app" --no-create-home --shell /usr/sbin/nologin pi-remote
  sudo mkdir -p -m 0755 /opt/pi-remote
  sudo mkdir -m 0755 "$app"
  sudo cp -R --no-preserve=ownership . "$app/"
  sudo install -d -m 0700 -o pi-remote -g pi-remote \
    "$app/data" "$app/data/accounts" "$app/data/rooms" "$app/logs"
  sudo install -m 0644 deploy/pi-remote.service "$unit"
)
```

Stop on any error. If the archive unpacked with restrictive modes, grant the service group read and traversal access to the clean release files and dependencies. Check the service user can read the entry points and that it cannot edit code. Keep private data and credentials out of any recursive permission change.

## 3. Set credentials and start

Create `/etc/pi-remote.env` with owner `root` and mode `0600`. Store three independently generated random values for `PI_REMOTE_LOCAL_TOKEN`, `PI_REMOTE_VIEWER_TOKEN` and `PI_REMOTE_ADMIN_TOKEN`. Use at least 16 characters each. Keep a private recovery copy. See [credential roles and stricter approval options](../deploy/README.md#21-sign-in-and-administration). Leave the Pi provider configuration on the Pi computer.

The server listens privately by default. Check previous environment overrides before starting. To use a custom storage location, configure both directory paths and the matching systemd `ReadWritePaths` override. Use the same service user for maintenance.

```sh
sudo systemd-analyze verify /etc/systemd/system/pi-remote.service
sudo systemctl daemon-reload
sudo systemctl enable --now pi-remote.service
sudo systemctl status pi-remote.service --no-pager
curl --fail http://127.0.0.1:7002/healthz
```

The health response should have `ok: true` and `proto: 5`. Check the listener addresses with `ss -ltn`. A successful health check does not establish that a computer, a project or a model is ready.

## 4. Commission the computer and viewer

1. Open the private viewer URL. Choose **Personal** and sign in with the viewer credential. Use the administrator credential only for explicit privileged actions.
2. Install the matching device archive or checkout on the computer with Pi. Verify Pi can already reply locally. With the private channel reachable, choose **Add device** in the viewer. Use the displayed pairing command on the target computer. Point it to the private computer channel if needed.
3. Open Pi in one authorized project. Check that its name appears once under the correct computer. Check the project list and tool approval policy. Send one short message and reload the viewer. Confirm one reply in the original session.
4. Restart the relay and reopen the saved session catalog before reconnecting the computer. A saved directory entry does not guarantee a full transcript. Keep the original Pi session files.
5. When all computers have individual credentials, consider `PI_REMOTE_ALLOW_LEGACY_LOCAL=0` to disable shared computer login. Confirm paired access after the change. Keep the local token configured for startup.

## 5. Data and recovery

`data/accounts/` holds registrations, grants, per-computer SQLite catalogs, preferences, scheduling and delivery state. Unencrypted titles, paths, first-message excerpts and scheduled prompts can be sensitive. `data/rooms/` contains the transcript owner marker and any saved segments. Live messages normally stay in memory. `PI_REMOTE_PERSIST_TRANSCRIPTS=1` enables transcript storage. The default room retention is 30 days.

Before an upgrade, test the ability to restore the **pair** of data directories. Keep the account settings, original Pi sessions and browser identities backed up separately. The example requires the complete matching release and the default storage layout. Use a new destination each time. Replace `SAVED_SHA256` with the fingerprint saved independently during backup.

```sh
cd /opt/pi-remote/app
sudo install -d -m 0700 -o pi-remote -g pi-remote /opt/pi-remote/recovery
sudo systemctl stop pi-remote.service
sudo -u pi-remote /usr/local/bin/node deploy/personal.cjs \
  --backup=/opt/pi-remote/recovery/private-copy --data=/opt/pi-remote/app/data
sudo -u pi-remote /usr/local/bin/node deploy/personal.cjs \
  --verify-backup=/opt/pi-remote/recovery/private-copy --expect=SAVED_SHA256
sudo -u pi-remote /usr/local/bin/node deploy/personal.cjs \
  --restore-backup=/opt/pi-remote/recovery/private-copy --out=/opt/pi-remote/recovery/rehearsal --expect=SAVED_SHA256
```

A rehearsal leaves the installed data unchanged. Restart the original with `sudo systemctl start pi-remote.service` when ready. For actual recovery, first review [switching directories and rollback](../deploy/README.md#7-backups). Keep automatic attach stopped and the relay isolated until you have reviewed revoked registrations, pending prompts and scheduled messages. Protect the archive as private data. Copy a verified backup off the server with timestamps and hidden files intact.

## 6. Updates and troubleshooting

Personal protocol 5 requires matching relay, viewer and computer components. Use the [update procedures](../deploy/README.md#4-updating-an-existing-installation). The relay installer checks the server’s loopback viewer on the configured port, which defaults to 7002. If you use a custom unit layout or a viewer that cannot accept loopback connections, check the deployment plan against your local configuration. Do not start an older executable against upgraded data without verifying compatibility.

| Symptom | First checks |
| --- | --- |
| The service exits | Check `journalctl -u pi-remote.service -n 50` privately. Verify Node, dependencies, credential lengths, directory ownership and existing writers. |
| No phone connection after an upgrade | Confirm the private HTTPS endpoint, bind address, host firewall and viewer port. An omitted viewer address now keeps access on loopback. |
| The computer is offline | Check the computer channel, pairing state and `node deploy/attach.cjs --doctor` on that computer. |
| A session is missing | Check the authorized project and Pi history folder. Inspect the original in Pi. A fresh computer scan may be needed after a sharing change. |
| Registration or database checks fail | Retain the entire stopped data tree including any pending journals. Follow [registration recovery](../deploy/README.md#registration-recovery). Never delete individual rows to get a passing check. |
| Delivery or storage is delayed | Check disk capacity and permissions. Confirm the message in Pi before resending. Preserve unsaved work until storage recovers. |

Treat service logs and configuration as private. Share redacted diagnostics only.
