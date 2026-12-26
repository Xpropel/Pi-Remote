import assert from "node:assert/strict"
import test from "node:test"
import { releasePath } from "../scripts/package-release.mjs"

test("release inputs include the host contract, protocol sources and nested UI data modules", () => {
  for (const name of [
    ".env.example", ".dockerignore", "deploy/docker/docker-compose.team.yml", "deploy/docker/team-tls.cjs",
    "deploy/docker/.env.example", "deploy/relay-files.txt", "deploy/lib/contract.generated.mjs",
    "protocol/v5.json", "protocol/personal.mts", "protocol/personal-v5.schema.json", "relay/protocol.json",
    "relay/webEncoding.js", "relay/config.example.json", "team/config.example.json", "team/protocol/models.mts",
    "team/protocol/contract.mjs", "team/protocol/openapi.cjs", "extension/pi-remote-sync.ts",
    "ui/src/relay/data/contract.generated.ts", "ui/src/pi/main.tsx", "ui/vendor/more/bui-code.json",
    "ui/public/icon-192.png", "ui/tsconfig.app.json", "ui/package-lock.json",
  ]) assert.equal(releasePath(name), true, name)
})

test("neither local state nor pre-built files become release inputs, even if staged", () => {
  for (const name of [
    ".env", ".npmrc", "team/config.json", "relay/config.json", "team/data/one.js", "relay/data/team.cjs",
    "deploy/docker/.env.production", "deploy/known_hosts", "deploy/lib/.local.cjs", "deploy/backup/other.sh",
    "deploy/web-build.json", "ui/.env", "ui/.env.local", "ui/public/private.json", "ui/node_modules/a/index.js",
    "ui/src/relay/.env", "ui/src/config.json", "ui/tests/team.spec.ts", "ui/src/../../team/config.js",
    "ui/public/asset.pem", "relay/a/../../b.js", "relay//b.js", "/relay/server.js", "relay/b.js\nteam/server.js",
    "web/index.html", "web/assets/unknown-12345678.js", "team/key.pem", "logs/a.log", "android/keystore.properties",
    "test/fixture.js", "relay/data/keys.jsonl", "extension/src/constants.ts",
  ]) assert.equal(releasePath(name), false, name)
})
