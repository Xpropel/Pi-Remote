#!/usr/bin/env bash
# Use an isolated Compose project without host ports, outside connections,
# user settings or existing volumes. Exercise the operator's actual scripts.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/../.." && pwd)
image=${1:?specify a local personal image}
[[ $image =~ ^[a-z0-9._/:-]+$ ]] || exit 2
node "$root/test/labs/container-bindings.cjs"
scratch=$(mktemp -d)
export COMPOSE_FILE="$scratch/compose.yml" COMPOSE_DISABLE_ENV_FILE=1
export COMPOSE_PROJECT_NAME="pi-remote-qa-$(openssl rand -hex 8)"
unset COMPOSE_ENV_FILES COMPOSE_PROFILES
cd "$scratch"
cp "$root/deploy/docker/data.sh" .
cat >compose.yml <<EOF
services:
  relay:
    image: $image
    network_mode: none
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    environment:
      - PI_REMOTE_LOCAL_TOKEN
      - PI_REMOTE_VIEWER_TOKEN
      - PI_REMOTE_ADMIN_TOKEN
      - PI_REMOTE_PERSIST_TRANSCRIPTS=1
    volumes:
      - pi-remote-data:/app/data
volumes:
  pi-remote-data:
EOF
PI_REMOTE_LOCAL_TOKEN=$(openssl rand -hex 24)
PI_REMOTE_VIEWER_TOKEN=$(openssl rand -hex 24)
PI_REMOTE_ADMIN_TOKEN=$(openssl rand -hex 24)
export PI_REMOTE_LOCAL_TOKEN PI_REMOTE_VIEWER_TOKEN PI_REMOTE_ADMIN_TOKEN
recovered=
cleanup() {
  docker compose down --volumes >/dev/null
  if [[ $recovered =~ ^[a-f0-9]{64}$ ]]; then
    docker volume rm "$recovered" >/dev/null
  fi
  cd "$root"
  rm -r -- "$scratch"
}
trap cleanup EXIT

startRelay() {
  docker compose "$@" up -d --no-build --pull never --force-recreate relay
  active=$(docker compose ps -q relay)
  volume=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Name}}{{end}}{{end}}' "$active")
  test -n "$volume"
}
exercise() {
  docker exec -i "$active" node - "$1" <"$root/test/labs/container-relay.cjs"
}
expectFailure() {
  if sh data.sh "$@" >error.log 2>&1; then
    echo "Unexpected success in $1" >&2
    exit 1
  fi
}

startRelay
original=$volume
exercise first
expectFailure backup live.tgz
grep -q "Stop the relay" error.log
test ! -e live.tgz
docker compose stop relay
sh data.sh backup saved.tgz >report.txt
digest=$(awk '/^SHA-256 / {print $2}' report.txt)
[[ $digest =~ ^[a-f0-9]{64}$ ]]
test "$digest" = "$(sha256sum < saved.tgz | cut -c1-64)"
expectFailure backup saved.tgz
grep -q 'Output already exists' error.log
expectFailure restore saved.tgz wrong.yml --expect "$(printf '%064d' 0)"
grep -q 'fingerprint mismatch' error.log
test ! -e wrong.yml

sh data.sh restore saved.tgz restored.yml --expect "$digest" >result.txt
recovered=$(awk -F'"' '/name:/ {print $2}' restored.yml)
[[ $recovered =~ ^[a-f0-9]{64}$ && $recovered != "$original" ]]
grep -q ', 1 session catalogs\.' result.txt
grep -q 'verification passed' result.txt
startRelay -f compose.yml -f restored.yml
test "$volume" = "$recovered"
grep -q "Restored schedules on hold 1" result.txt
exercise recovered
docker compose stop relay

# Simulate lost storage on the disposable recovery volume. A valid tar
# stream of these files must not be published as a usable backup.
docker run --rm --pull never --network none --cap-drop ALL --read-only \
  --security-opt=no-new-privileges --mount "type=volume,src=$recovered,dst=/app/data" \
  "$image" sh -ec 'f=$(find data/accounts -name "*.sqlite" -print -quit); test -f "$f"; truncate -s 32 "$f"'
expectFailure backup damaged.tgz
grep -q 'session catalog is incomplete' error.log
test ! -e damaged.tgz
startRelay
test "$volume" = "$original"
exercise restart
echo "Restored and original private volumes verified independently"
