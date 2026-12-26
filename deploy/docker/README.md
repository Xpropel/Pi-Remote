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

## Connect a phone on your private network

| Service | Host mapping in the new template | Purpose |
| --- | --- | --- |
| Viewer | `127.0.0.1:7002` | Web app, viewer WebSocket and health check |
| Local | `127.0.0.1:7001` | Pi and device connections on the host |

1. Find the computer's private IPv4 address on the same trusted network as the phone. For example, if it is `192.168.1.42`, set `PI_REMOTE_VIEWER_BIND=192.168.1.42` in `.env`. Leave the local channel on loopback.
2. Run `docker compose up -d` and check the new address with `docker compose port relay 7002`. If you changed `PI_REMOTE_VIEWER_PORT`, use that host port. A viewer bound only to the LAN address must also be reached at that address from the host.
3. Open `http://192.168.1.42:7002/` using your own address, or run `docker compose exec relay node deploy/qr.cjs` and scan the QR code. Enter the viewer token on the phone.
4. To return to this computer only, set `PI_REMOTE_VIEWER_BIND=127.0.0.1`, rerun `docker compose up -d` and check the binding again.

**Existing installations** that omit or clear `PI_REMOTE_VIEWER_BIND` keep the original all-interface port mapping. To make one local, add the loopback value explicitly. The relay still listens inside Docker so the published ports can reach it. HTTP on the LAN is unencrypted. Use trusted networks, restrict the firewall, and use HTTPS when crossing network boundaries.

### Tailscale-only mode (recommended for remote access)

Use the optional `docker-compose.tailscale.yml` overlay to keep both channels on host loopback, set `PI_REMOTE_MODE=tailscale`, and disable legacy shared `localToken` logins by default:

```sh
docker compose -f docker-compose.yml -f docker-compose.tailscale.yml up -d
tailscale serve --bg https / http://127.0.0.1:7002
```

Open the `https://<machine>.<tailnet>.ts.net/` URL printed by `tailscale serve` on your phone or browser (WireGuard-encrypted with trusted HTTPS, no public ports needed). Inside the container, both `PI_REMOTE_LOCAL_HOST` and `PI_REMOTE_VIEWER_HOST` stay `0.0.0.0` so Docker's port forwarding can reach the container interface, while host-side isolation is enforced by binding both published ports to `127.0.0.1`. You can optionally toggle `PI_REMOTE_REQUIRE_ADMIN_FOR_COMMANDS=1`, `PI_REMOTE_REQUIRE_ADMIN_FOR_STT=1`, `PI_REMOTE_ALLOW_BASH=0`, or `PI_REMOTE_ALLOW_SHELL=0` in `.env`.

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

To recover on a machine with the relay image already built, first copy a trusted archive and restore the required `.env` settings. The helper creates a separate Docker volume and runs the pre-upgrade check there. A corrupt archive or an existing output file stops the operation. The original volume stays in place.

```sh
sh data.sh restore ./backup/relay.tgz ./backup/recovered.yml
docker compose -f docker-compose.yml -f backup/recovered.yml config --quiet
```

After the check succeeds, select the recovered volume and verify the expected sessions and a test reply.

```sh
docker compose -f docker-compose.yml -f backup/recovered.yml up -d
docker compose -f docker-compose.yml -f backup/recovered.yml ps
```

Keep using both files for subsequent operations on the recovered volume. If you had other override files, include them before the recovery file. On a standard installation, return to the original volume with `docker compose -f docker-compose.yml up -d`. Changes written while using the recovery copy stay on that copy. Keep it until you have checked which version you want to retain.

For a host bind mount, set the service's volume entry to `./data:/app/data` and ensure user ID 1000 can read and write the directory. The recovery override above assumes the standard named-volume configuration.

## Upgrading

Upgrading replaces the code, rebuilds the image, and restarts in place while leaving the data volume untouched:

```bash
# 1) Fetch the new version of the code (git pull or extract the new release archive)

# 2) Pre-upgrade self-check (read-only, modifies no data; stop and fix issues if it fails instead of forcing the upgrade)
docker compose exec relay node deploy/docker/pre-upgrade-check.cjs
#    If the container is not running yet, run the same check in a one-off container:
#    docker compose run --rm relay node deploy/docker/pre-upgrade-check.cjs

# 3) Rebuild and restart
docker compose build
docker compose up -d
curl -s http://127.0.0.1:7002/healthz
```

The self-check script verifies that the account index (`index.jsonl`, `devices.jsonl`, and session manifests) is readable and each line parses, room files are readable, directories are writable, and no other relay process is holding the data directory. Individual corrupt lines only warn (the relay skips bad lines on load as well); an unreadable file or a non-empty file with zero parseable lines fails with exit code 1. Taking a volume backup as shown above before upgrading is also recommended.

Rollback: switch back to the previous code version and repeat steps 2 and 3. The data format is backward-compatible; do not delete the data volume.

## Common commands

```bash
docker compose logs -f relay     # Follow logs (process logs go to stdout)
docker compose ps                # Show status (including healthcheck result)
docker compose restart relay     # Restart
docker compose down              # Stop and remove container (keeps data volume)
```
