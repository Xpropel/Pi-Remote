#!/usr/bin/env bash
# sync-extension.sh -- sync the pi-remote extension to pi's personal extensions directory (macOS / Linux; Windows uses sync-extension.ps1)
# Usage: deploy/sync-extension.sh
# When to run: after every edit to extension/pi-remote-sync.ts; restart pi for changes to take effect.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# Complete installations share the transactional installer with PowerShell.
# Keep a copy-only fallback for older, standalone extension bundles.
if [ -f "$root/deploy/lib/sync-profile.cjs" ]; then
  command -v node >/dev/null 2>&1 || { echo "Install Node.js to sync the extension." >&2; exit 1; }
  exec node "$root/deploy/lib/sync-profile.cjs"
fi
src="$root/extension/pi-remote-sync.ts"
agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
dst_dir="$agent_dir/extensions"
dst="$dst_dir/pi-remote-sync.ts"

if [ ! -f "$src" ]; then
  echo "Extension source not found: $src" >&2
  exit 1
fi
if [ -e "$agent_dir/pi-remote.json" ] || [ -L "$agent_dir/pi-remote.json" ]; then
  echo "Existing Pi profile detected. Use the full checkout to sync the extension." >&2
  exit 1
fi
# During development the extension is often symlinked to the source file: skip copying so we do not replace the link with a stale copy.
if [ "$src" -ef "$dst" ]; then
  echo "OK extension is already linked to source; no sync needed -> $dst"
else
  mkdir -p "$dst_dir"
  # Write to a temp file and rename atomically so a starting pi never reads a half-written extension and failures leave no partial temp file.
  tmp="$dst.tmp.$$"
  trap 'rm -f -- "$tmp"' EXIT
  cp "$src" "$tmp"
  mv -f "$tmp" "$dst"

  md5_of() {
    if command -v md5sum >/dev/null 2>&1; then
      md5sum "$1" | cut -d' ' -f1
    else
      md5 -q "$1"
    fi
  }
  h1=$(md5_of "$src")
  h2=$(md5_of "$dst")
  if [ "$h1" != "$h2" ]; then
    echo "MD5 mismatch, sync failed: $h1 vs $h2" >&2
    exit 1
  fi

  echo "OK extension synced -> $dst"
  echo "  md5 = $h1"
fi

echo "Standalone copy only. Restart Pi to load it. Run npm run personal in the full checkout for auto-attach."
