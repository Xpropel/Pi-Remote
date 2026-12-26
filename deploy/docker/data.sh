#!/bin/sh
# Copy a stopped Compose relay's data. Restore always prepares a separate
# volume. Selecting that volume is an explicit, reversible Compose operation.
set -eu
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
usage() {
  printf '%s\n' 'Usage' \
    '  sh data.sh backup ./backup/relay.tgz' \
    '  sh data.sh restore ./backup/relay.tgz ./backup/recovered.yml [--expect SHA256]'
}
expected=
case "${1:-}" in
  backup) [ "$#" -eq 2 ] || { usage >&2; exit 2; }; output=$2 ;;
  restore)
    if [ "$#" -eq 5 ] && [ "$4" = --expect ]; then
      expected=$5
      case "$expected" in *[!a-f0-9]*) fail "Expected a lowercase SHA-256 fingerprint." ;; esac
      [ "${#expected}" -eq 64 ] || fail "Expected a lowercase SHA-256 fingerprint."
    elif [ "$#" -ne 3 ]; then usage >&2; exit 2
    fi
    output=$3 ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
case "$output" in /*) ;; *) output=$PWD/$output ;; esac
[ ! -e "$output" ] && [ ! -L "$output" ] || fail "Output already exists. Choose a new file."
script_dir=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
compose() { (cd "$script_dir" && docker compose "$@"); }
run_local() {
  docker run --rm --network none --pull=never --read-only --user node \
    --cap-drop ALL --security-opt no-new-privileges --entrypoint sh "$@"
}
fingerprint() {
  if command -v sha256sum >/dev/null; then
    digest=$(sha256sum < "$1")
  elif command -v shasum >/dev/null; then
    digest=$(shasum -a 256 < "$1")
  else
    digest=$(run_local -i "$image" -ec 'sha256sum' < "$1")
  fi
  printf '%s\n' "${digest%% *}"
}
partial=
volume=
cleanup() {
  if [ -n "$partial" ]; then rm -f "$partial"; fi
  if [ -n "$volume" ]; then
    docker volume rm "$volume" >/dev/null || printf 'Unused recovery volume %s\n' "$volume" >&2
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Use the operator's selected local image for the check, including when
# its predecessor is still the owner of the stopped volume.
image=$(compose config --images relay)
[ -n "$image" ] || fail "Build the relay image before running maintenance."
mkdir -p "$(dirname "$output")"
partial=$(mktemp "$output.partial.XXXXXX")
if [ "$1" = backup ]; then
  # Compose prefixes volume names with the project name. Read the specific
  # container's mounts, including an override used on a previous recovery.
  id=$(compose ps --all --quiet relay)
  [ -n "$id" ] || fail "No relay container found. Check the project or run docker compose create relay."
  state=$(docker inspect --type container --format '{{.State.Status}}' "$id")
  case "$state" in exited|created) ;; *) fail "Stop the relay with docker compose stop relay before backing up." ;; esac
  run_local --volumes-from "$id:ro" "$image" -ec '
    node /app/deploy/docker/pre-upgrade-check.cjs --offline >&2
    cd /app/data
    test -d accounts
    test -d rooms
    test -n "$(find accounts rooms -type f ! -name .relay.lock -size +0c -print -quit)" || {
      echo "No saved data found. Check the Compose project and volume." >&2
      exit 1
    }
    test -z "$(find accounts rooms ! -type f ! -type d -print -quit)" || exit 1
    tar --exclude=.relay.lock -czf - accounts rooms
  ' > "$partial"
  run_local -i "$image" -ec 'tar -tzf - >/dev/null' < "$partial"
  digest=$(fingerprint "$partial")
  ln "$partial" "$output"
  printf 'Saved the relay data to %s\nSHA-256 %s\n' "$output" "$digest"
  exit 0
fi

[ -r "$2" ] && [ -s "$2" ] && [ -f "$2" ] || fail "Choose a readable backup archive."
if [ -n "$expected" ]; then
  digest=$(fingerprint "$2")
  [ "$digest" = "$expected" ] || fail "Archive fingerprint mismatch. Check the original backup."
fi
# Let Docker allocate an unused volume. The current volume is never mounted.
volume=$(docker volume create --label pi-remote.recovery=true)
run_local -i --mount "type=volume,src=$volume,dst=/app/data" "$image" -ec '
  cd /app/data
  test -z "$(find . -mindepth 1 ! -type d -print -quit)" || exit 1
  tar --no-same-owner --no-same-permissions --exclude=.relay.lock -xzf -
  test -d accounts
  test -d rooms
  test -z "$(find . -mindepth 1 -maxdepth 1 ! -name accounts ! -name rooms -print -quit)" || exit 1
  test -z "$(find . ! -type f ! -type d -print -quit)" || exit 1
  test -n "$(find accounts rooms -type f ! -name .relay.lock -size +0c -print -quit)" || exit 1
  cd /app
  node deploy/docker/pre-upgrade-check.cjs --offline
  node - <<JS
try {
  const held = require("./relay/scheduleRecovery.js").holdAfterRestore("/app/data/accounts");
  if (held) console.log("Restored schedules on hold " + held + ". Check previous deliveries before scheduling again.");
} catch {
  console.error("Could not prepare the restored schedules. No volume was switched.");
  process.exitCode = 1;
}
JS
' < "$2"
printf 'volumes:\n  pi-remote-data:\n    external: true\n    name: "%s"\n' "$volume" > "$partial"
ln "$partial" "$output"
volume=
printf 'Recovery verified. The original volume is unchanged. To switch, include %s as a second Compose file.\n' "$output"
