#!/bin/sh
# pi-remote macOS device wrapper: same arguments as node deploy/darwin/device.cjs; run device.sh help for usage.
# Supports invocation via symlink (e.g., ln -s ~/pi-remote/deploy/darwin/device.sh ~/.local/bin/pi-remote).
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case "$link" in
    /*) self=$link ;;
    *) self=$(dirname "$self")/$link ;;
  esac
done

# nvm installs node under ~/.nvm/versions/node/<version>/bin, which is absent from launchd / cron PATH.
# Pick the latest version (sort -V is supported by macOS coreutils).
nvm_bins() {
  for base in "${NVM_DIR:-$HOME/.nvm}/versions/node" "$HOME/.nvm/versions/node"; do
    [ -d "$base" ] || continue
    for d in "$base"/*/bin; do
      [ -d "$d" ] && printf '%s\n' "$d"
    done
  done | awk '!seen[$0]++' | sort -V
}

nvm_latest_node() {
  nvm_bins | while IFS= read -r d; do
    [ -x "$d/node" ] && printf '%s\n' "$d"
  done | tail -n 1
}

nvm_dir=""
node_bin=$(command -v node 2>/dev/null)
if [ -z "$node_bin" ]; then
  nvm_dir=$(nvm_latest_node)
  [ -n "$nvm_dir" ] && node_bin=$nvm_dir/node
fi
if [ -z "$node_bin" ]; then
  for c in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$c" ]; then
      node_bin=$c
      break
    fi
  done
fi
if [ -z "$node_bin" ]; then
  echo "[error] node not found: install Node.js 22+ or add it to PATH" >&2
  exit 127
fi

# launchd / cron often set PATH to just /usr/bin:/bin, missing Homebrew tmux and nvm tools.
prepend_path() {
  [ -d "$1" ] || return 0
  case ":${PATH:-}:" in
    *":$1:"*) ;;
    *) PATH="$1${PATH:+:$PATH}" ;;
  esac
}
[ -n "$nvm_dir" ] || nvm_dir=$(nvm_latest_node)
prepend_path /usr/local/bin
prepend_path /opt/homebrew/bin
[ -n "$nvm_dir" ] && prepend_path "$nvm_dir"
export PATH

exec "$node_bin" "$(dirname "$self")/device.cjs" "$@"
