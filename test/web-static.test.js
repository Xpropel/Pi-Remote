"use strict";
/**
 * relay/web.js static serving: entry HTML, assets, 404, path traversal, Content-Type, HEAD, cache headers.
 * Exercises the real viewer port (http.createServer -> makeServeWeb) and asserts current behavior.
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { startRelay } = require("../relay/server.js");
const { setQuiet } = require("../relay/util.js");

const LOCAL_TOKEN = "test-local-token-2f8c1d";
const VIEWER_TOKEN = "test-viewer-token-7a3b9e";
const INDEX = "<!doctype html><title>pi-test</title>";

let relay;
let base;
let webRoot;
let port;

function write(rel, content) {
  const file = path.join(webRoot, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

/** Send raw path directly (http.request skips path normalization so server new URL + decodeURIComponent is tested) */
function request(pathname, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method, agent: false, headers: { Connection: "close" } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-web-"));
  webRoot = path.join(base, "web");
  fs.mkdirSync(webRoot, { recursive: true });
  write("index.html", INDEX);
  write("assets/app-abcdef12.js", "console.log(1);\n");
  write("assets/plain.js", "console.log(2);\n");
  write("assets/app-abcde.css", "body { color: #000; }\n");
  write("assets/site.css", "body { margin: 0; }\n");
  write("assets/deep/app-abcdef12.js", "console.log(3);\n");
  write("icon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
  write("image.png", "not-a-real-png");
  write("favicon.ico", "not-a-real-ico");
  write("font.woff2", "not-a-real-font");
  write("app.webmanifest", "{\"name\":\"pi\"}");
  write("data.json", "{\"ok\":true}");
  write("notes.txt", "plain text");
  // File outside webRoot: path traversal would expose this if vulnerable
  fs.writeFileSync(path.join(base, "secret.txt"), "TOP-SECRET");

  relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: path.join(base, "data"),
    webRoot,
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    allowLegacyLocal: true,
    viewerToken: VIEWER_TOKEN,
    perMessageDeflate: false,
  });
  port = relay.viewerPort;
});

after(async () => {
  try {
    if (relay) await relay.close();
  } finally {
    if (base) fs.rmSync(base, { recursive: true, force: true });
  }
});

test("GET / and /index.html: 200 HTML, no-cache on entry; extensionless routes fall back to index", async () => {
  for (const pathname of ["/", "/index.html", "/room/session-1"]) {
    const r = await request(pathname);
    assert.equal(r.status, 200, pathname);
    assert.equal(r.headers["content-type"], "text/html; charset=utf-8", pathname);
    assert.equal(r.headers["cache-control"], "no-cache", pathname + " entry HTML must not be long-cached");
    assert.equal(r.body, INDEX, pathname);
  }

  // Extensionless directory path falls back to index.html (not a directory listing)
  const dir = await request("/assets");
  assert.equal(dir.status, 200);
  assert.equal(dir.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(dir.body, INDEX);
});

test("static assets 200 and Content-Type mapping: known extensions by table, unknown as octet-stream", async () => {
  const cases = [
    ["/assets/plain.js", "text/javascript; charset=utf-8"],
    ["/assets/site.css", "text/css; charset=utf-8"],
    ["/icon.svg", "image/svg+xml"],
    ["/image.png", "image/png"],
    ["/favicon.ico", "image/x-icon"],
    ["/font.woff2", "font/woff2"],
    ["/app.webmanifest", "application/manifest+json"],
    ["/data.json", "application/json; charset=utf-8"],
    ["/notes.txt", "application/octet-stream"],
  ];
  for (const [pathname, type] of cases) {
    const r = await request(pathname);
    assert.equal(r.status, 200, pathname);
    assert.equal(r.headers["content-type"], type, pathname);
    assert.equal(r.headers["cache-control"], "no-cache", pathname + " unhashed asset must be no-cache");
  }
  assert.equal((await request("/notes.txt")).body, "plain text");
});

test("cache headers: content-hashed /assets outputs are immutable; short hash or plain assets are no-cache", async () => {
  for (const pathname of ["/assets/app-abcdef12.js", "/assets/app-abcdef12.js?v=42", "/assets/deep/app-abcdef12.js"]) {
    const r = await request(pathname);
    assert.equal(r.status, 200, pathname);
    assert.equal(r.headers["cache-control"], "public, max-age=31536000, immutable", pathname);
  }

  // Rule: /assets/ with trailing hash >=6 chars gets immutable; 5 chars does not
  for (const pathname of ["/assets/app-abcde.css", "/assets/plain.js", "/notes.txt", "/", "/room/session-1"]) {
    const r = await request(pathname);
    assert.equal(r.status, 200, pathname);
    assert.equal(r.headers["cache-control"], "no-cache", pathname);
  }
});

test("HEAD: matches GET status/headers with empty body", async () => {
  const index = await request("/", "HEAD");
  assert.equal(index.status, 200);
  assert.equal(index.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(index.headers["cache-control"], "no-cache");
  assert.equal(index.body, "");

  const asset = await request("/assets/app-abcdef12.js", "HEAD");
  assert.equal(asset.status, 200);
  assert.equal(asset.headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal(asset.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal(asset.body, "");

  const missing = await request("/missing.js", "HEAD");
  assert.equal(missing.status, 404);
  assert.equal(missing.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(missing.body, "");
});

test("missing files: 404 with extension, SPA fallback without extension (including missing directories)", async () => {
  for (const pathname of ["/missing.js", "/assets/missing.css", "/missing.png"]) {
    const r = await request(pathname);
    assert.equal(r.status, 404, pathname);
    assert.equal(r.headers["content-type"], "text/plain; charset=utf-8", pathname);
    assert.equal(r.body, "not found", pathname);
    assert.equal(r.headers["cache-control"], undefined, pathname + " 404 must not carry cache headers");
  }
  for (const pathname of ["/missing", "/missing/deep/route"]) {
    const r = await request(pathname);
    assert.equal(r.status, 200, pathname);
    assert.equal(r.body, INDEX, pathname + " extensionless path falls back to SPA index");
  }
});

test("path traversal and encoded traversal: %2f/%5c escape -> 403; %00 and bad escapes -> 400; never reads outside webRoot", async () => {
  // Encoded ../ survives new URL normalization; after decode, path.join escapes webRoot -> 403
  for (const pathname of [
    "/..%2fsecret.txt",
    "/%2e%2e%2fsecret.txt",
    "/..%5csecret.txt",
    "/assets/..%2f..%2fsecret.txt",
  ]) {
    const r = await request(pathname);
    assert.equal(r.status, 403, pathname);
    assert.equal(r.body, "403", pathname);
    assert.equal(r.body.includes("TOP-SECRET"), false, pathname + " must not leak parent file");
  }

  // Raw ../ is normalized inside root by WHATWG URL -> 404 rather than leaking parent file
  const rawDot = await request("/../secret.txt");
  assert.equal(rawDot.status, 404);
  assert.equal(rawDot.body.includes("TOP-SECRET"), false);

  // Double encoding decodes once into a literal filename inside webRoot -> 404
  const double = await request("/%252e%252e%252fsecret.txt");
  assert.equal(double.status, 404);
  assert.equal(double.body.includes("TOP-SECRET"), false);

  // NUL bytes and malformed percent-escapes are rejected before hitting fs
  for (const pathname of ["/%00", "/%E0%A4%A"]) {
    const r = await request(pathname);
    assert.equal(r.status, 400, pathname);
    assert.equal(r.body, "400", pathname);
  }
});

test("GET/HEAD only: other methods return 405 with Allow and never hit static files", async () => {
  for (const method of ["POST", "PUT", "DELETE"]) {
    const r = await request("/", method);
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.allow, "GET, HEAD", method);
    assert.equal(r.body, "", method);
  }
  // /healthz only intercepts GET/HEAD in viewer.js; POST still hits static handler -> 405
  assert.equal((await request("/healthz", "POST")).status, 405);
});

test("static assets carry security headers (CSP / nosniff / X-Frame-Options / Referrer-Policy)", async () => {
  const r = await request("/");
  assert.equal(r.status, 200);
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.equal(r.headers["x-frame-options"], "DENY");
  assert.equal(r.headers["referrer-policy"], "no-referrer");
  const csp = String(r.headers["content-security-policy"] || "");
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /base-uri 'self'/);
});

test("GET /healthz: JSON, no-store; HEAD has empty body", async () => {
  const r = await request("/healthz");
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(r.headers["cache-control"], "no-store");
  const body = JSON.parse(r.body);
  assert.equal(body.ok, true);
  assert.equal(typeof body.proto, "number");
  assert.equal(typeof body.version, "string");
  assert.equal(typeof body.uptimeSec, "number");
  assert.equal(typeof body.rooms.online, "number");
  assert.equal(typeof body.rooms.total, "number");
  assert.equal(typeof body.viewers, "number");
  assert.equal("rooms" in body, true);

  const head = await request("/healthz", "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(head.headers["cache-control"], "no-store");
  assert.equal(head.body, "");
});

test("read errors: ENOENT stays 404/fallback; other errors (ELOOP) return 500 and log", async (t) => {
  // Self-referencing symlink triggers ELOOP (not ENOENT) to simulate permission/IO read failures
  const loop = path.join(webRoot, "broken.js");
  try {
    fs.symlinkSync("broken.js", loop);
  } catch {
    t.skip("current platform does not permit creating test symlinks");
    return;
  }
  // Directory with extension preserves existing readFile(EISDIR) behavior -> 404, not 500
  fs.mkdirSync(path.join(webRoot, "bundle.js"));
  assert.equal((await request("/bundle.js")).status, 404);

  const logged = [];
  t.mock.method(console, "log", (...args) => { logged.push(args); });
  setQuiet(false);
  t.after(() => setQuiet(true));

  const r = await request("/broken.js");
  assert.equal(r.status, 500);
  assert.equal(r.body, "500");
  assert.equal(r.headers["cache-control"], undefined, "error responses must not carry static cache headers");
  assert.ok(
    logged.some((args) => args.some((a) => String(a).includes("static asset read failed"))),
    "non-ENOENT read errors must be logged instead of silently returning 404",
  );

  const head = await request("/broken.js", "HEAD");
  assert.equal(head.status, 500);
  assert.equal(head.body, "");
});

test("static files are streamed instead of buffered via fs.readFile", async (t) => {
  const readFile = t.mock.method(fs, "readFile");
  const r = await request("/assets/plain.js");
  assert.equal(r.status, 200);
  assert.equal(r.body, "console.log(2);\n");
  const underRoot = readFile.mock.calls.filter((c) => String(c.arguments[0] || "").startsWith(webRoot));
  assert.deepEqual(underRoot, [], "static assets should be streamed with createReadStream");
});
