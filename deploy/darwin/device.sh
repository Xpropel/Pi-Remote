#!/bin/sh
# pi-remote macOS 设备的命令壳：参数同 node deploy/darwin/device.cjs，device.sh help 看用法。
# 允许从符号链接调用（例如 ln -s ~/pi-remote/deploy/darwin/device.sh ~/.local/bin/pi-remote）。
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case "$link" in
    /*) self=$link ;;
    *) self=$(dirname "$self")/$link ;;
  esac
done

# nvm 的 node 在 ~/.nvm/versions/node/<版本>/bin；launchd / cron 的 PATH 里没有它。
# 按版本序取最新（sort -V：macOS coreutils 支持）。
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

# launchd / cron 的 PATH 往往只有 /usr/bin:/bin，找不到 Homebrew 的 tmux 或 nvm 里的工具。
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
