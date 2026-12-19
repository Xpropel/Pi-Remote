#!/usr/bin/env bash
# deploy-web.sh -- build the frontend and deploy it to the server (served on the same port as the relay). macOS / Linux; Windows uses deploy-web.ps1
# Usage: deploy/deploy-web.sh --server root@<your-server-ip> [--viewer-base http://<your-server-ip>:7002]
#        --server can also be a host alias from ~/.ssh/config
# Replaces only web/ (moves the initial legacy site to web-legacy-backup). Never deletes data/accounts or data/rooms, never writes tokens.
# Snapshots the current web/ to web.prev/ before deploying: any failure in extract, perms, or verify restores automatically and exits non-zero; web.prev/ is also kept on success for manual rollback.
# Stops before building or connecting if --server is still a placeholder.
# If --viewer-base is omitted or still a placeholder, uses http://<Server host>:7002 instead of connecting to the placeholder host.
# The remote web/ swap script is byte-for-byte identical to deploy-web.ps1; .sh also runs snapshot/restore/perms (see test/deploy-scripts.test.js).
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/.." && pwd)
ssh_opts=(-o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$here/known_hosts")

server="root@<your-server-ip>"
viewer_base="http://<your-server-ip>:7002"
while [ $# -gt 0 ]; do
  case "$1" in
    --server | -Server)
      server=${2:-}
      shift 2 || { echo "--server requires a value" >&2; exit 2; }
      ;;
    --server=*) server=${1#--server=}; shift ;;
    --viewer-base | -ViewerBase)
      viewer_base=${2:-}
      shift 2 || { echo "--viewer-base requires a value" >&2; exit 2; }
      ;;
    --viewer-base=*) viewer_base=${1#--viewer-base=}; shift ;;
    -h | --help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -t 1 ]; then
  c_green=$'\033[32m' c_red=$'\033[31m' c_cyan=$'\033[36m' c_off=$'\033[0m'
else
  c_green="" c_red="" c_cyan="" c_off=""
fi
green() { printf '%s%s%s\n' "$c_green" "$*" "$c_off"; }
red() { printf '%s%s%s\n' "$c_red" "$*" "$c_off"; }
step() { printf '%s%s%s\n' "$c_cyan" "$*" "$c_off"; }
die() {
  red "$*" >&2
  exit 1
}

case "$server" in
  "" | *"<"* | *">"* | *your-server-ip*) die "Replace --server with a real user@host or ssh alias. The placeholder default never initiates a connection and contains no token." ;;
esac
printf '%s' "$server" | grep -Eq '^([^@[:space:]]+@[^@[:space:]]+|[A-Za-z0-9._-]+)$' ||
  die "--server must be user@host (or a host alias from ~/.ssh/config)."

case "$viewer_base" in
  "" | *"<"* | *">"* | *your-server-ip*)
    case "$server" in
      *@*) viewer_host=${server#*@} ;;
      *) viewer_host=$(ssh -G "$server" 2>/dev/null | awk '$1 == "hostname" { print $2; exit }') ;;
    esac
    [ -n "$viewer_host" ] || die "Could not resolve hostname for $server; specify --viewer-base."
    viewer_base="http://${viewer_host}:7002"
    ;;
esac
viewer_base=${viewer_base%/}
if ! printf '%s' "$viewer_base" | grep -Eq '^https?://[^[:space:]]+$' || printf '%s' "$viewer_base" | grep -q 'token='; then
  die "--viewer-base must be http://host:7002. Do not put a token in the argument."
fi

cd "$root"

step "==> 1/4 Building frontend (ui -> web)"
(cd ui && npm run build) || die "Frontend build failed"
# Deploy the smoke-test verification page alongside the site: it reads relay responses and must be served same-origin (file:// blocks cross-origin reads).
cp "$here/verify.html" "$root/web/verify.html"
for rel in web/index.html web/favicon.svg web/verify.html; do
  [ -f "$root/$rel" ] || die "Build output missing $rel. Stopped without uploading."
done

step "==> 2/4 Packing web/"
tar_file=$(mktemp "${TMPDIR:-/tmp}/pi-web-dist.XXXXXX")
sh_file=$(mktemp "${TMPDIR:-/tmp}/pi-deploy-web.XXXXXX")
trap 'rm -f "$tar_file" "$sh_file"' EXIT
# macOS bsdtar includes ._ resource forks and xattr headers by default, which extract as junk files and warnings on GNU tar.
tar_flags=()
if tar --version 2>/dev/null | grep -q bsdtar; then tar_flags=(--no-mac-metadata --no-xattrs); fi
COPYFILE_DISABLE=1 tar ${tar_flags[@]+"${tar_flags[@]}"} -cf "$tar_file" -C web . || die "Packing web failed"
[ -s "$tar_file" ] || die "Archive is empty. Stopped without uploading."

step "==> 3/4 Uploading, snapshotting previous version, extracting (auto-restores on failure)"
scp -q "${ssh_opts[@]}" "$tar_file" "$server:/tmp/pi-web-dist.tar" || die "Upload failed"

run_web_remote() {
  printf '%s\n' "$1" | tr -d '\r' >"$sh_file"
  ssh "${ssh_opts[@]}" "$server" 'bash -s' <"$sh_file"
}

# Snapshot the full current web/ first so any extract/perms/verify failure can roll back; keep it on success for manual rollback.
IFS= read -r -d '' SNAPSHOT_BODY <<'SNAPSHOT_BODY' || true
set -eu
app=${PI_REMOTE_APP_DIR:-/opt/pi-remote/app}
cd "$app"
if [ -L web ] || [ -L web.prev ]; then echo "FAIL web_symlink"; exit 1; fi
rm -rf web.prev web.failed web.next
if [ -d web ]; then
  cp -a web web.prev
  echo "OK web_prev_kept"
else
  echo "OK web_prev_absent"
fi
SNAPSHOT_BODY

# Restore on failure: prefer web.prev; fall back to web.old on first deploy or mid-swap failure.
IFS= read -r -d '' RESTORE_BODY <<'RESTORE_BODY' || true
set -eu
app=${PI_REMOTE_APP_DIR:-/opt/pi-remote/app}
cd "$app"
src=web.prev
if [ ! -d "$src" ]; then
  if [ -d web.old ]; then
    src=web.old
  else
    echo "FAIL web_prev_missing"
    exit 1
  fi
fi
rm -rf web.failed
if [ -d web ]; then mv web web.failed; fi
mv "$src" web
rm -rf web.next
echo "OK web_restored"
RESTORE_BODY

# Normalize permissions: dirs 755, files 644 (a+rX adds exec bit on dirs); verify lazy chunks under web/assets are world-readable.
IFS= read -r -d '' PERMS_BODY <<'PERMS_BODY' || true
set -eu
app=${PI_REMOTE_APP_DIR:-/opt/pi-remote/app}
cd "$app"
if [ -L web ]; then echo "FAIL web_symlink"; exit 1; fi
chown -R root:root web || { echo "FAIL perms_web_owner"; exit 1; }
chmod -R a+rX,go-w web || { echo "FAIL perms_web_mode"; exit 1; }
# Lazy chunks under web/assets must be world-readable like entry assets, and all directories must be traversable.
bad=$(find web -type f -not -perm -004 -print)
if [ -n "$bad" ]; then
  echo "FAIL perms_web_unreadable"
  printf '%s\n' "$bad"
  exit 1
fi
bad=$(find web -type d -not -perm -001 -print)
if [ -n "$bad" ]; then
  echo "FAIL perms_web_untraversable"
  printf '%s\n' "$bad"
  exit 1
fi
echo "OK web_perms"
PERMS_BODY

restore_web() {
  if run_web_remote "$RESTORE_BODY"; then
    green "  Automatically restored previous web/"
    # The previous version may have been deployed before the perms fix: re-apply readable permissions after restoring.
    run_web_remote "$PERMS_BODY" || red "  Warning: permission normalization failed after restore; inspect web/ on the server manually."
    return 0
  fi
  red "  Automatic restore failed (no web.prev/ or web.old/, or restore command failed)."
  red "  SSH into $server immediately and inspect /opt/pi-remote/app/web*; restore from web-legacy-backup/ if needed."
  return 1
}

# Remote script executed on the server: byte-for-byte identical to $webBody in deploy-web.ps1; keep both sides in sync.
IFS= read -r -d '' WEB_BODY <<'WEB_BODY' || true
set -eu
cd /opt/pi-remote/app
if [ -L web ] || [ -L web-legacy-backup ] || [ -L data ] || [ -L data/accounts ] || [ -L data/rooms ]; then echo "FAIL web_symlink refusing to follow a symlink into web or data; nothing deleted"; exit 1; fi
mkdir -p data/accounts
if [ -d web ] && [ ! -d web-legacy-backup ]; then mv web web-legacy-backup; fi
# Extract into web.next and swap atomically so visitors never see mixed versions and stale assets do not pile up.
rm -rf web.next
mkdir -p web.next
tar -xf /tmp/pi-web-dist.tar -C web.next
rm -f /tmp/pi-web-dist.tar
# Already-open pages may still lazy-load hashed chunks from the previous index: carry over assets modified within the last 7 days (never overwriting new files).
# cp -p preserves original mtime so carried files naturally age out after 7 days instead of accumulating forever.
if [ -d web/assets ]; then mkdir -p web.next/assets; find web/assets -maxdepth 1 -type f -mtime -7 -exec sh -c 'for f do b=$(basename "$f"); [ -e "web.next/assets/$b" ] || cp -p "$f" "web.next/assets/$b"; done' sh {} +; fi
if [ -d web ]; then rm -rf web.old; mv web web.old; fi
mv web.next web
rm -rf web.old
# Match relay: code is owned by root and read-only to the service user; do not chown the whole app tree to pi-remote.
chown -R root:root web
echo "web files ready"
WEB_BODY

run_web_remote "$SNAPSHOT_BODY" || die "Snapshot of previous version failed; web/ untouched, stopped."
if ! run_web_remote "$WEB_BODY"; then
  red "Remote extract/swap failed"
  restore_web || true
  die "Deploy failed: attempted to restore previous version (see output above)"
fi
if ! run_web_remote "$PERMS_BODY"; then
  red "web/ permission normalization failed"
  restore_web || true
  die "Deploy failed: attempted to restore previous version (see output above)"
fi
green "  Permissions normalized: directories traversable, files (including lazy chunks) readable by service user"

step "==> 4/4 Verifying"
# Main JS/CSS filenames are content-hashed: pull them from the freshly built index.html to verify the new version is live.
paths=(/ /favicon.svg /verify.html)
while IFS= read -r asset; do
  [ -n "$asset" ] && paths+=("$asset")
done < <(grep -Eo '(src|href)="/assets/index-[^"]+\.(js|css)"' "$root/web/index.html" | sed -E 's/^(src|href)="//; s/"$//')
# Also sample one non-entry lazy chunk to verify hashed on-demand assets are readable by the service user.
lazy=""
if [ -d "$root/web/assets" ]; then
  for f in "$root/web/assets"/*.js; do
    [ -f "$f" ] || continue
    b=${f##*/}
    case "$b" in index-*) ;; *) lazy=$b; break ;; esac
  done
fi
if [ -n "$lazy" ]; then paths+=("/assets/$lazy"); fi
failed=0
if [ "${#paths[@]}" -lt 5 ]; then
  failed=$((failed + 1))
  red "  Main JS/CSS not found in web/index.html (incomplete build output?)"
fi
for p in "${paths[@]}"; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 --retry 2 --retry-delay 1 "$viewer_base$p" || true)
  if [ "$code" = "200" ]; then
    green "  $p -> $code"
  else
    failed=$((failed + 1))
    red "  $p -> ${code:-no response}"
  fi
done
if [ "$failed" -ne 0 ]; then
  red "$failed URL(s) failed verification: starting automatic restore of previous version"
  restore_web || true
  die "$failed URL(s) failed verification; attempted to restore previous version (see output above)"
fi
echo
green "DONE. Open $viewer_base/"
echo "Smoke verification page: $viewer_base/verify.html"
echo "Previous version is kept on the server at /opt/pi-remote/app/web.prev/; to roll back manually:"
echo "  ssh $server 'cd /opt/pi-remote/app && rm -rf web.failed && mv web web.failed && mv web.prev web && systemctl restart pi-remote.service'"
echo "The viewer token lives in /etc/pi-remote.env on the server. Do not put it in the repo, arguments, or output of this command."
