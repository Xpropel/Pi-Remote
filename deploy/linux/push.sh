#!/usr/bin/env bash
# push.sh -- push the Linux device kit to a regular user's directory on a server (run on macOS / Linux; see deploy/README.md for design)
# Usage:
#   deploy/linux/push.sh --server root@<your-server-ip> --user <device-user> [--dir <dir>]
#   deploy/linux/push.sh --server <ssh-alias-for-device-user> [--dir <dir>]
# What it does: pack local runtime files (attach, start-pi, extension, protocol, deploy/linux, package*.json) -> upload to login user's home ->
#   extract as the device user into <dir>.new.<pid> staging and run npm ci -> atomic swap (old dir kept as <dir>.prev/) -> sync extension -> doctor.
# Any failure in staging leaves the live dir untouched; an extension sync failure rolls back to the previous dir. Copies .env and chmods 600; never touches relay or /etc/pi-remote.env.
# --user defaults to the SSH login user. Stops if the device user is root (the web UI can execute commands via pi); pass --allow-root to override.
# Placeholder --server values never initiate a connection. Uses deploy/known_hosts (same as deploy-relay.sh).
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
deploy_dir=$(cd "$here/.." && pwd)
root=$(cd "$deploy_dir/.." && pwd)
# OpenSSH splits the option value at spaces even inside a single argv
# entry. Run both tools in deploy/ with a fixed trust file name.
ssh_opts=(-o StrictHostKeyChecking=yes -o UserKnownHostsFile=./known_hosts)
remote_tar=pi-remote-device-kit.tar
kit_files=(
  package.json
  package-lock.json
  .env.example
  relay/readiness.js
  relay/protocol.json
  relay/dirLock.js
  relay/util.js
  relay/access.js
  protocol/v5.json
  extension/pi-remote-sync.ts
  deploy/attach.cjs
  deploy/lib/attach-paths.cjs
  deploy/lib/attach-env.cjs
  deploy/lib/account-keys.cjs
  deploy/lib/attach-keys.cjs
  deploy/lib/component-update.cjs
  deploy/lib/launch-values.sh
  deploy/lib/session-folders.cjs
  deploy/lib/managed-pi.cjs
  deploy/lib/attach-launch.cjs
  deploy/lib/session-stream.cjs
  deploy/lib/attach-library.cjs
  deploy/lib/attach-catalog.cjs
  deploy/lib/attach-mcp.cjs
  deploy/lib/attach-model-access.cjs
  deploy/lib/attach-model-catalog.cjs
  deploy/lib/attach-models.cjs
  deploy/lib/attach-profile.cjs
  deploy/lib/attach-rows.cjs
  deploy/lib/attach-search.cjs
  deploy/lib/attach-sessions.cjs
  deploy/lib/attach-usage.cjs
  deploy/lib/contract.generated.mjs
  deploy/lib/attach-local-mode.cjs
  deploy/lib/attach-sysops.cjs
  deploy/lib/config-io.cjs
  deploy/lib/config-bridge.cjs
  deploy/lib/local-qr.cjs
  deploy/lib/diagnostic-text.cjs
  deploy/lib/window-control.cjs
  deploy/lib/local-config.cjs
  deploy/lib/sync-profile.cjs
  deploy/lib/extension-runtime.cjs
  deploy/lib/read-file.cjs
  deploy/run-pi-hidden.cjs
  deploy/session-library.cjs
  deploy/attach.sh
  deploy/start-pi.sh
  deploy/sync-extension.sh
  deploy/linux/device.cjs
  deploy/linux/device.sh
  deploy/linux/supervise-attach.sh
)

server="root@<your-server-ip>"
user=""
dir=""
allow_root=0
while [ $# -gt 0 ]; do
  case "$1" in
    --server)
      server=${2:-}
      shift 2 || { echo "--server requires a value" >&2; exit 2; }
      ;;
    --server=*) server=${1#--server=}; shift ;;
    --user)
      user=${2:-}
      shift 2 || { echo "--user requires a value" >&2; exit 2; }
      ;;
    --user=*) user=${1#--user=}; shift ;;
    --dir)
      dir=${2:-}
      shift 2 || { echo "--dir requires a value" >&2; exit 2; }
      ;;
    --dir=*) dir=${1#--dir=}; shift ;;
    --allow-root) allow_root=1; shift ;;
    -h | --help)
      sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -t 1 ]; then
  c_green=$'\033[32m' c_yellow=$'\033[33m' c_red=$'\033[31m' c_cyan=$'\033[36m' c_off=$'\033[0m'
else
  c_green="" c_yellow="" c_red="" c_cyan="" c_off=""
fi
green() { printf '%s%s%s\n' "$c_green" "$*" "$c_off"; }
yellow() { printf '%s%s%s\n' "$c_yellow" "$*" "$c_off"; }
red() { printf '%s%s%s\n' "$c_red" "$*" "$c_off"; }
step() { printf '%s%s%s\n' "$c_cyan" "$*" "$c_off"; }
die() {
  red "$*" >&2
  exit 1
}

case "$server" in
  "" | *"<"* | *">"* | *your-server-ip*) die "Replace --server with a real user@host or ssh alias. The placeholder default never initiates a connection." ;;
esac
[[ "$server" =~ ^([a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$ ]] ||
  die "--server must be user@host (or a host alias from ~/.ssh/config)."
if [ -n "$user" ]; then
  [[ "$user" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "--user must be a Linux username (lowercase letters, digits, _, and -): $user"
fi
login_user=""
case "$server" in *@*) login_user=${server%%@*} ;; esac
if [ "${user:-$login_user}" = root ] && [ "$allow_root" != 1 ]; then
  die "Device user is root: the web UI can execute commands via pi, so do not run it as root. Pass --user <regular-user> (create one with adduser on the server first), or --allow-root if you really mean it."
fi
if [ -n "$dir" ]; then
  [[ "$dir" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "--dir must be an absolute path containing only letters, digits, and ._/-: $dir"
  case "$dir/" in
    */./* | */../* | / | //*) die "--dir cannot be / or contain . or .. segments: $dir" ;;
  esac
  dir=${dir%/}
fi
for f in "${kit_files[@]}"; do
  [ ! -L "$root/$f" ] && [ -f "$root/$f" ] && [ -s "$root/$f" ] || die "Missing ${root}/${f} (or file is empty). Stopped without connecting to the server."
done

step "==> 1/3 Packing device kit (${#kit_files[@]} files, excluding .env and node_modules)"
tmp_base=$(cd "${TMPDIR:-/tmp}" && pwd -P)
tar_file=$(mktemp "$tmp_base/pi-device-kit.XXXXXX")
sh_file=$(mktemp "$tmp_base/pi-device-push.XXXXXX")
trap 'rm -f "$tar_file" "$sh_file"' EXIT
# macOS bsdtar includes ._ resource forks and xattr headers by default, which extract as junk files and warnings on GNU tar.
tar_flags=()
if tar --version 2>/dev/null | grep -q bsdtar; then tar_flags=(--no-mac-metadata --no-xattrs); fi
(cd "$root" && COPYFILE_DISABLE=1 tar ${tar_flags[@]+"${tar_flags[@]}"} -cf "$tar_file" "${kit_files[@]}") || die "Packing failed"

step "==> 2/3 Uploading to ${server} (login user's home directory, bypassing /tmp)"
(cd "$deploy_dir" && scp -q "${ssh_opts[@]}" "$tar_file" "$server:$remote_tar") || die "Upload failed"

# Runs on the server: extract, install deps, sync extension, and run doctor as the device user. Args: device user (empty=login user), dir (empty=~user/pi-remote), allow_root.
# Stage under <dir>.new.<pid> first: swap only after extraction and npm ci both succeed so any failure leaves the old directory untouched.
IFS= read -r -d '' PUSH_BODY <<'PUSH_BODY' || true
set -eu
want=${1:-}
dir=${2:-}
allow_root=${3:-0}
tar_in=$HOME/pi-remote-device-kit.tar
me=$(id -un)
[ -n "$want" ] || want=$me
if [ "$want" = root ] && [ "$allow_root" != 1 ]; then echo "FAIL root_user"; exit 1; fi
if ! id "$want" >/dev/null 2>&1; then echo "FAIL no_user $want"; exit 1; fi
if [ "$me" != "$want" ] && [ "$(id -u)" != 0 ]; then echo "FAIL need_root $me"; exit 1; fi
home=$(getent passwd "$want" 2>/dev/null | cut -d: -f6 || true)
# Username was already validated locally to match [a-z0-9_-], so eval-expanding ~user is safe (only used when getent is absent).
if [ -z "$home" ]; then home=$(eval "printf '%s' ~$want"); fi
[ -n "$dir" ] || dir=$home/pi-remote
dir=${dir%/}
[ -n "$dir" ] || { echo "FAIL bad_dir"; exit 1; }
# Leave directories like /root (0700) that the device user cannot enter so find/npm under runuser can restore CWD.
if [ "$me" != "$want" ]; then cd "$home" 2>/dev/null || cd /; fi
as_user() {
  if [ "$me" = "$want" ]; then
    "$@"
  else
    runuser -u "$want" -- env HOME="$home" USER="$want" LOGNAME="$want" PATH="$home/.local/bin:/usr/local/bin:/usr/bin:/bin" "$@"
  fi
}
if [ -L "$dir" ]; then echo "FAIL dir_symlink $dir"; exit 1; fi
staging="${dir}.new.$$"
# Staging shares the same parent directory and filesystem as the live dir so the final mv is atomic.
trap 'rm -f "$tar_in"; rm -rf "$staging"' EXIT
as_user mkdir -p "$(dirname "$dir")" || { echo "FAIL staging_parent $dir"; exit 1; }
as_user rm -rf "$staging"
as_user mkdir -p "$staging" || { echo "FAIL staging $staging"; exit 1; }
if ! as_user tar -xf - -C "$staging" <"$tar_in"; then
  echo "FAIL extract $dir"
  exit 1
fi
# The kit tar preserves the sender's working-copy modes: files packed from a
# macOS tree can land as 600 and dirs as 700, which leaves the shell entry
# points (attach.sh, start-pi.sh, device.sh) without an exec bit. Normalize
# the staged tree before anything runs from it: dirs 755, shell scripts and
# already-executable files 755, plain files 644. node_modules is not touched:
# it does not exist yet (npm ci runs below) and keeps the modes npm gives it.
as_user find "$staging" -type d -exec chmod 755 {} + || { echo "FAIL perms $staging"; exit 1; }
as_user find "$staging" -type f -name '*.sh' -exec chmod 755 {} + || { echo "FAIL perms $staging"; exit 1; }
as_user find "$staging" -type f ! -name '*.sh' \( -perm -100 -o -perm -010 -o -perm -001 \) -exec chmod 755 {} + || { echo "FAIL perms $staging"; exit 1; }
as_user find "$staging" -type f ! -name '*.sh' ! \( -perm -100 -o -perm -010 -o -perm -001 \) -exec chmod 644 {} + || { echo "FAIL perms $staging"; exit 1; }
echo "OK perms_normalized"
echo "OK staged $staging"
# .env is excluded from the archive: copy it from the old directory into staging so the path stays the same after swap; failures leave old dir and .env intact.
if [ -f "$dir/.env" ]; then
  as_user cp -p "$dir/.env" "$staging/.env" || { echo "FAIL env_copy $dir/.env"; exit 1; }
  as_user chmod 600 "$staging/.env" || { echo "FAIL env_chmod $staging/.env"; exit 1; }
  echo "OK env_kept"
else
  echo "OK env_absent"
fi
if ! command -v npm >/dev/null 2>&1; then echo "FAIL no_npm"; exit 1; fi
if ! (cd "$staging" && as_user npm ci --omit=dev --no-audit --no-fund --loglevel=error --registry=https://registry.npmmirror.com >/dev/null); then
  echo "FAIL npm_ci $dir"
  exit 1
fi
echo "OK deps"
# Load the staged distribution as the target user. An incompatible Node,
# missing nested module or mixed protocol must fail before the swap.
if ! (cd "$staging" && as_user node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) process.exit(1);
  require("./deploy/lib/component-update.cjs").validateRuntime(process.cwd());
  if (require("./protocol/v5.json").proto !== 5 ||
      require("./deploy/lib/contract.generated.mjs").DATA_PROTOCOL !== 5 ||
      typeof require("./deploy/attach.cjs").AttachController !== "function" ||
      typeof require("ws").WebSocket !== "function") process.exit(1);
' >/dev/null 2>&1); then
  echo "FAIL invalid_device_kit"
  exit 1
fi
echo "OK device_checked"
# Have the new helper check the selected profile before rotating any
# directories. Standalone bundles have no profile transaction to inspect.
kit_extension() {
  as_user node -e '
    const installer = require(process.argv[1]);
    try {
      if (!installer.syncDeviceKit(process.argv[2], process.argv[3])) process.exitCode = 3;
    } catch (error) {
      console.error(installer.installError(error));
      process.exitCode = 1;
    }
  ' "$1/deploy/lib/sync-profile.cjs" "$2" "$dir"
}
if [ -f "$staging/deploy/lib/sync-profile.cjs" ] && ! kit_extension "$staging" preflight; then
  echo "FAIL extension_preflight"
  exit 1
fi
# Atomic swap: keep the previous dir as <dir>.prev (and the one before as .prev.1), then move staging into place.
rm -rf "$dir.prev.1"
if [ -d "$dir.prev" ]; then mv "$dir.prev" "$dir.prev.1" || { echo "FAIL rotate_prev $dir.prev"; exit 1; }; fi
if [ -d "$dir" ]; then
  mv "$dir" "$dir.prev" || { echo "FAIL swap_old $dir"; exit 1; }
fi
if ! mv "$staging" "$dir"; then
  echo "FAIL swap_new $dir"
  # Swap failed: put the previous directory back.
  if [ -d "$dir.prev" ] && [ ! -e "$dir" ]; then
    mv "$dir.prev" "$dir" && echo "OK swap_restored"
  fi
  exit 1
fi
echo "OK swapped $dir"
# Extension sync uses its own transaction. Restore only the kit here.
# Running an older installer could overwrite the very local edits that
# caused this version to stop.
sync_exit=0
if [ -f "$dir/deploy/lib/sync-profile.cjs" ]; then
  if ! kit_extension "$dir" install; then
    kit_extension "$dir" recover || sync_exit=$?
    if [ "$sync_exit" != 0 ] && [ "$sync_exit" != 3 ]; then
      echo "FAIL extension_recovery"
      exit 1
    fi
  fi
else
  as_user bash "$dir/deploy/sync-extension.sh" >/dev/null || sync_exit=$?
fi
if [ "$sync_exit" != 0 ]; then
  echo "FAIL extension_sync"
  if [ -d "$dir.prev" ]; then
    rm -rf "$dir.failed"
    mv "$dir" "$dir.failed" || { echo "FAIL rollback_new $dir"; exit 1; }
    mv "$dir.prev" "$dir" || { echo "FAIL rollback_old $dir"; exit 1; }
    if [ -d "$dir.prev.1" ]; then mv "$dir.prev.1" "$dir.prev"; fi
    echo "OK restored $dir"
  else
    echo "WARN no_prev_to_restore"
  fi
  exit 1
fi
echo "OK extension_synced"
echo "DOCTOR_BEGIN"
(cd "$dir" && as_user node "$dir/deploy/linux/device.cjs" doctor) || true
echo "DOCTOR_END"
echo "OK done $want $dir"
PUSH_BODY
printf '%s\n' "$PUSH_BODY" | tr -d '\r' >"$sh_file"

step "==> 3/3 Extracting in staging, installing deps, swapping atomically, syncing extension, and running doctor as device user"
set +e
remote_out=$(cd "$deploy_dir" && ssh "${ssh_opts[@]}" "$server" "bash -s -- '$user' '$dir' '$allow_root'" <"$sh_file")
remote_exit=$?
set -e

done_user=""
done_dir=""
in_doctor=0
while IFS= read -r line; do
  if [ "$in_doctor" = 1 ]; then
    if [ "$line" = DOCTOR_END ]; then in_doctor=0; else echo "    $line"; fi
    continue
  fi
  case "$line" in
    "") ;;
    DOCTOR_BEGIN) echo "  Doctor check (device.sh doctor):" && in_doctor=1 ;;
    "OK staged "*) green "  Staged and extracted: ${line#OK staged } (previous version untouched)" ;;
    "OK perms_normalized") green "  Permissions normalized: dirs 755, scripts and executables 755, regular files 644" ;;
    "OK env_kept") green "  .env preserved with mode tightened to 600" ;;
    "OK env_absent") yellow "  No .env yet (the next steps below will generate it)" ;;
    "OK deps") green "  Dependencies installed (npm ci --omit=dev in staging)" ;;
    "OK device_checked") green "  Verified the launcher, protocol and dependencies in staging" ;;
    "FAIL invalid_device_kit") red "  The staged device kit did not load. Check Node 22.18+ and reinstall all files from one release. The previous installation is intact." ;;
    "OK swapped "*) green "  Atomically swapped: ${line#OK swapped }; previous version kept as <dir>.prev/" ;;
    "OK restored "*) yellow "  Extension sync failed; restored previous version: ${line#OK restored } (new version kept in <dir>.failed/)" ;;
    "OK swap_restored") yellow "  Swap failed; previous version restored to original directory" ;;
    "OK extension_synced") green "  Extension synced to device user's ~/.pi/agent/extensions" ;;
    "OK done "*)
      rest=${line#OK done }
      done_user=${rest%% *}
      done_dir=${rest#* }
      ;;
    "FAIL root_user") red "  Device user is root: refusing to run pi as root (pass --allow-root if really needed)" ;;
    "FAIL no_user "*) red "  User ${line#FAIL no_user } does not exist on server: create it first (sudo adduser --disabled-password --gecos '' ${line#FAIL no_user })" ;;
    "FAIL need_root "*) red "  Logging in as ${line#FAIL need_root } cannot install for another user: use root@host with --user, or log in directly as the device user" ;;
    "FAIL dir_symlink "*) red "  Target directory is a symlink; refusing to write through it: ${line#FAIL dir_symlink }" ;;
    "FAIL staging "* | "FAIL staging_parent "*) red "  Failed to create staging directory: ${line#FAIL } (previous version untouched)" ;;
    "FAIL extract "*) red "  Extraction failed: ${line#FAIL extract } (previous version untouched; staging cleaned up)" ;;
    "FAIL perms "*) red "  Permission normalization failed: ${line#FAIL perms } (previous version untouched)" ;;
    "FAIL env_copy "* | "FAIL env_chmod "*) red "  Failed to copy/chmod .env: ${line} (previous version untouched)" ;;
    "FAIL no_npm") red "  npm not found on server (see deploy/README.md section 3 for installing node)" ;;
    "FAIL npm_ci "*) red "  npm ci failed: run cd ${line#FAIL npm_ci } && npm ci --omit=dev on the server for details (previous version untouched)" ;;
    "FAIL swap_old "* | "FAIL swap_new "* | "FAIL rotate_prev "*) red "  Swap failed: ${line} (previous version remains in <dir>.prev/ or original directory)" ;;
    "FAIL extension_preflight") red "  Pi extension check failed. Review local edits and the selected profile on the device. The previous kit was kept." ;;
    "FAIL extension_recovery") red "  Pi extension recovery needs attention. Stop Pi, check disk space and permissions, keep the private recovery record and the .prev directory, then run deploy/sync-extension.sh in the new kit." ;;
    "FAIL extension_sync") red "  Extension sync failed; see OK restored / WARN lines above for whether the previous version was restored" ;;
    "WARN no_prev_to_restore") yellow "  Warning: first install has no previous version to roll back to; new version is active but extension sync failed" ;;
    FAIL*) red "  $line" ;;
    *) echo "  $line" ;;
  esac
done <<<"$remote_out"
[ "$remote_exit" -eq 0 ] || die "Remote step failed (see red messages above). Previous directory and .env were not overwritten with partial output."

d=$done_dir
green "DONE. Kit installed on ${server} at ${d} (user ${done_user})."
echo "Next steps (on the server as $done_user; the first two are only needed once):"
echo "  Install pi:      npm i -g --prefix ~/.local @earendil-works/pi-coding-agent --registry=https://registry.npmmirror.com"
echo "  Configure model: run ~/.local/bin/pi inside tmux, sign in or configure a model, then exit"
echo "  Create .env:     $d/deploy/linux/device.sh init --projects <dir-allowed-for-web-sessions>"
echo "  Pair:            web UI Devices -> Add device, then $d/deploy/linux/device.sh pair XXXX-XXXX"
echo "  Start window:    $d/deploy/linux/device.sh up"
