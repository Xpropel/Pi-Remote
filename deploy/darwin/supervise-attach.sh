#!/bin/sh
# Supervisor loop for the pi-remote attach window (macOS, run by device.sh up
# inside the pi-remote-attach tmux session).
#
# Runs the given command (node deploy/attach.cjs ...) and relaunches it only
# when attach asks for a self-restart by exiting with code 75 (system
# operations: restart_host / update_components). PI_REMOTE_SUPERVISED=1 is
# exported by the launcher (device.sh up) so attach knows this loop exists.
# Any other exit code ends the loop and becomes this script's exit code, so
# ordinary failures keep their usual pane-dead diagnostics.
# A pre-existing tmux server can belong to a different Pi profile.
# Read overrides once and preserve them across supervised restarts.
if [ -z "${BASH_VERSION:-}" ]; then exec /bin/bash "$0" "$@"; fi
. "$(dirname "$0")/../lib/launch-values.sh" || exit 1
if [ -n "${PI_REMOTE_WINDOW_VALUES:-}" ]; then
  prepare_pi_window "$PI_REMOTE_WINDOW_VALUES" || exit 1
fi
while true; do
  run_pi_with_signals "$@"
  exit_code=$?
  if [ "$exit_code" -ne 75 ]; then
    exit "$exit_code"
  fi
  sleep 1
done
