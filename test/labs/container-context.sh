#!/usr/bin/env bash
# Build a scratch image from synthetic inputs. Examine the context itself,
# including files a final-stage COPY would normally hide.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
scratch=$(mktemp -d)
cleanup() { rm -r -- "$scratch"; }
trap cleanup EXIT
cd "$scratch"
mkdir inputs
cp "$root/.dockerignore" inputs
allow=(relay/protocol.json relay/store/sourceProof.js relay/api/contract.mjs team/server.js
  team/protocol/openapi.cjs team/protocol/contract.mjs deploy/team.cjs deploy/docker/team-tls.cjs
  ui/src/relay/data/contract.generated.ts ui/src/pi/main.tsx ui/public/manifest.webmanifest)
deny=(.env deploy/docker/.env team/config.json relay/config.json team/data/private.db team/private.key
  android/keystore.properties ui/public/secret.pem ui/.env.local .personal-web/state.json
  .pi/admin.json relay/storage/keys.jsonl ui/node_modules/local.js deploy/known_hosts)
for file in "${allow[@]}" "${deny[@]}"; do
  mkdir -p "inputs/$(dirname "$file")"
  printf 'fixture\n' >"inputs/$file"
done
printf 'FROM scratch\nCOPY . /\n' > inputs/Dockerfile
docker buildx build --network none --output type=local,dest=received inputs
for name in "${allow[@]}"; do
  test -f "received/$name" || { echo "Missing build input $name" >&2; exit 1; }
done
for name in "${deny[@]}"; do
  test ! -e "received/$name" || { echo "Unexpected build input $name" >&2; exit 1; }
done
echo "Verified required assets and excluded local settings, keys and data."
