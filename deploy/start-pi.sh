#!/usr/bin/env bash
# pi-remote: launch pi with pi-remote environment variables (macOS / Linux; Windows uses start-pi.cmd).
# Usage: deploy/start-pi.sh [extra pi args...]   Run inside the project directory where pi should work.
# Variable precedence: .env one level above this script > existing env vars (empty keys in .env do not override env vars).
# .env rules match deploy/attach.cjs: skip blank lines and # comments; trim spaces around keys; trim leading/trailing spaces on values,
# then strip a matching pair of quotes ("a b" or 'a b'); export values literally without executing them. Tolerates CRLF and UTF-8 BOM.
# Compatible with macOS's built-in bash 3.2.

# When symlinked into PATH (ln -s .../deploy/start-pi.sh ~/bin/pi-remote), resolve back to the real deploy/ so .env can still be found.
self=${BASH_SOURCE[0]}
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case "$link" in
    /*) self=$link ;;
    *) self=$(dirname "$self")/$link ;;
  esac
done
script_dir=$(cd "$(dirname "$self")" && pwd)
# Env file: attach injects PI_REMOTE_PI_ENV_FILE when it launches pi, so a pi
# started via `attach --env <file>` reads that same file instead of silently
# falling back to the install-root .env (defect F2). Manual runs keep the
# default: the .env one level above this script.
env_file="${PI_REMOTE_PI_ENV_FILE:-$script_dir/../.env}"

# Trim leading/trailing whitespace and store the result in the variable named by $1 (printf -v avoids a subshell; bash 3.1+).
trim_to() {
  local s=$2
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf -v "$1" '%s' "$s"
}

# tmux 3.4 drops #{pane_dead_status} roughly 40% of the time: attach.cjs / device.cjs inject an exit-code file path on launch,
# and this script writes one exit code line on normal exit, missing pi (127), or signal interruption. Readers still prefer the pane value when present.
# Without the env var, the original exec path runs with zero extra processes.
exit_file=${PI_REMOTE_EXIT_FILE:-}
if [ -n "$exit_file" ]; then
  case "$exit_file" in
    */*) mkdir -p -- "${exit_file%/*}" 2>/dev/null || true ;;
  esac
  write_exit_code() {
    printf '%s\n' "$1" >"$exit_file" 2>/dev/null || true
  }
  trap 'write_exit_code $?' EXIT
  trap 'write_exit_code 129; exit 129' HUP
  trap 'write_exit_code 130; exit 130' INT
  trap 'write_exit_code 143; exit 143' TERM
fi

# nvm installs node/pi under ~/.nvm/versions/node/<version>/bin, which is absent from system service and cron PATH.
# Pick the latest version (sort -V is supported by both Ubuntu coreutils and macOS).
nvm_bins() {
  for base in "${NVM_DIR:-$HOME/.nvm}/versions/node" "$HOME/.nvm/versions/node"; do
    [ -d "$base" ] || continue
    for d in "$base"/*/bin; do
      [ -d "$d" ] && printf '%s\n' "$d"
    done
  done | awk '!seen[$0]++' | sort -V
}

nvm_latest_bin() {
  nvm_bins | while IFS= read -r d; do
    [ -x "$d/$1" ] && printf '%s\n' "$d"
  done | tail -n 1
}

# The parent has already selected the profile and made paths absolute.
# Do not inherit stale device credentials from an existing tmux server.
launch_values=${PI_REMOTE_LAUNCH_VALUES:-}
unset PI_REMOTE_LAUNCH_VALUES
if [ "${PI_REMOTE_PROFILE_BOUND:-}" = 1 ]; then
  unset PI_REMOTE_TOKEN PI_REMOTE_DEVICE_TOKEN PI_REMOTE_DEVICE_KEY_FILE PI_REMOTE_LAUNCH_ID
fi
if [ -f "$env_file" ]; then
  first=1
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    if [ "$first" = 1 ]; then
      line=${line#$'\xef\xbb\xbf'}
      first=0
    fi
    trim_to line "$line"
    case "$line" in "" | "#"*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    trim_to key "${line%%=*}"
    trim_to val "${line#*=}"
    case "$key" in "" | [0-9]* | *[!A-Za-z0-9_]*) continue ;; esac
    if [ ${#val} -ge 2 ]; then
      q=${val:0:1}
      if { [ "$q" = '"' ] || [ "$q" = "'" ]; } && [ "${val:${#val}-1:1}" = "$q" ]; then
        trim_to val "${val:1:${#val}-2}"
      fi
    fi
    [ -n "$val" ] || continue
    case "$key" in
      PI_REMOTE_LAUNCH_VALUES|PI_REMOTE_PROFILE_BOUND|PI_REMOTE_LAUNCH_ID|PI_REMOTE_PID_FILE|PI_REMOTE_EXIT_FILE|PI_REMOTE_PI_ENV_FILE|PI_REMOTE_HIDDEN_SESSION)
        continue ;;
      PI_CODING_AGENT_DIR|PI_CODING_AGENT_SESSION_DIR|PI_REMOTE_PROJECTS|PI_REMOTE_SESSION_ACCESS|PI_REMOTE_DEVICE_KEY_FILE|PI_REMOTE_ATTACH_FILE|PI_REMOTE_LAUNCHER|PI_REMOTE_IDLE_TIMEOUT_MINUTES|PI_REMOTE_PI_BIN)
        if [ "${PI_REMOTE_PROFILE_BOUND:-}" = 1 ]; then continue; fi ;;
    esac
    if [ "$key" = PI_REMOTE_PI_BIN ]; then
      case "$val" in
        /*|pi|'~'|'~/'*) ;;
        *) val=$(dirname "$env_file")/$val ;;
      esac
    fi
    export "$key=$val"
  done < "$env_file"
else
  echo "[warn] $env_file not found, run: node deploy/setup.cjs" >&2
fi

if [ -n "$launch_values" ] || [ -n "$exit_file" ]; then
  . "$script_dir/lib/launch-values.sh" || exit 1
fi
if [ -n "$launch_values" ]; then
  read_pi_launch_values "$launch_values" pi || exit 1
fi
unset launch_values
unset PI_REMOTE_PROFILE_BOUND
# The extension must protect the actual installation, including when
# launched from a project directory or with a separate --env file.
PI_REMOTE_DEPLOY_ROOT=$(cd -P "$script_dir/.." && pwd -P) || exit 1
export PI_REMOTE_DEPLOY_ROOT

if [ -z "${PI_REMOTE_RELAY:-}" ]; then
  echo "[warn] PI_REMOTE_RELAY is empty: the extension will not connect to a relay, pi still works locally" >&2
else
  case "$PI_REMOTE_RELAY" in
    *[\?@#]*) echo "[pi-remote] private relay configured" ;;
    *) echo "[pi-remote] relay=$PI_REMOTE_RELAY" ;;
  esac
fi

# When launched from Terminal / tmux, PATH may omit Homebrew or global npm dirs: check PI_REMOTE_PI_BIN, then PATH, then common locations.
pi_bin=${PI_REMOTE_PI_BIN:-}
case "$pi_bin" in
  pi) pi_bin= ;;
  '~') pi_bin=$HOME ;;
  '~/'*) pi_bin=$HOME/${pi_bin:2} ;;
esac
if [ -n "$pi_bin" ]; then
  if [ ! -f "$pi_bin" ] || [ ! -x "$pi_bin" ]; then
    echo "[error] pi not found: PI_REMOTE_PI_BIN=$pi_bin is not executable" >&2
    exit 127
  fi
else
  pi_bin=$(command -v pi 2>/dev/null || true)
  if [ -z "$pi_bin" ]; then
    nvm_dir=$(nvm_latest_bin pi)
    [ -n "$nvm_dir" ] && pi_bin=$nvm_dir/pi
  fi
  if [ -z "$pi_bin" ]; then
    for c in /opt/homebrew/bin/pi /usr/local/bin/pi "$HOME/.npm-global/bin/pi" "$HOME/.local/bin/pi"; do
      if [ -x "$c" ]; then
        pi_bin=$c
        break
      fi
    done
  fi
  if [ -z "$pi_bin" ]; then
    echo "[error] pi not found: install it (npm i -g) or set PI_REMOTE_PI_BIN in .env" >&2
    exit 127
  fi
fi

# pi is a #!/usr/bin/env node script: even if pi is found by absolute path, missing node in PATH still fails with "env: node: No such file or directory".
# Homebrew and nvm install node and pi in the same directory. If that directory appears later in PATH, an earlier node would be chosen by env instead.
# When an executable node sits next to pi, move that directory to the front of PATH (deduplicating any later occurrence); otherwise prepend it once.
# If no sibling node exists and node is not in PATH, fall back to common locations.
case "$pi_bin" in
  */*) pi_dir=${pi_bin%/*} ;;
  *) pi_dir= ;;
esac

# Compare colon-delimited entries while preserving spaces in directory names. Avoid arrays for bash 3.2 compatibility.
path_front() {
  local dir="$1" rest="$2" out="$1" part=""
  if [ -z "$rest" ]; then
    export PATH="$dir"
    return
  fi
  while :; do
    case "$rest" in
      *:*)
        part=${rest%%:*}
        rest=${rest#*:}
        if [ "$part" != "$dir" ]; then
          out=$out:$part
        fi
        ;;
      *)
        if [ "$rest" != "$dir" ]; then
          out=$out:$rest
        fi
        break
        ;;
    esac
  done
  export PATH="$out"
}

if [ -n "$pi_dir" ] && [ -x "$pi_dir/node" ]; then
  path_front "$pi_dir" "$PATH"
elif ! command -v node >/dev/null 2>&1; then
  for d in /opt/homebrew/bin /usr/local/bin; do
    if [ -x "$d/node" ]; then
      export PATH="$PATH:$d"
      break
    fi
  done
  if ! command -v node >/dev/null 2>&1; then
    nvm_dir=$(nvm_latest_bin node)
    [ -n "$nvm_dir" ] && export PATH="$PATH:$nvm_dir"
  fi
fi

if [ -t 1 ]; then
  printf '\033]0;pi · %s\007' "${PWD##*/}"
fi

# Do not pass -e: the extension in ~/.pi/agent/extensions/ loads automatically, and passing -e opens a second connection that kicks the first offline.
if [ -n "$exit_file" ]; then
  run_pi_with_signals "$pi_bin" "$@"
  exit $?
fi
exec "$pi_bin" "$@"
