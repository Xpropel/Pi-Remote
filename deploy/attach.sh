#!/bin/sh
# pi-remote attach wrapper (macOS / Linux; Windows uses attach.cmd): same arguments as node deploy/attach.cjs
# Works when symlinked into PATH: follows symlinks back to deploy/. Falls back to Homebrew and /usr/local if node is not in PATH (e.g., launched via launchd or cron).
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case "$link" in
    /*) self=$link ;;
    *) self=$(dirname "$self")/$link ;;
  esac
done
dir=$(cd "$(dirname "$self")" && pwd) || exit 1

# nvm installs node under ~/.nvm/versions/node/<version>/bin, which is absent from launchd / cron / systemd PATH.
# Pick the latest version (sort -V is supported by both Ubuntu coreutils and macOS).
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
exec "$node_bin" "$dir/attach.cjs" "$@"
