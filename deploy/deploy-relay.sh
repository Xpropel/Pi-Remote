#!/usr/bin/env bash
# Update a private Pi Remote relay over SSH.
# deploy/deploy-relay.sh --server user@host
# deploy/deploy-relay.sh --server ssh-alias --rollback
#
# The server needs systemd, Node 22.18+ and the existing dependencies in
# /opt/pi-remote/app. Keep credentials in /etc/pi-remote.env. Only files
# named by relay-files.txt and the service definition are uploaded.
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/.." && pwd -P)
release="$here/lib/relay-release.sh"
server=""
rollback=0
die() { printf '%s\n' "$*" >&2; exit 1; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    --server|-Server) server=${2:-}; shift 2 || die "--server requires a value" ;;
    --server=*) server=${1#--server=}; shift ;;
    --rollback|-Rollback) rollback=1; shift ;;
    -h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown argument" ;;
  esac
done
case "$server" in ""|-*|*your-server-ip*|*[!a-zA-Z0-9@._-]*) die "Provide --server user@host or a configured SSH alias." ;; esac
[[ "$server" =~ ^([a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$ ]] || die "Invalid server name"
[ -s "$release" ] && [ ! -L "$release" ] || die "Missing deploy/lib/relay-release.sh"
# OpenSSH interprets spaces in an absolute path as multiple trust files.
# Resolve a fixed name from deploy/ for both SSH and SCP.
ssh_opts=(-o StrictHostKeyChecking=yes -o UserKnownHostsFile=./known_hosts)
remote_phase() {
  # Only fixed operation names, a random file name and a hexadecimal
  # checksum are passed as shell arguments. No local settings are sent.
  (cd "$here" && ssh "${ssh_opts[@]}" "$server" "bash -s -- $*" <"$release")
}
if [ "$rollback" = 1 ]; then
  remote_phase rollback
  echo "DONE. Restored the previous relay and service definition."
  exit 0
fi

unit="$here/pi-remote.service"
[ -f "$unit" ] && [ -s "$unit" ] && [ ! -L "$unit" ] || die "Missing pi-remote.service"
manifest="$here/relay-files.txt"
[ -s "$manifest" ] && [ ! -L "$manifest" ] || die "Missing deploy/relay-files.txt"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/pi-relay.XXXXXXXXXXXX")
tmp=$(cd "$tmp" && pwd -P)
trap 'rm -rf "$tmp"' EXIT
# Validate the normalized unit that actually enters the archive,
# including quoted assignments on a continuation line.
tr -d '\r' <"$unit" >"$tmp/pi-remote.service"
[ -z "$(tail -c 1 "$tmp/pi-remote.service")" ] || printf '\n' >>"$tmp/pi-remote.service"
if grep -Eiq 'PI_REMOTE_((ADMIN|LOCAL|VIEWER)_TOKEN|PERSIST_TRANSCRIPTS)[[:space:]]*=' "$tmp/pi-remote.service"; then
  die "Refusing to upload a service with embedded credentials or a persistence override."
elif [ "$?" != 1 ]; then
  die "Could not check the service definition."
fi
mkdir "$tmp/relay"
count=0
batch_count=0
batch_parent=
sources=()
copy_release_files() {
  if [ "$batch_count" -gt 0 ]; then
    cp "${sources[@]}" "$batch_parent/"
    sources=()
    batch_count=0
  fi
}
while IFS= read -r item || [ -n "$item" ]; do
  item=${item%$'\r'}
  [[ "$item" =~ ^([a-zA-Z0-9_-]+/)*[a-zA-Z0-9_][-a-zA-Z0-9._]*\.(js|mjs|cjs)$ || "$item" = protocol.json ]] ||
    die "Invalid release path in deploy/relay-files.txt"
  src="$root/relay/$item"
  dst="$tmp/relay/$item"
  [ -f "$src" ] && [ -s "$src" ] && [ ! -L "$src" ] && [ ! -e "$dst" ] || die "Missing, duplicated or linked file: relay/$item"
  # The grammar above excludes dot segments. Check every directory
  # between the file and the physical root, including links within relay/.
  parent=${src%/*}
  while [ "$parent" != "$root" ]; do
    [ -d "$parent" ] && [ ! -L "$parent" ] || die "Linked or missing directory in the release"
    parent=${parent%/*}
  done
  if [ "$batch_parent" != "${dst%/*}" ] || [ "$batch_count" -ge 32 ]; then
    copy_release_files
    batch_parent=${dst%/*}
    [ -d "$batch_parent" ] || mkdir -p "$batch_parent"
  fi
  # Reserve the destination now so duplicates in this batch fail too.
  : >"$dst"
  sources[$batch_count]=$src
  batch_count=$((batch_count + 1))
  count=$((count + 1))
done <"$manifest"
copy_release_files
for file in server.js store.js index.js protocol.json api/contract.mjs catalogWorker.js store/codec.js; do
  [ -s "$tmp/relay/$file" ] || die "Incomplete release. Missing relay/$file"
done
archive="$tmp/release.tgz"
(cd "$tmp" && COPYFILE_DISABLE=1 tar -czf release.tgz relay pi-remote.service)
if command -v sha256sum >/dev/null; then
  digest=$(sha256sum "$archive" | cut -d' ' -f1)
else
  digest=$(shasum -a 256 "$archive" | cut -d' ' -f1)
fi
[[ "$digest" =~ ^[0-9a-f]{64}$ ]] || die "Unable to verify the release"
name=".pi-remote-${tmp##*.}.tgz"
[[ "$name" =~ ^\.pi-remote-[a-zA-Z0-9]+\.tgz$ ]] || die "Invalid temporary file name"
remote_phase preflight
echo "Uploading $count relay files and the service definition in one archive"
if ! (cd "$here" && scp -q "${ssh_opts[@]}" "$archive" "$server:$name"); then
  remote_phase discard "$name" || printf 'Check for a partial upload named %s in the remote home directory.\n' "$name" >&2
  die "Upload failed. The installation is unchanged."
fi
remote_phase install "$name" "$digest"
echo "DONE. Relay updated and verified."
echo "Rollback with deploy/deploy-relay.sh --server $server --rollback"
