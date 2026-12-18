# Deploying the relay with Docker

This is an optional way to run the relay with Docker Compose, as an alternative to the systemd deployment in [deploy/README.md](../README.md). The image contains only the relay itself, the prebuilt web UI, and production dependencies (`ws`), running as the non-root `node` user. Device-side `pi` and `attach` are not included in the image; run them locally by following the Quick Start in the main README.

## First start

From this directory (`deploy/docker/`), run:

```bash
cp .env.example .env
# Edit .env and fill in the three tokens (see comments in .env.example for how to generate them)
docker compose up -d
curl -s http://127.0.0.1:7002/healthz
```

`docker compose up -d` builds the image first and then starts the container. Once `/healthz` returns `{"ok":true,...}`, the relay is ready.

**The viewer port is published to host loopback only by default** (`127.0.0.1:7002`), so the browser opens `http://127.0.0.1:7002`; phones reach it over a private network, recommended via Tailscale (no public ports, and it also solves TLS):

```bash
# relay side (run once after compose is up)
tailscale serve --bg https / http://127.0.0.1:7002
# open the https://<machine>.<tailnet>.ts.net/ URL printed by tailscale serve on the phone/browser
```

⚠️ **Think twice before exposing 7002 on all interfaces**: the viewer token is a remote-control
credential (it can drive pi, its tools, and its settings) and can be sniffed over plaintext `ws://`.
If you must, explicitly set `PI_REMOTE_VIEWER_BIND=0.0.0.0` in `.env`, add TLS in front, and restrict
source addresses with a firewall.

Then open `http://<server-address>:7002` in your browser and enter the viewer token from `.env` to sign in.

All configuration is injected via `.env` and documented in `.env.example`: `PI_REMOTE_LOCAL_TOKEN` and `PI_REMOTE_VIEWER_TOKEN` are required (Compose refuses to start if either is missing), `PI_REMOTE_ADMIN_TOKEN` is strongly recommended (without it you cannot generate pairing codes or revoke devices from the web UI), and the rest are optional. Real tokens live only in `.env` (gitignored), never in the image or repository.

## Local deployment: temporary random domain + mobile QR join (no cloud server)

If you run the relay in Docker on your own computer without a fixed public domain, use any of the options below to generate a one-scan QR code for your phone (automatically fills in the random domain and viewer token so you do not have to type them):

1. **Recommended (one-command host temporary tunnel + auto-opened 127.0.0.1 high-res QR page)**:
   ```bash
   docker compose up -d
   # Run from the repository root (requests a temporary Cloudflare random domain forwarding only viewer port 7002):
   node deploy/qr.cjs --tunnel --env deploy/docker/.env
   ```
   A text QR code is printed directly in the terminal and a local `127.0.0.1` QR page opens in your browser (with toggles for one-scan join, `pi-remote://` app deep link, URL-only, and one-click copy).
2. **Containerized Cloudflare temporary tunnel (`tunnel` profile)**:
   ```bash
   docker compose --profile tunnel up -d
   docker compose logs tunnel | grep trycloudflare.com
   # Pass the printed https://xxxx.trycloudflare.com URL to the built-in QR script:
   docker compose exec relay node deploy/qr.cjs https://xxxx.trycloudflare.com
   ```
3. **Bring your own temporary random domain (ngrok / cpolar / frp, etc.)**:
   Set `PI_REMOTE_QR=1` and `PI_REMOTE_PUBLIC_URL=https://<your-temp-domain>` in `deploy/docker/.env`, run `docker compose up -d`, and then run `docker compose logs relay` to scan directly (add `PI_REMOTE_QR_INCLUDE_TOKEN=0` if you do not want to embed the token).

## Ports

| Container port | Host mapping (default) | Description |
|---|---|---|
| 7002 | `127.0.0.1:7002` (host loopback only) | Web UI and viewer WebSocket, including `/healthz`. **Not open to the network by default**; phones access it via `tailscale serve --bg https / http://127.0.0.1:7002` over the private network |
| 7001 | `127.0.0.1:7001` (host loopback only) | Extension channel. Closed to the network by default: same-host `attach` or an SSH tunnel can use it directly; if `pi` runs on another machine, change that line in compose to `"7001:7001"` and restrict source IPs with a firewall |

⚠️ **Both channels are published to host loopback only by default.** To make either visible to other
machines you must explicitly change compose or set `PI_REMOTE_VIEWER_BIND=0.0.0.0` (viewer channel only), and:

- **Viewer channel (7002)**: the viewer token is a remote-control credential (it can drive pi, its
  tools, and its settings) and can be sniffed over plaintext `ws://`. Exposing it requires TLS
  (`tailscale serve` or a reverse proxy) and source restrictions (firewall / security group).
- **Extension channel (7001)**: same-host attach and SSH tunnels need no exposure; cross-machine use
  relies on token auth, but source addresses should still be restricted.

Public exposure and TLS considerations are the same as for the systemd deployment; see [deploy/README.md](../README.md) (section 1.1); the Tailscale-only deployment is described in the Tailscale-only subsection there.

## Data

All state is stored in a single named volume, `pi-remote-data`, mounted at `/app/data` inside the container:

| Path in volume | Contents |
|---|---|
| `data/accounts/` | Accounts, device roster, and session manifests (never expire; must be kept across upgrades) |
| `data/rooms/` | Session transcripts (not written by default; set `PI_REMOTE_PERSIST_TRANSCRIPTS=1` in `.env` to persist, retained for 30 days) |

A named volume is used instead of a host bind mount so behavior is consistent across Linux, macOS, and Windows and the data cannot be accidentally deleted with the code directory. `docker compose down` does not remove the volume; only `docker compose down -v` deletes it, so avoid `-v` during normal operation.

Back up (archive the entire data volume):

```bash
docker run --rm -v pi-remote-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/pi-remote-data-$(date +%F).tgz -C /data .
```

Restore: stop the relay, extract the archive back into an empty volume, and start it again.

```bash
docker compose down
docker run --rm -v pi-remote-data:/data -v "$PWD":/backup alpine \
  sh -c 'rm -rf /data/* && tar xzf /backup/pi-remote-data-<date>.tgz -C /data'
docker compose up -d
```

To use a host directory instead, replace `pi-remote-data:/app/data` in compose with `./data:/app/data` and remove the top-level `volumes:` section; ensure the directory ownership allows the container `node` user (uid 1000) to read and write.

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
