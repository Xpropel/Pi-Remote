#!/usr/bin/env bash
# A real HTTPS service with a private throwaway volume and local test CA.
# The test never prints credentials and never uses the operator's .env.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/../.." && pwd)
image=${1:?specify a local team image}
[[ $image =~ ^[a-z0-9._/:-]+$ ]] || exit 2
scratch=$(mktemp -d)
project="pi-remote-qa-$(openssl rand -hex 8)"
printf 'services:\n  team:\n    image: %s\n' "$image" >"$scratch/qa.yml"
export PI_REMOTE_TEAM_BIND=127.0.0.1 PI_REMOTE_TEAM_PUBLIC_ORIGIN=""
export PI_REMOTE_TEAM_PUBLISHED_PORT
PI_REMOTE_TEAM_PUBLISHED_PORT=$(node -e '
 const net = require("node:net")
 const probe = net.createServer()
 probe.listen(0, "127.0.0.1", () => { console.log(probe.address().port); probe.close() })
')
composeTeam() {
  docker compose -p "$project" --env-file /dev/null -f "$root/deploy/docker/docker-compose.team.yml" -f "$scratch/qa.yml" "$@"
}
cleanup() {
  composeTeam down --volumes >/dev/null
  rm -- "$scratch"/*
  rmdir "$scratch"
}
trap cleanup EXIT
composeTeam config --quiet
for stem in first second; do
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -sha256 -days 1 -nodes \
    -subj '/CN=localhost' -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' \
    -keyout "$scratch/$stem.key" -out "$scratch/$stem.pem" 2>/dev/null
done
state=/home/node/.pi-remote-team
composeTeam run --rm --no-deps -T --pull never team init --name Studio --admin Owner --out "$state/first.login"
installFixture() {
  cat "$scratch/first.pem" "$scratch/$1.key" |
    composeTeam run --rm --no-deps -T --pull never --entrypoint node team deploy/docker/team-tls.cjs --install
}
installFixture first
if installFixture second; then
  echo "A mismatched private key replaced the certificate" >&2
  exit 1
fi
for phase in first restart; do
  composeTeam up --no-build --pull never --force-recreate --wait --wait-timeout 60 team
  composeTeam exec -T team node deploy/docker/team-tls.cjs --check
  curl --noproxy '*' --max-time 5 --cacert "$scratch/first.pem" -fsS \
    "https://127.0.0.1:$PI_REMOTE_TEAM_PUBLISHED_PORT/healthz" | grep -q '"mode":"team"'
  composeTeam exec -T team node - <"$root/test/labs/container-members.cjs"
  if [[ $phase == first ]]; then
    composeTeam exec -T team node deploy/team.cjs backup --out "$state/backup.sqlite"
  fi
done
composeTeam exec -T team node deploy/team.cjs restore --from "$state/backup.sqlite" --data "$state/restored" \
  --admin Owner --out "$state/second.login"
composeTeam exec -T team node -e '
  const fs = require("node:fs"), dir = "/home/node/.pi-remote-team/"
  if (fs.readFileSync(dir+"first.login").equals(fs.readFileSync(dir+"second.login"))) process.exit(1)
  const db = require("./team/database").openTeam(dir+"restored")
  db.close()
  console.log("Team archive reopened with a new admin key")
'
