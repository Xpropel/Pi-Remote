#!/usr/bin/env bash
# push.sh -- push the Linux device kit to a regular user's directory on a server (run on macOS / Linux; see deploy/README.md for design)
# Usage:
#   deploy/linux/push.sh --server root@<your-server-ip> --user <device-user> [--dir <dir>]
#   deploy/linux/push.sh --server <ssh-alias-for-device-user> [--dir <dir>]
#   Add --recover to resolve an interrupted switch without installing another release.
# The kit and installer travel together over SSH. The device user checks the candidate
# before activation. Its private rollback directory is <dir>.releases/.
# --user defaults to the SSH login user. Stops if the device user is root (the web UI can execute commands via pi); pass --allow-root to override.
# Placeholder --server values never initiate a connection. Uses deploy/known_hosts (same as deploy-relay.sh).
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
deploy_dir=$(cd "$here/.." && pwd)
root=$(cd "$deploy_dir/.." && pwd)
# OpenSSH splits the option value at spaces even inside a single argv
# entry. Run both tools in deploy/ with a fixed trust file name.
ssh_opts=(-o StrictHostKeyChecking=yes -o UserKnownHostsFile=./known_hosts)
action=install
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
  deploy/lib/storage-diagnostics.cjs
  deploy/lib/runtime-archive.cjs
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
  deploy/linux/publish-kit.cjs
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
    --recover) action=recover; shift ;;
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
# A release ships the locked dependency. Source trees can use the
# device registry as before. Recovery never needs the package or npm.
if [ "$action" = install ] && { [ -e "$root/deploy/runtime-ws.tgz" ] || [ -L "$root/deploy/runtime-ws.tgz" ]; }; then
  kit_files+=(deploy/runtime-ws.tgz)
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

# Stream both payloads over the same authenticated channel. The SSH login
# account verifies the upload, then drops privileges before accessing any
# installation paths. Only the device account writes to its profile.
IFS= read -r -d '' PUSH_BODY <<'PUSH_BODY' || true
set -eu
umask 077
want=${1:-}
dir=${2:-}
allow_root=${3:-0}
action=${4:-install}
me=$(id -un)
[ -n "$want" ] || want=$me
if [ "$want" = root ] && [ "$allow_root" != 1 ]; then echo "FAIL root_user"; exit 1; fi
if ! id "$want" >/dev/null 2>&1; then echo "FAIL no_user $want"; exit 1; fi
if [ "$me" != "$want" ]; then
  if [ "$(id -u)" != 0 ]; then echo "FAIL need_root $me"; exit 1; fi
  home=$(getent passwd "$want" | cut -d: -f6)
  [ -d "$home" ] || { echo "FAIL no_user $want"; exit 1; }
  # Keep the tar stream on stdin, including when runuser changes uid.
  script=$(cat "$0")
  cd "$home"
  exec runuser -u "$want" -- env -i HOME="$home" USER="$want" LOGNAME="$want" \
    PATH="$home/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    /bin/bash -c "$script" -- "$want" "$dir" "$allow_root" "$action"
fi
[ -n "$dir" ] || dir=$HOME/pi-remote
if [ -L "$dir" ]; then echo "FAIL dir_symlink $dir"; exit 1; fi
parent=$(dirname "$dir")
mkdir -p "$parent" || { echo "FAIL staging_parent $dir"; exit 1; }
parent=$(cd "$parent" && pwd -P)
dir=$parent/$(basename "$dir")
command -v flock >/dev/null || { echo "FAIL no_flock"; exit 1; }
# The profile and the install path can be shared independently.
exec 8<"$HOME"
flock -n 8 || { echo "FAIL busy"; exit 1; }
if ! [ "$parent" -ef "$HOME" ]; then
  exec 9<"$parent"
  flock -n 9 || { echo "FAIL busy"; exit 1; }
fi
staging=$(mktemp -d "$dir.new.XXXXXXXXXX") || { echo "FAIL staging $dir"; exit 1; }
trap 'rm -rf -- "$staging"' EXIT
tar -xf - --no-same-owner --no-same-permissions -C "$staging" || { echo "FAIL extract $dir"; exit 1; }
if [ -n "$(find "$staging" ! -type d ! -type f -print -quit)" ] || [ -e "$staging/.env" ]; then
  echo "FAIL invalid_device_kit"
  exit 1
fi
# The checked-in launch scripts need execute permission even when the
# source tree was checked out with a restrictive mask.
find "$staging" -mindepth 1 -type d -exec chmod 755 {} +
find "$staging" -type f -name '*.sh' -exec chmod 755 {} +
find "$staging" -type f ! -name '*.sh' -exec chmod 644 {} +
echo "OK staged $staging"
# Non-interactive SSH and runuser may skip the device user's nvm setup.
# Match device.sh without sourcing an interactive shell configuration.
if ! command -v node >/dev/null; then
  nvm_bin=$(
    for bin in "${NVM_DIR:-$HOME/.nvm}"/versions/node/*/bin "$HOME"/.nvm/versions/node/*/bin; do
      [ ! -x "$bin/node" ] || printf '%s\n' "$bin"
    done | sort -V | tail -n 1
  )
  if [ -n "$nvm_bin" ]; then export PATH="$nvm_bin:$PATH"; fi
fi
if ! node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) process.exit(1);
' >/dev/null 2>&1; then echo "FAIL no_node"; exit 1; fi

# Recovery uses the just-verified installer and only Node built-ins.
# It can run even if the npm registry is unavailable.
publisher=$staging/deploy/linux/publish-kit.cjs
node "$publisher" recover "$staging" "$dir"
if [ "$action" = recover ]; then echo "OK done $want $dir"; exit 0; fi
if ! command -v npm >/dev/null; then echo "FAIL no_npm"; exit 1; fi
if ! (cd "$staging" && node -e '
  const { execFileSync } = require("node:child_process");
  const { installRuntime } = require("./deploy/lib/runtime-archive.cjs");
  const run = (cwd, args) => execFileSync("npm", [...args, "--loglevel=error"], {
    cwd, stdio: ["ignore", "ignore", "inherit"],
  });
  try { installRuntime(process.cwd(), process.cwd(), run, () => {}); }
  catch (error) {
    if (/runtime archive/i.test(error.message)) console.error(error.message);
    process.exitCode = 1;
  }
'); then
  echo "FAIL npm_ci $dir"
  exit 1
fi
echo "OK deps"
if ! (cd "$staging" && node -e '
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
node "$publisher" install "$staging" "$dir"
echo "DOCTOR_BEGIN"
node "$dir/deploy/linux/device.cjs" doctor || true
echo "DOCTOR_END"
echo "OK done $want $dir"
PUSH_BODY
printf '%s\n' "$PUSH_BODY" | tr -d '\r' >"$sh_file"

checksum() {
  if command -v sha256sum >/dev/null; then sha256sum <"$1" | cut -d' ' -f1
  else shasum -a 256 <"$1" | cut -d' ' -f1; fi
}
runner_hash=$(checksum "$sh_file")
archive_hash=$(checksum "$tar_file")
[[ "$runner_hash" =~ ^[0-9a-f]{64}$ && "$archive_hash" =~ ^[0-9a-f]{64}$ ]] || die "Could not identify the upload."
runner_length=$(wc -c <"$sh_file" | tr -d ' ')
archive_length=$(wc -c <"$tar_file" | tr -d ' ')
# Only validated operation arguments, lengths and computed checksums enter
# this command. The private temporary directory belongs to this SSH session.
command_text=$(cat <<BOOTSTRAP
set -eu
umask 077
upload=\$(mktemp -d "\$HOME/.pi-remote-upload.XXXXXXXXXX")
trap 'rm -rf -- "\$upload"' EXIT
head -c $runner_length >"\$upload/install"
head -c $archive_length >"\$upload/kit"
(cd "\$upload" && printf '%s  %s\\n' $runner_hash install $archive_hash kit | sha256sum -c - >/dev/null 2>&1) ||
  { echo 'FAIL checksum'; exit 1; }
bash "\$upload/install" '$user' '$dir' '$allow_root' '$action' <"\$upload/kit"
BOOTSTRAP
)
step "==> 2/3 Sending the checked device kit to $server"
step "==> 3/3 Checking the remote installation as the device user"
set +e
remote_out=$(cat "$sh_file" "$tar_file" | (cd "$deploy_dir" && ssh -T "${ssh_opts[@]}" "$server" "$command_text"))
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
    "OK env_kept") green "  .env preserved with mode tightened to 600" ;;
    "OK env_absent") yellow "  No .env yet (the next steps below will generate it)" ;;
    "OK deps") green "  Dependencies installed (npm ci --omit=dev in staging)" ;;
    "OK device_checked") green "  Verified the launcher, protocol and dependencies in staging" ;;
    "FAIL invalid_device_kit") red "  The staged device kit did not load. Check Node 22.18+ and reinstall all files from one release. The previous installation is intact." ;;
    "OK swapped "*) green "  Activated ${line#OK swapped }" ;;
    "OK restored "*) yellow "  Restored the prior installation. Kept the failed package at ${line#OK restored }" ;;
    "OK recovered") green "  Confirmed the previously interrupted installation." ;;
    "OK extension_synced") green "  Extension synced with the selected Pi profile." ;;
    "WARN kept "*) yellow "  Kept a private directory for review at ${line#WARN kept }" ;;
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
    "FAIL checksum") red "  Transfer incomplete or damaged. No installer was run." ;;
    "FAIL busy") red "  Another device deployment is running. Let it finish before retrying." ;;
    "FAIL no_flock") red "  Install flock from util-linux on the Linux device." ;;
    "FAIL no_node") red "  Node 22.18 or later is required. Check the device account's SSH PATH and nvm installation." ;;
    "FAIL no_npm") red "  Install npm on the device with Node 22.18 or later." ;;
    "FAIL npm_ci "*) red "  Dependency installation failed. Check the release archive, available disk space and, for source installs, registry access." ;;
    FAIL*) red "  $line" ;;
    *) echo "  $line" ;;
  esac
done <<<"$remote_out"
if [ "$remote_exit" -ne 0 ] || [ -z "$done_dir" ] || [ -z "$done_user" ]; then
  die "Deployment was not confirmed. Check the diagnostics and use --recover if the switch was interrupted."
fi
if [ "$action" = recover ]; then
  green "DONE. Checked for an unfinished device update at $done_dir."
  exit 0
fi

d=$done_dir
green "DONE. Kit installed on ${server} at ${d} (user ${done_user})."
echo "Next steps (on the server as $done_user; the first two are only needed once):"
echo "  Install pi:      npm i -g --prefix ~/.local @earendil-works/pi-coding-agent"
echo "  Configure model: run ~/.local/bin/pi inside tmux, sign in or configure a model, then exit"
echo "  Create .env:     $d/deploy/linux/device.sh init --projects <dir-allowed-for-web-sessions>"
echo "  Pair:            web UI Devices -> Add device, then $d/deploy/linux/device.sh pair XXXX-XXXX"
echo "  Start window:    $d/deploy/linux/device.sh up"
