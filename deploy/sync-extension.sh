#!/usr/bin/env bash
# Sync Pi-Remote after updating a checkout. Windows uses sync-extension.ps1.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
if [ "$#" = 1 ] && [ "$1" = --help ]; then
  echo "Usage: deploy/sync-extension.sh [--replace-extension]"
  echo "Keep local edits by default. With a full installation, stop Pi and use"
  echo "--replace-extension to back up the previous extension before replacing it."
  exit 0
fi
if [ "$#" -gt 1 ] || { [ "$#" = 1 ] && [ "$1" != --replace-extension ]; }; then
  echo "Unknown option. Run deploy/sync-extension.sh --help." >&2
  exit 1
fi
if [ -f "$root/deploy/lib/sync-profile.cjs" ]; then
  command -v node >/dev/null 2>&1 || { echo "Install Node.js to sync the extension." >&2; exit 1; }
  exec node "$root/deploy/lib/sync-profile.cjs" "$@"
fi

# Standalone bundles have no installer or private backup machinery.
# Accept a new destination, a link to this source, or an exact copy only.
src="$root/extension/pi-remote-sync.ts"
agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
dst_dir="$agent_dir/extensions"
dst="$dst_dir/pi-remote-sync.ts"
if [ ! -f "$src" ] || [ ! -s "$src" ]; then
  echo "Extension source missing or empty: $src" >&2
  exit 1
fi
if [ -L "$dst_dir" ]; then
  echo "Check the selected Pi extensions directory link before syncing." >&2
  exit 1
fi
for marker in pi-remote.json .pi-remote-extension.pending .pi-remote-extension.json; do
  if [ -e "$agent_dir/$marker" ] || [ -L "$agent_dir/$marker" ]; then
    echo "Existing Pi profile detected. Use the full checkout to sync the extension." >&2
    exit 1
  fi
done
if [ "$src" -ef "$dst" ]; then
  echo "OK extension is already linked to source; no sync needed -> $dst"
elif [ -e "$dst" ] || [ -L "$dst" ]; then
  if [ ! -L "$dst" ] && [ -f "$dst" ] && cmp -s "$src" "$dst"; then
    echo "OK extension is already current -> $dst"
  else
    echo "Existing extension kept. Review it, then use deploy/sync-extension.sh --replace-extension from the full checkout to back it up and replace it." >&2
    exit 1
  fi
else
  mkdir -p "$dst_dir"
  tmp=$(mktemp "$dst.tmp.XXXXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  cp "$src" "$tmp"
  cmp -s "$src" "$tmp" || { echo "Extension copy could not be verified." >&2; exit 1; }
  ln "$tmp" "$dst"
  echo "OK extension synced -> $dst"
fi
echo "Standalone copy only. Restart Pi to load it. Run npm run personal in the full checkout for auto-attach."
