#!/usr/bin/env bash
# Executed over SSH by both deploy-relay entry points. A single remote
# process owns staging, the swap, the service restart and recovery.
set -euo pipefail
umask 077

app=${PI_REMOTE_APP_DIR:-/opt/pi-remote/app}
unit=${PI_REMOTE_UNIT_FILE:-/etc/systemd/system/pi-remote.service}
envfile=${PI_REMOTE_ENV_FILE:-/etc/pi-remote.env}
dropin=${PI_REMOTE_DROPIN_FILE:-/etc/systemd/system/pi-remote.service.d/override.conf}
action=${1:-}
upload=
staging=
unit_temp=
restore_on_failure=0

fail() { printf 'FAIL %s\n' "$1" >&2; exit 1; }

check_configuration() {
  local item
  for item in "$@"; do
    [ ! -L "$item" ] || fail linked_configuration
    if [ -e "$item" ]; then [ -f "$item" ] && [ -r "$item" ] || fail unreadable_configuration; fi
  done
}

check_recovery_copy() {
  [ -d "$1" ] && [ -f "$1/server.js" ] && [ -s "$1/server.js" ] && [ ! -L "$1/server.js" ] || fail no_recovery_copy
  check_configuration "$1/config.json" "$1/.previous-service"
}

check_host() {
  [ -d "$app" ] && [ ! -L "$app" ] || fail missing_app_directory
  cd "$app"
  for item in relay relay.cur relay.prev relay.prev.1 relay.failed data data/accounts data/rooms logs; do
    [ ! -L "$item" ] || fail data_symlink
    if [ -e "$item" ]; then [ -d "$item" ] || fail unexpected_file; fi
  done
  check_configuration "$unit" "$envfile" "$dropin" relay/config.json package.json
  if [ -d relay.cur ]; then check_recovery_copy relay.cur; fi
  if [ -f "$unit" ]; then
    if grep -Eiq '^[[:space:]]*([^#;[:space:]].*)?PI_REMOTE_(LOCAL|VIEWER|ADMIN)_TOKEN[[:space:]]*=' "$unit"; then
      fail unit_contains_token
    elif [ "$?" != 1 ]; then
      fail unreadable_configuration
    fi
  fi
  for tool in systemctl flock sha256sum curl tar; do
    command -v "$tool" >/dev/null 2>&1 || fail "missing_$tool"
  done
  [ -w "$app" ] && [ -w "$(dirname "$unit")" ] || fail need_system_install_permissions
}

install_unit() {
  unit_temp=$(mktemp "$unit.XXXXXXXX")
  install -m 644 "$1" "$unit_temp"
  mv -f "$unit_temp" "$unit"
  unit_temp=
}

# A partial copy must never be installed over the working service during
# automatic recovery. The staging directory and relay.cur share a volume.
backup_unit() {
  if [ -f "$unit" ]; then
    cp -p "$unit" "$staging/previous-service"
    mv -fT "$staging/previous-service" relay.cur/.previous-service
  fi
}

# Both an update and an operator-requested rollback must retain the
# running code and unit until their replacement has restarted safely.
save_running_release() {
  mv relay relay.cur
  restore_on_failure=1
  chmod 700 relay.cur
  backup_unit
}

# Only staged release code is safe to make readable. Unrelated files at
# the application root may include private archives and deployment notes.
# Apply permissions before carrying local settings into the release.
prepare_code() (
  set -eu
  local source=$1
  chown -R root:root "$source" || { echo "FAIL perms_tree_owner"; exit 1; }
  find "$source" -type d -exec chmod 755 {} + || { echo "FAIL perms_norm_dir"; exit 1; }
  find "$source" -type f -exec chmod 644 {} + || { echo "FAIL perms_norm_file"; exit 1; }
)

check_release() {
  local sha=$1 actual source runtime
  actual=$(sha256sum <"$upload")
  [ "${actual%% *}" = "$sha" ] || fail checksum_mismatch
  staging=$(mktemp -d "$app/.relay-stage.XXXXXXXX")
  tar -xzf "$upload" --no-same-owner --no-same-permissions -C "$staging" || fail bad_archive
  source=$staging/relay
  [ -f "$staging/pi-remote.service" ] && [ -d "$source" ] || fail missing_release
  local invalid
  invalid=$(find "$staging" \( ! -type f ! -type d -o -type f -links +1 \) -print -quit) || fail invalid_release_entry
  [ -z "$invalid" ] || fail invalid_release_entry
  [ -z "$(find "$source" -type f ! -name '*.js' ! -name '*.mjs' ! -name '*.cjs' ! -name protocol.json -print -quit)" ] ||
    fail unexpected_release_file
  if grep -Eiq 'PI_REMOTE_((LOCAL|VIEWER|ADMIN)_TOKEN|PERSIST_TRANSCRIPTS)[[:space:]]*=' "$staging/pi-remote.service"; then
    fail unexpected_unit_environment
  elif [ "$?" != 1 ]; then
    fail unreadable_configuration
  fi
  runtime=$(awk '/^ExecStart=\/[^ ]+\/node relay\/server\.js$/ { sub(/^ExecStart=/, "");print $1 }' "$staging/pi-remote.service")
  case "$runtime" in /usr/local/bin/node|/usr/bin/node) ;; *) fail unsupported_unit_command ;; esac
  if [ ! -x "$runtime" ] && [ -x /usr/bin/node ]; then
    runtime=/usr/bin/node
    sed -i 's|^ExecStart=/usr/local/bin/node |ExecStart=/usr/bin/node |' "$staging/pi-remote.service"
  fi
  runtime=${PI_REMOTE_SERVICE_NODE:-$runtime}
  [ -x "$runtime" ] || fail node_not_found
  # Never open production configuration or bind a port during validation.
  # The staged code must load with only installed dependencies and SQLite.
  if ! (cd "$source" && env -i PATH=/usr/local/bin:/usr/bin:/bin "$runtime" --permission \
      --allow-fs-read="$source" --allow-fs-read="$app/node_modules" --allow-fs-read="$app/package.json" -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (major < 22 || (major === 22 && minor < 18)) process.exit(1);
    const protocol = require("./protocol.json");
    if (protocol.proto !== 5 || protocol.minProto !== 5 ||
        require("./api/contract.mjs").DATA_PROTOCOL !== protocol.proto) process.exit(1);
    if (typeof require("./server.js").startRelay !== "function" ||
        typeof require("ws").WebSocket !== "function") process.exit(1);
    require("./catalogWorker.js");
    const db = new (require("node:sqlite").DatabaseSync)(":memory:");
    db.close();
  ' >/dev/null 2>&1); then
    fail "release_load_failed (check Node 22.18+, ws, SQLite and the relay file list)"
  fi
  prepare_code "$source"
  echo "OK checksum_and_runtime"
  # Preserve local configuration, never a removed executable or API tree.
  # An interrupted swap may have moved the original out of the way
  # without installing its successor. Do not start on default settings.
  local item name settings=relay
  if [ ! -d relay ] && [ -d relay.cur ]; then settings=relay.cur; fi
  if [ -d "$settings" ]; then
    for item in "$settings"/* "$settings"/.[!.]*; do
      [ -e "$item" ] || continue
      name=${item##*/}
      case "$name" in *.js|*.cjs|*.mjs|*.mts|protocol.json|api|store|node_modules|.previous-service|.no-service) continue ;; esac
      if [ ! -e "$source/$name" ]; then cp -a "$item" "$source/$name"; fi
    done
  fi
}

# Permissions are applied before starting the new service. Never broaden
# access to credentials, including the copies in the recovery directories.
restart_release() (
set -eu
app=${PI_REMOTE_APP_DIR:-/opt/pi-remote/app}
envfile=${PI_REMOTE_ENV_FILE:-/etc/pi-remote.env}
dropin=${PI_REMOTE_DROPIN_FILE:-/etc/systemd/system/pi-remote.service.d/override.conf}
unit=${PI_REMOTE_UNIT_FILE:-/etc/systemd/system/pi-remote.service}
cfg=$app/relay/config.json
persist=0
if [ -f "$envfile" ] && grep -Eq '^[[:space:]]*PI_REMOTE_PERSIST_TRANSCRIPTS=[^[:space:]#]+' "$envfile"; then
  persist=1
fi
if [ -f "$dropin" ] && grep -Eq '^[[:space:]]*Environment=.*PI_REMOTE_PERSIST_TRANSCRIPTS=[^[:space:]#]+' "$dropin"; then
  persist=1
fi
if [ "$persist" -eq 1 ]; then
  echo "WARN persist_transcripts_is_set"
else
  echo "OK persist_transcripts_unset"
fi
if [ -f "$dropin" ]; then
  echo "WARN legacy_dropin_present"
fi
if [ -f "$envfile" ]; then
  # Permissions are a security boundary: fail immediately instead of swallowing errors and printing OK (past incident class).
  chmod 600 "$envfile" || { echo "FAIL perms_env_mode $envfile"; exit 1; }
  mode=$(stat -c %a "$envfile" || echo unknown)
  if [ "$mode" = "600" ]; then
    echo "OK env_mode_600"
  else
    echo "WARN env_mode=$mode"
  fi
else
  echo "WARN missing_env_file"
fi
token_ok=0
if [ -f "$envfile" ] && grep -Eq '^[[:space:]]*PI_REMOTE_LOCAL_TOKEN=.+' "$envfile" && grep -Eq '^[[:space:]]*PI_REMOTE_VIEWER_TOKEN=.+' "$envfile"; then
  token_ok=1
  echo "OK env_token_names_present"
fi
if [ "$token_ok" -eq 0 ] && [ -f "$dropin" ] && grep -Eq '^[[:space:]]*Environment=.*PI_REMOTE_LOCAL_TOKEN=.+' "$dropin" && grep -Eq '^[[:space:]]*Environment=.*PI_REMOTE_VIEWER_TOKEN=.+' "$dropin"; then
  token_ok=1
  echo "OK dropin_token_names_present"
fi
if [ "$token_ok" -eq 0 ] && [ -f "$cfg" ] && grep -Eq '"localToken"[[:space:]]*:[[:space:]]*"[^"]+"' "$cfg" && grep -Eq '"viewerToken"[[:space:]]*:[[:space:]]*"[^"]+"' "$cfg"; then
  token_ok=1
  echo "OK config_json_token_names_present"
fi
if [ "$token_ok" -eq 0 ]; then
  echo "WARN token_not_found"
fi
chmod 644 "$unit" || { echo "FAIL perms_unit_mode $unit"; exit 1; }
if ! id pi-remote >/dev/null 2>&1; then
  useradd --system --home "$app" --shell /usr/sbin/nologin pi-remote || { echo "FAIL useradd_pi_remote"; exit 1; }
fi
mkdir -p "$app/data/accounts" "$app/data/rooms" "$app/logs" || { echo "FAIL mkdir_data $app"; exit 1; }
# The staged files already have final modes. Do not recurse over a
# deployment root, web builds, dependencies, backups or private notes.
chown root:root "$app" || { echo "FAIL perms_app_owner $app"; exit 1; }
chmod u+rwx,go-w,go+x "$app" || { echo "FAIL perms_app_mode $app"; exit 1; }
if [ -f "$app/package.json" ]; then
  chown root:pi-remote "$app/package.json" || { echo "FAIL perms_package_owner"; exit 1; }
  chmod 640 "$app/package.json" || { echo "FAIL perms_package_mode"; exit 1; }
fi
service_uid=$(id -u pi-remote) || { echo "FAIL perms_service_uid"; exit 1; }
service_gid=$(id -g pi-remote) || { echo "FAIL perms_service_gid"; exit 1; }
find "$app/data" "$app/logs" ! -type l \( ! -uid "$service_uid" -o ! -gid "$service_gid" \) -exec chown pi-remote:pi-remote {} + || { echo "FAIL perms_data_owner $app/data $app/logs"; exit 1; }
# The index holds device names, project paths, and session titles: tighten existing files (systemd UMask=0077 covers new files).
find "$app/data" "$app/logs" ! -type l \( -perm -040 -o -perm -020 -o -perm -010 -o -perm -004 -o -perm -002 -o -perm -001 \) -exec chmod go-rwx {} + || { echo "FAIL perms_data_mode $app/data $app/logs"; exit 1; }
# config.json is owned by root and group-readable by pi-remote (600 root would prevent the service from reading it).
if [ -f "$cfg" ]; then
  chown root:pi-remote "$cfg" || { echo "FAIL perms_config_owner $cfg"; exit 1; }
  chmod 640 "$cfg" || { echo "FAIL perms_config_mode $cfg"; exit 1; }
fi
echo "OK code_owned_by_root"
echo "OK service_user"
set -e
systemctl daemon-reload
systemctl restart pi-remote.service
systemctl is-active pi-remote.service
)
verify_release() (
  set -eu
  want=${1:-}
  node_bin=${PI_REMOTE_SERVICE_NODE:-node}
  # Match the viewer installer without sourcing settings as shell code.
  # Keep one Node process for all probes and require a complete HTTP 200.
  if "$node_bin" -e '
    const fs = require("node:fs");
    const { spawnSync } = require("node:child_process");
    const [want, envFile, config] = process.argv.slice(1);
    function read(file) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return null;
      if (!stat.isFile()) process.exit(2);
      return fs.readFileSync(file, "utf8");
    }
    let value = process.env.PI_REMOTE_VIEWER_PORT;
    try {
      if (!value) {
        const values = (read(envFile) || "").replace(/^\uFEFF/, "").matchAll(/^[ \t]*PI_REMOTE_VIEWER_PORT[ \t]*=(.*)$/gm);
        for (const match of values) value = match[1].trim().replace(/[ \t]+#.*$/, "").replace(/^(["\x27])(\d+)\1$/, "$2");
      }
      if (!value) {
        const settings = JSON.parse((read(config) ?? "{}").replace(/^\uFEFF/, ""));
        if (!settings || typeof settings !== "object" || Array.isArray(settings)) process.exit(2);
        if (settings.viewerPort !== undefined && !Number.isSafeInteger(settings.viewerPort)) process.exit(2);
        value = settings.viewerPort ?? 7002;
      }
    } catch { process.exit(2); }
    const port = Number(value);
    if (!/^\d+$/.test(String(value).trim()) || port < 1 || port > 65535) process.exit(2);
    for (let attempt = 0; attempt < 5; attempt++) {
      const result = spawnSync("curl", [
        "--disable", "--noproxy", "*", "-fsS", "--max-time", "3", "--max-filesize", "65536",
        "--write-out", "\n%{http_code}", "http://127.0.0.1:" + port + "/healthz",
      ], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", maxBuffer: 65540 });
      if (!result.error && result.status === 0 && result.stdout.endsWith("\n200")) {
        try {
          const h = JSON.parse(result.stdout.slice(0, -4));
          if (h?.ok === true && Number.isInteger(h.proto) && (!want || h.proto === Number(want))) process.exit(0);
        } catch { /* A fall-through page or broken reply cannot confirm the release. */ }
      }
      if (attempt < 4 && spawnSync("sleep", ["1"], { stdio: "ignore" }).status !== 0) process.exit(1);
    }
    process.exit(1);
  ' "$want" "${PI_REMOTE_ENV_FILE:-/etc/pi-remote.env}" "$app/relay/config.json"; then
    [ -d "$app/data/accounts" ] || { echo "FAIL data_accounts_missing"; exit 1; }
    echo "HTTP_CODE=200"
    if [ -n "$want" ]; then echo "OK healthz_proto=$want"; fi
    exit 0
  elif [ "$?" = 2 ]; then
    echo "FAIL invalid_viewer_port"
    exit 1
  fi
  if [ -n "$want" ]; then echo "FAIL healthz_proto_not_$want"; else echo "FAIL healthz"; fi
  exit 1
)

restore_release() {
  local src=relay.prev manual=0
  if [ -d relay.cur ]; then src=relay.cur; fi
  check_recovery_copy "$src"
  staging=$(mktemp -d "$app/.relay-restore.XXXXXXXX")
  local candidate=$staging/relay
  mkdir "$candidate"
  if [ "$action" = rollback ] && [ "$src" = relay.prev ] && [ -d relay ]; then
    manual=1
  fi
  cp -a "$src/." "$candidate/"
  if [ "$manual" = 1 ]; then
    # A code rollback must not undo a later settings change or bring
    # back a deliberately removed credential file.
    if [ -f relay/config.json ]; then
      cp -p relay/config.json "$candidate/config.json"
    else
      rm -f "$candidate/config.json"
    fi
    save_running_release
  fi
  if [ -f "$candidate/.previous-service" ]; then
    install_unit "$candidate/.previous-service"
    rm -f "$candidate/.previous-service"
  fi
  rm -rf relay.failed
  if [ -d relay ]; then mv relay relay.failed; chmod 700 relay.failed; fi
  if ! mv "$candidate" relay; then
    if [ -d relay.failed ] && [ ! -e relay ]; then mv relay.failed relay; chmod 755 relay; fi
    fail restore_move
  fi
  chmod 755 relay
  echo "OK rollback_from $src"
  systemctl daemon-reload
  systemctl restart pi-remote.service
  verify_release
  systemctl is-active pi-remote.service
  if [ "$manual" = 1 ]; then
    restore_on_failure=0
    mv -T relay.cur relay.failed
  fi
  # Keep the recovery source until the restored service proves healthy.
  if [ "$src" = relay.cur ]; then
    rm -rf relay.cur
  elif [ -d relay.prev.1 ]; then
    rm -rf relay.prev
    mv relay.prev.1 relay.prev
  fi
  echo "OK data_accounts_kept"
}

clear_staging() {
  if [ -n "$unit_temp" ]; then rm -f "$unit_temp"; unit_temp=; fi
  if [ -n "$staging" ]; then rm -rf "$staging"; staging=; fi
}

finish() {
  local status=$?
  trap - EXIT INT TERM HUP
  set +e
  clear_staging
  if [ -n "$upload" ]; then rm -f "$upload"; fi
  if [ "$status" != 0 ] && [ "$restore_on_failure" = 1 ]; then
    if [ "$action" = rollback ]; then
      echo "Rollback failed. Restoring the previously running relay."
    else
      echo "Deploy failed. Automatically rolling back to the previous relay."
    fi
    # The outer EXIT trap is already running. A failed recovery needs
    # its own cleanup without starting another rollback.
    ( set -e; trap 'set +e; clear_staging' EXIT; restore_release )
    if [ "$?" = 0 ]; then
      if [ "$action" = rollback ]; then
        echo "Restored the relay that was running before the rollback attempt."
      else
        echo "Automatically rolled back to the pre-deploy version."
      fi
    else
      echo "Automatic rollback needs attention. Check pi-remote.service and run --rollback." >&2
    fi
  fi
  exit "$status"
}

case "$action" in
  preflight) check_host; echo "OK staging_ready"; exit 0 ;;
  rollback) ;;
  install|discard)
    [[ "${HOME:-}" = /* && "${2:-}" =~ ^\.pi-remote-[A-Za-z0-9]{8,64}\.tgz$ ]] || fail invalid_package
    upload=$HOME/$2
    if [ "$action" = discard ]; then
      # SCP may exit after creating a partial file, before install starts.
      # Only the requesting client's exact generated name is eligible.
      if [ -e "$upload" ] || [ -L "$upload" ]; then
        [ -f "$upload" ] && [ ! -L "$upload" ] || fail unexpected_upload
        rm -f -- "$upload"
      fi
      exit 0
    fi
    [[ "${3:-}" =~ ^[a-f0-9]{64}$ ]] || fail invalid_package
    [ -f "$upload" ] && [ ! -L "$upload" ] || fail missing_upload
    ;;
  *) fail invalid_action ;;
esac
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
check_host
# Hold a kernel lock across the entire change and automatic rollback.
# Closing this connection cannot leave a stale PID or a permanent lock.
exec 9<"$app"
flock -n 9 || fail deploy_in_progress
check_host
if [ "$action" = rollback ]; then
  restore_release
  exit 0
fi
check_release "$3"
mkdir -p data/accounts data/rooms logs
if [ -d relay.cur ]; then
  # A previous run did not confirm its restart. Preserve its known good copy.
  chmod 700 relay.cur
  if [ ! -d relay ] && [ ! -e relay.cur/.previous-service ]; then backup_unit; fi
  rm -rf relay.failed
  if [ -d relay ]; then mv relay relay.failed; chmod 700 relay.failed; fi
  restore_on_failure=1
elif [ -d relay ]; then
  save_running_release
fi
mv "$staging/relay" relay
install_unit "$staging/pi-remote.service"
echo "OK promoted"
restart_release
verify_release 5
restore_on_failure=0
if [ -d relay.cur ]; then
  rm -rf relay.prev.1
  if [ -d relay.prev ]; then mv relay.prev relay.prev.1; fi
  mv relay.cur relay.prev
fi
rm -rf relay.failed
echo "OK data_accounts_kept"
echo "OK release_verified"
