// Render the shipped Compose files, including the transition from a LAN
// installation to private Tailscale access. No interface is exposed.
"use strict";
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { join } = require("node:path");
const cwd = join(__dirname, "../../deploy/docker");
for (const preset of ["direct", "tailscale"]) {
  for (const address of [undefined, "", "127.0.0.1", "192.168.8.18", "0.0.0.0"]) {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, COMPOSE_DISABLE_ENV_FILE: "1" };
    for (const key of ["LOCAL", "VIEWER", "ADMIN"]) env["PI_REMOTE_" + key + "_TOKEN"] = randomBytes(24).toString("hex");
    if (address !== undefined) env.PI_REMOTE_VIEWER_BIND = address;
    const args = ["compose", "--env-file", "/dev/null", "-f", "docker-compose.yml"];
    if (preset === "tailscale") args.push("-f", "docker-compose.tailscale.yml");
    const result = execFileSync("docker", [...args, "config", "--format", "json"], { env, cwd, encoding: "utf8" });
    const server = JSON.parse(result).services.relay;
    const host = preset === "tailscale" || !address ? "127.0.0.1" : address;
    assert.deepEqual(server.ports.map(p => [p.target, p.host_ip]).sort(), [[7001, "127.0.0.1"], [7002, host]]);
    assert.equal(server.environment.PI_REMOTE_VIEWER_BIND, host);
    // These are namespace-local and reachable only over the host mappings.
    assert.equal(server.environment.PI_REMOTE_LOCAL_HOST, "0.0.0.0");
    assert.equal(server.environment.PI_REMOTE_VIEWER_HOST, "0.0.0.0");
    if (preset === "tailscale") assert.equal(server.environment.PI_REMOTE_ALLOW_LEGACY_LOCAL, "0");
  }
}
console.log("Verified personal Compose ports and QR addresses across ten binding combinations.");
