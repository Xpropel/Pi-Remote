"use strict";
// Run in the disposable team service. No key material leaves its volume.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const https = require("node:https");
const dir = "/home/node/.pi-remote-team/";
const key = fs.readFileSync(dir + "first.login", "utf8").trim();
const ca = fs.readFileSync(dir + "tls.pem");

async function call(path, body, session) {
  return new Promise((resolve, reject) => {
    const headers = { "Content-Type": "application/json" };
    if (session) headers.Authorization = "Bearer " + session;
    const req = https.request({
      host: "127.0.0.1", port: 8443, path, ca, method: body ? "POST" : "GET",
      headers, signal: AbortSignal.timeout(5000),
    }, res => {
      let text = "";
      res.on("data", chunk => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function main() {
  assert.notEqual(process.getuid(), 0);
  for (const file of ["first.login", "tls.pem"]) {
    assert.equal(fs.statSync(dir + file).mode & 0o077, 0);
  }
  for (const file of ["data/accounts", ".env", "team/config.json", "deploy/qr.cjs", "ui"]) {
    assert.equal(fs.existsSync(file), false);
  }
  const web = await call("/?team=1");
  assert.equal(web.status, 200);
  assert.match(web.text, /Pi-Remote/);
  const list = "/team/v2/admin/members";
  assert.equal((await call(list)).status, 401);
  const auth = await call("/team/v2/auth/sessions", { key });
  assert.equal(auth.status, 200);
  const members = await call(list, null, JSON.parse(auth.text).data.session);
  assert.equal(members.status, 200);
  assert.equal(members.headers["cache-control"], "no-store");
  assert.ok(!members.text.includes(key));
  console.log("Team HTTPS, sign-in and private roster verified");
}

main().catch(e => {
  console.error("Team smoke failed", e.code || e.name);
  process.exitCode = 1;
});
