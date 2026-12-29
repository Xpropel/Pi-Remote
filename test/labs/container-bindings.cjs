// Render the shipped Compose files, including the transition from a LAN
// installation to private Tailscale access. No interface is exposed.
"use strict";
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { join } = require("node:path");
const cwd = join(__dirname, "../../deploy/docker");
function render(preset, settings) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, COMPOSE_DISABLE_ENV_FILE: "1", ...settings };
  for (const key of ["LOCAL", "VIEWER", "ADMIN"]) env["PI_REMOTE_" + key + "_TOKEN"] = randomBytes(24).toString("hex");
  const args = ["compose", "--env-file", "/dev/null", "-f", "docker-compose.yml"];
  if (preset === "tailscale") args.push("-f", "docker-compose.tailscale.yml");
  const result = execFileSync("docker", [...args, "config", "--format", "json"], { env, cwd, encoding: "utf8" });
  return JSON.parse(result).services.relay;
}

for (const preset of ["direct", "tailscale"]) {
  for (const address of [undefined, "", "127.0.0.1", "192.168.8.18", "0.0.0.0"]) {
    const server = render(preset, address === undefined ? {} : { PI_REMOTE_VIEWER_BIND: address });
    const host = preset === "tailscale" || !address ? "127.0.0.1" : address;
    assert.deepEqual(server.ports.map(p => [p.target, p.host_ip]).sort(), [[7001, "127.0.0.1"], [7002, host]]);
    assert.equal(server.environment.PI_REMOTE_VIEWER_BIND, host);
    // These are namespace-local and reachable only over the host mappings.
    assert.equal(server.environment.PI_REMOTE_LOCAL_HOST, "0.0.0.0");
    assert.equal(server.environment.PI_REMOTE_VIEWER_HOST, "0.0.0.0");
    if (preset === "tailscale") assert.equal(server.environment.PI_REMOTE_ALLOW_LEGACY_LOCAL, "0");
  }
  const settings = {
    PI_REMOTE_ALLOW_LEGACY_LOCAL: "0",
    PI_REMOTE_REQUIRE_ADMIN_FOR_COMMANDS: "1",
    PI_REMOTE_REQUIRE_ADMIN_FOR_STT: "1",
    PI_REMOTE_ALLOW_BASH: "0",
    PI_REMOTE_ALLOW_SHELL: "0",
    PI_REMOTE_DISABLE_SHELL: "1",
  };
  const { environment } = render(preset, settings);
  for (const [key, value] of Object.entries(settings)) assert.equal(environment[key], value, preset + " " + key);
}
console.log("Verified personal Compose ports, QR addresses and optional relay settings in both presets.");
