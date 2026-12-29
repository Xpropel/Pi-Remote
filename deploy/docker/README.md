# Run Pi Remote with Docker Compose

Use Docker Compose v2 with BuildKit from a source checkout or a device archive that contains `ui/`. Keep Pi and the project files on the computer that runs the sessions. The personal and private team services share the web interface. Each runs its own server, credentials and data volume. You can run either service on its own.

| Use | Compose file | Default address on this computer | Sign in with |
| --- | --- | --- | --- |
| [Personal](#personal-relay) | `docker-compose.yml` | `http://127.0.0.1:7002` | The viewer token or a registered viewer key |
| [Private team](#private-team) | `docker-compose.team.yml` | `https://127.0.0.1:8443` | Your own member login key |

## Private team

Use a certificate issued for the hostname or IP your members enter. Every phone and browser must trust its issuer. Keep the certificate and unencrypted PEM key outside this checkout. The commands below run in `deploy/docker`. Replace both file paths with yours.

```bash
docker compose -f docker-compose.team.yml build
docker compose -f docker-compose.team.yml run --rm team init --name Studio --admin Owner
```

Run `init` once on a new volume and save the one-time administrator key in a password manager. The CLI prints it only on an interactive terminal. The service needs no personal viewer token, device token or relay `.env` file.

Install the leaf certificate followed by any intermediates and its matching private key through standard input. The helper checks the key pair and validity dates before replacing the previous TLS file. The private volume holds both the team database and the owner-only TLS bundle.

```bash
{ cat /secure/fullchain.pem; printf '\n'; cat /secure/server-key.pem; } |
  docker compose -f docker-compose.team.yml run --rm -T --entrypoint node team deploy/docker/team-tls.cjs --install
docker compose -f docker-compose.team.yml up -d --wait
docker compose -f docker-compose.team.yml ps
```

The host mapping defaults to loopback. For a private LAN, set `PI_REMOTE_TEAM_BIND` to the server's LAN address in the shell before running `up`. Use `PI_REMOTE_TEAM_PUBLISHED_PORT` to change the host port. Keep the container port at 8443. Limit access to the intended private network with your firewall. With an HTTPS reverse proxy, set `PI_REMOTE_TEAM_PUBLIC_ORIGIN` to the exact public HTTPS origin and configure the proxy to verify the upstream certificate and support WebSocket upgrades.

Open the certificate's address, choose **Team** and enter your administrator key. Invite each member separately and [grant access to the intended projects](../../DOC/90-private-team-mode.md). Run the project host on the computer with Pi. The team image serves the API and browser interface.

### Team maintenance

- Repeat the TLS installation command for renewal, then run `docker compose -f docker-compose.team.yml restart team`. The internal probe pins the certificate installed in the private volume.
- Take a live database backup before changing versions. Give each backup a new name. Store exported copies privately and keep a separate copy of the certificate and key.
- To update, run `docker compose -f docker-compose.team.yml up -d --build --wait`. Recreating the container preserves its named volume. Avoid `down -v` on real installations, as that deletes the volume.
- For disaster recovery, [restore into a new private directory and issue a new administrator key](../../DOC/90-private-team-mode.md). Keep the original volume until you have verified the restored database.

```bash
umask 077
docker compose -f docker-compose.team.yml exec team node deploy/team.cjs backup --out /home/node/.pi-remote-team/before-upgrade.sqlite
docker compose -f docker-compose.team.yml cp team:/home/node/.pi-remote-team/before-upgrade.sqlite ./before-upgrade.sqlite
```

## Personal relay

The image runs the relay and prebuilt web UI as the unprivileged `node` user. Start Pi and the device connection on the computer that owns the projects. For a single computer, [the personal installer](../../README.md) also builds the web app and sets up automatic connections.

## First start

Use Docker Compose v2 with BuildKit. Run these commands in `deploy/docker`. Keep an existing `.env` when upgrading.

```sh
umask 077
test -f .env || cp .env.example .env
```

Open `.env` in a text editor. Generate three different random strings by running `openssl rand -hex 24` separately for each token. Keep them private.

| Key | Where to use it |
| --- | --- |
| `PI_REMOTE_LOCAL_TOKEN` | The device connection on this host |
| `PI_REMOTE_VIEWER_TOKEN` | Sign in to the web page or phone app |
| `PI_REMOTE_ADMIN_TOKEN` | Pair and revoke devices or approve a viewer identity |

The first two are required. Administrative actions are unavailable without the third. Validate the configuration without printing the expanded tokens, then start the service.

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:7002/healthz
```

When the health check returns `"ok":true`, open [the viewer](http://127.0.0.1:7002/) on this computer. Enter the viewer token. Verify that your own device appears and send a short message.

The build uses the public npm registry and verifies each package against its lockfile. For another compatible registry, run `docker compose build --build-arg NPM_REGISTRY=https://registry.npmmirror.com`. Keep credentials out of build arguments. After the base image and all required packages have been cached on this builder, `docker compose build --build-arg NPM_CONFIG_OFFLINE=true` can reuse those downloads.

### Optional personal relay settings

Both the standard Compose file and the Tailscale overlay read the following options from `.env`. Leave them commented out to keep the existing defaults. To apply changes, run `docker compose up -d` with the same Compose files you used to start the relay.

| Setting | Effect |
| --- | --- |
| `PI_REMOTE_REQUIRE_ADMIN_FOR_COMMANDS=1` | Require administrator approval for host management commands. Configure a distinct `PI_REMOTE_ADMIN_TOKEN` first. |
| `PI_REMOTE_REQUIRE_ADMIN_FOR_STT=1` | Require administrator approval to change or test speech-to-text settings. Transcription remains available to viewers. |
| `PI_REMOTE_DISABLE_SHELL=1` | Turn off both remote Bash and the interactive terminal. This overrides the two individual switches. |
| `PI_REMOTE_ALLOW_BASH=0` or `PI_REMOTE_ALLOW_SHELL=0` | Turn off just the selected command interface. |
| `PI_REMOTE_ALLOW_LEGACY_LOCAL=0` | Disable shared computer login. Pair each Pi computer first. This is the Tailscale default. |

## Connect a phone on your private network

| Service | Host mapping in the new template | Purpose |
| --- | --- | --- |
| Viewer | `127.0.0.1:7002` | Web app, viewer WebSocket and health check |
| Local | `127.0.0.1:7001` | Pi and device connections on the host |

1. Find the computer's private IPv4 address on the same trusted network as the phone. For example, if it is `192.168.1.42`, set `PI_REMOTE_VIEWER_BIND=192.168.1.42` in `.env`. Leave the local channel on loopback.
2. Run `docker compose up -d` and check the new address with `docker compose port relay 7002`. If you changed `PI_REMOTE_VIEWER_PORT`, use that host port. A viewer bound only to the LAN address must also be reached at that address from the host.
3. Open `http://192.168.1.42:7002/` using your own address, or run `docker compose exec relay node deploy/qr.cjs` and scan the QR code. Enter the viewer token on the phone.
4. To return to this computer only, set `PI_REMOTE_VIEWER_BIND=127.0.0.1`, rerun `docker compose up -d` and check the binding again.

**Upgrading from an earlier Compose file**. An omitted or empty `PI_REMOTE_VIEWER_BIND` now publishes only on `127.0.0.1`. Select the host's private IPv4 address explicitly to keep LAN access. Compose sets both internal listeners to `0.0.0.0` so the selected host mappings work. The published ports determine who can reach them from outside Docker. Use a private HTTPS endpoint for remote access.

### Tailscale-only mode (recommended for remote access)

Use Docker Compose 2.24.4 or later for this overlay. Its `!override` replaces any existing LAN port mapping. Check `docker compose version` first. Use the optional `docker-compose.tailscale.yml` overlay to keep both channels on host loopback, set `PI_REMOTE_MODE=tailscale`, and disable legacy shared `localToken` logins by default:

```sh
docker compose -f docker-compose.yml -f docker-compose.tailscale.yml up -d
tailscale serve --bg https / http://127.0.0.1:7002
```

Open the `https://<machine>.<tailnet>.ts.net/` URL printed by `tailscale serve` on your phone or browser (WireGuard-encrypted with trusted HTTPS, no public ports needed). Inside the container, both `PI_REMOTE_LOCAL_HOST` and `PI_REMOTE_VIEWER_HOST` stay `0.0.0.0` so Docker's port forwarding can reach the container interface, while host-side isolation is enforced by binding both published ports to `127.0.0.1`.

## QR codes and optional tunnels

The template sets `PI_REMOTE_QR_INCLUDE_TOKEN=0`. This keeps the reusable credential out of QR codes written to persistent logs. For a private, one-scan code in an interactive terminal, run `docker compose exec -e PI_REMOTE_QR_INCLUDE_TOKEN=1 relay node deploy/qr.cjs`. Treat the resulting code like a password. A host command using `--env` reads the selected profile by itself.

A temporary tunnel makes the viewer accessible over the internet even if its host port is on loopback. Use it only when you intend that exposure. The optional tunnel profile forwards the viewer channel only.

```sh
docker compose --profile tunnel up -d
docker compose logs tunnel | grep trycloudflare.com
docker compose exec relay node deploy/qr.cjs https://YOUR-ASSIGNED-HOST
docker compose --profile tunnel stop tunnel
```

Alternatively, run `node deploy/qr.cjs --tunnel --env deploy/docker/.env` from the project root on the host for a temporary tunnel with a local QR page. Close it with Ctrl+C. A reverse proxy or your own temporary domain can use `PI_REMOTE_PUBLIC_URL` in the Compose file's `.env`. See [deployment guidance](../README.md) for TLS and access restrictions.

## Back up and restore

Compose mounts the logical volume `pi-remote-data` at `/app/data`. Docker normally prefixes it with a project name, such as `docker_pi-remote-data`. A bare volume name in a separate `docker run` can select a different, empty volume. The included POSIX shell helper checks the stopped relay container and reads its actual mount.

- `/app/data/accounts` contains device and session indexes and other account state.
- `/app/data/rooms` holds relay room data. To retain chat transcripts, set `PI_REMOTE_PERSIST_TRANSCRIPTS=1` in `.env` and restart Compose. Local Pi history stays on the Pi computer.
- Store the archive privately. Back up `.env` and the original Pi files separately. A regular `docker compose down` keeps named volumes. Adding `-v` can delete them.

Stop the relay briefly to get a consistent copy. Choose a fresh archive name. If you previously removed the container, run `docker compose create relay` in the same Compose project first.

```sh
docker compose stop relay
sh data.sh backup ./backup/relay.tgz
docker compose start relay
```

Save the printed SHA-256 in a separate trusted place. The helper uses the local image selected by Compose. It checks the stopped container's actual volume in a network-isolated, read-only container, checks the tar stream and creates a new private archive. It refuses to overwrite an existing file. If validation fails, preserve the original volume, including any database journals. Do not remove files to make a check pass.

To recover on a machine with the relay image already built, first copy a trusted archive and restore the required `.env` settings. The helper creates a separate Docker volume and runs the pre-upgrade check there. A corrupt archive or an existing output file stops the operation. The original volume stays in place. Replace `SAVED_SHA256` with the independently recorded digest. The optional `--expect` checks it before any recovery volume is created.

```sh
sh data.sh restore ./backup/relay.tgz ./backup/recovered.yml --expect SAVED_SHA256
docker compose -f docker-compose.yml -f backup/recovered.yml config --quiet
```

The helper leaves active schedules on hold in the **new** volume. A normal restart of the original volume still resumes them. In the recovered session queue, dismiss the message or review it and choose a new time or interval. A raw tar extraction skips this protection.

After the check succeeds, stop the old relay and keep the Pi computers disconnected. Review any registrations that were revoked after the backup and any scheduled messages that may already have been sent. Keep the service on loopback while selecting the recovered volume. Check the account and grants before reconnecting one trusted computer to verify the expected sessions and a test reply.

```sh
docker compose -f docker-compose.yml -f backup/recovered.yml up -d
docker compose -f docker-compose.yml -f backup/recovered.yml ps
```

Keep using both files for subsequent operations on the recovered volume. If you had other override files, include them before the recovery file. On a standard installation, return to the original volume with `docker compose -f docker-compose.yml up -d`. Changes written while using the recovery copy stay on that copy. Keep it until you have checked which version you want to retain.

For a host bind mount, set the service's volume entry to `./data:/app/data` and ensure user ID 1000 can read and write the directory. The recovery override above assumes the standard named-volume configuration.

## Upgrading

Use a matching checkout or device archive with `ui/`. Save the previous image and configuration. Keep computers and viewers disconnected until the relay and their clients have been updated to the same personal protocol.

1. Stop the relay and create a verified backup as above. Leave the original stopped container and volume in place. A freshly built image can verify a volume mounted by its predecessor.
2. Rebuild the personal target. Run the verification command from the same Compose project, with the same override files that select the volume. The helper is read-only. It will not install, migrate or repair a catalog.
3. Start the new relay only after verification succeeds. Check the listener addresses before reconnecting any computer.

```sh
docker compose build relay
docker compose run --rm --no-deps -T relay node deploy/docker/pre-upgrade-check.cjs --offline
docker compose up -d --no-build --wait relay
docker compose ps
curl --fail http://127.0.0.1:7002/healthz
```

Use the configured viewer port if different. Look for `ok: true` and `proto: 5`. An online check with `docker compose exec relay node deploy/docker/pre-upgrade-check.cjs` is preliminary. Repeat offline before upgrading.

The offline check requires both directories and checks for live locks, unfinished restores, linked files, unreadable registrations, invalid transcript owner markers and outstanding journals. It compares SQLite ownership, row projections, totals and search records. An interrupted final activity line after a complete registration can produce a warning. An invalid authorization record fails the check. Preserve the original volume and inspect the problem privately.

A nonzero pending removal count means Pi has already confirmed those removals. The restored relay retries local cleanup at startup. If a cleanup journal fails verification, keep the original volume and its account directories together until you have a verified copy.

To roll back a data migration, use the matching previous service and clients with a separate recovery volume from the pre-upgrade backup. A code rollback alone cannot undo a storage migration. Retain newer data for reconciliation.

## Common commands

```bash
docker compose logs -f relay     # Follow logs (process logs go to stdout)
docker compose ps                # Show status (including healthcheck result)
docker compose restart relay     # Restart
docker compose down              # Stop and remove container (keeps data volume)
```
