#!/usr/bin/env bash
# Run against a local image only. This creates a fresh, unnamed test volume
# and two isolated containers. No host ports or user data are mounted.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
image=${1:?specify a local personal image}
volume=$(docker volume create)
container=""
cleanup() {
  if [[ -n "$container" ]]; then
    docker stop -t 10 "$container" >/dev/null || true
    docker rm "$container" >/dev/null || true
  fi
  docker volume rm "$volume" >/dev/null
}
trap cleanup EXIT
PI_REMOTE_LOCAL_TOKEN=$(openssl rand -hex 24)
PI_REMOTE_VIEWER_TOKEN=$(openssl rand -hex 24)
PI_REMOTE_ADMIN_TOKEN=$(openssl rand -hex 24)
export PI_REMOTE_LOCAL_TOKEN PI_REMOTE_VIEWER_TOKEN PI_REMOTE_ADMIN_TOKEN
for phase in first restart; do
  container=$(docker run -d --pull never --network none --cap-drop ALL \
    --security-opt=no-new-privileges --mount "type=volume,src=$volume,dst=/app/data" \
    -e PI_REMOTE_LOCAL_TOKEN -e PI_REMOTE_VIEWER_TOKEN -e PI_REMOTE_ADMIN_TOKEN \
    -e PI_REMOTE_PERSIST_TRANSCRIPTS=1 "$image")
  docker exec -i "$container" node - "$phase" <"$root/test/labs/container-relay.cjs"
  docker stop -t 10 "$container" >/dev/null
  docker rm "$container" >/dev/null
  container=""
done
