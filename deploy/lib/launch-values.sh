# Sourced by managed launchers only. Requires Bash 3.2 or newer.
# Never evaluate credentials or place them on a process command line.
read_pi_launch_values() {
  local file=$1 scope=$2 key val
  case "$file" in
    */pi-remote-exit/pi-remote-credentials-*.tmp) ;;
    *) echo "[error] Invalid private launcher file" >&2; return 1 ;;
  esac
  if [ ! -f "$file" ] || [ ! -O "$file" ] || [ -L "$file" ]; then
    echo "[error] Private launcher values unavailable. Start again from Pi Remote." >&2
    return 1
  fi
  exec 8<"$file" || return 1
  rm -f -- "$file" || return 1
  while IFS= read -r -d '' key <&8; do
    IFS= read -r -d '' val <&8 || return 1
    case "$scope:$key" in
      pi:PI_REMOTE_TOKEN|pi:PI_REMOTE_DEVICE_TOKEN|pi:PI_REMOTE_RELAY) ;;
      pi:PI_REMOTE_LAUNCH_ID)
        [ "${#val}" = 32 ] || return 1
        case "$val" in *[!0-9a-f]*) return 1 ;; esac ;;
      pi:PI_REMOTE_DEVICE_KEY_FILE)
        case "$val" in /*) ;; *) return 1 ;; esac ;;
      window:PI_CODING_AGENT_DIR|window:PI_CODING_AGENT_SESSION_DIR) ;;
      window:PI_REMOTE_*)
        case "$key" in *[!A-Z0-9_]*) return 1 ;; esac ;;
      *) return 1 ;;
    esac
    export "$key=$val"
  done
  exec 8<&-
}

prepare_pi_window() {
  local file=$1 key
  for key in "${!PI_REMOTE_@}"; do
    case "$key" in
      PI_REMOTE_SUPERVISED|PI_REMOTE_EXIT_FILE) ;;
      *) unset "$key" ;;
    esac
  done
  unset PI_CODING_AGENT_DIR PI_CODING_AGENT_SESSION_DIR ATTACH_ENV_FILE
  if [ "$file" != "-" ]; then read_pi_launch_values "$file" window || return 1; fi
}

# Bash defers traps when a foreground child is running. Use interruptible
# wait, give the child the actual terminal, and forward a wrapper-only
# hangup or stop before leaving. A request to stop must override exit 75.
forward_pi_stop() {
  if [ -z "$pi_child" ]; then pi_signal=$1; return; fi
  trap '' HUP INT TERM
  kill -s "$1" "$pi_child" 2>/dev/null || true
  wait "$pi_child" 2>/dev/null || true
  case "$1" in
    HUP) exit 129 ;;
    INT) exit 130 ;;
    TERM) exit 143 ;;
  esac
}

run_pi_with_signals() {
  local pi_child= pi_signal= pi_rc
  trap 'forward_pi_stop HUP' HUP
  trap 'forward_pi_stop INT' INT
  trap 'forward_pi_stop TERM' TERM
  (trap - HUP INT QUIT TERM; exec "$@") <&0 &
  pi_child=$!
  if [ -n "$pi_signal" ]; then forward_pi_stop "$pi_signal"; fi
  wait "$pi_child"
  pi_rc=$?
  trap - HUP INT TERM
  return "$pi_rc"
}
