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
function request(pathname, method = "GET", headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method, agent: false, headers: { Connection: "close", ...headers } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks), body: Buffer.concat(chunks).toString("utf8") }));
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

test("a warm page serves assets without synchronously inspecting the entry HTML for every response", async t => {
  const index = path.join(webRoot, "index.html");
  const original = fs.statSync;
  let checks = 0;
  t.mock.method(fs, "statSync", function (file, ...args) {
    if (file === index) checks++;
    return original.call(this, file, ...args);
  });
  const html = await request("/");
  assert.equal(html.status, 200);
  const policy = html.headers["content-security-policy"];
  const before = checks;
  const results = await Promise.all(Array.from({ length: 12 }, () => request("/assets/plain.js", "HEAD")));
  for (const result of results) {
    assert.equal(result.status, 200);
    assert.equal(result.headers["content-security-policy"], policy);
  }
  assert.equal(checks - before, 0);
});

test("one verified page read supplies the browser policy, raw HTML and compressed SPA responses", async t => {
  const { readInlineScriptHashes } = require("../relay/web");
  const { gunzipSync, brotliDecompressSync } = require("node:zlib");
  const index = path.join(webRoot, "index.html");
  const publish = value => {
    const html = "<!doctype html><script>window.release=" + value + "</script>" + " ".repeat(4096);
    write("index.html", html);
    fs.utimesSync(index, 1_600_000_000, 1_600_000_000);
    return html;
  };
  t.after(() => write("index.html", INDEX));
  const reference = fs.realpathSync(index);
  const open = t.mock.method(fs.promises, "open");
  const first = publish(1);
  const hash = readInlineScriptHashes(webRoot)[0];
  const codings = ["identity", "br", "gzip"];
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => request(
    i % 2 ? "/" : "/sessions/selected", "GET", { "Accept-Encoding": codings[i % 3] },
  )));
  for (const [i, result] of results.entries()) {
    const coding = codings[i % 3];
    assert.equal(result.status, 200);
    assert.equal(result.headers["content-encoding"] || "identity", coding);
    const bytes = coding === "identity" ? result.bytes : coding === "br" ? brotliDecompressSync(result.bytes) : gunzipSync(result.bytes);
    assert.equal(bytes.toString(), first);
    assert(result.headers["content-security-policy"].includes(hash));
  }
  assert.equal(open.mock.calls.filter(c => c.arguments[0] === reference).length, 1);
  const updated = publish(2);
  const response = await request("/sessions/selected", "GET", { "If-None-Match": results[0].headers.etag });
  assert.equal(response.status, 200);
  assert.equal(response.body, updated);
  assert(!response.headers["content-security-policy"].includes(hash));
  assert(response.headers["content-security-policy"].includes(readInlineScriptHashes(webRoot)[0]));
  assert.equal(open.mock.calls.filter(c => c.arguments[0] === reference).length, 2);
});

test("entry page publication during a read retries once and never caches a partial page", async t => {
  const { readInlineScriptHashes } = require("../relay/web");
  const original = "<script>window.first=1</script>";
  const changed = "<script>window.second=2</script>" + " ".repeat(2048);
  const file = fs.realpathSync(write("index.html", original));
  t.after(() => write("index.html", INDEX));
  const open = fs.promises.open;
  let attempts = 0;
  const churn = t.mock.method(fs.promises, "open", async (target, ...args) => {
    const handle = await open(target, ...args);
    if (target === file) {
      attempts++;
      const read = handle.readFile.bind(handle);
      t.mock.method(handle, "readFile", async () => {
        const bytes = await read();
        fs.appendFileSync(file, " ");
        return bytes;
      });
    }
    return handle;
  });
  const first = await request("/sessions");
  assert.equal(first.status, 503);
  assert.equal(attempts, 2);
  churn.mock.restore();
  write("index.html", changed);
  const expected = readInlineScriptHashes(webRoot)[0];
  const ready = await request("/sessions");
  assert.equal(ready.status, 200);
  assert.equal(ready.body, changed);
  assert(ready.headers["content-security-policy"].includes(expected));
  const revalidated = await request("/", "GET", { "If-None-Match": ready.headers.etag });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.body, "");
  assert.equal(revalidated.headers["content-security-policy"], ready.headers["content-security-policy"]);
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

test("application assets negotiate an available coding without applying it to other responses", async () => {
  const { brotliDecompressSync, gunzipSync } = require("node:zlib");
  const data = "export const name = 'Pi-Remote';\n".repeat(256);
  const name = "assets/messages-a0b1c2d3.js";
  write(name, data);
  for (const [accept, expected] of [
    ["gzip", "gzip"], ["gzip, br", "br"], ["Br;q=0.3, gzip;q=0.4", "gzip"],
    ["br; q=0, *;q=0.5", "gzip"], ["gzip;q=0,br;q=0", null],
    ["GZIP;q=0.1, identity;q=0.5", null], ["gzip;q=2", null], ["deflate", null], ["", null],
  ]) {
    const r = await request("/" + name, "GET", { "Accept-Encoding": accept });
    assert.equal(r.status, 200, accept);
    assert.equal(r.headers["content-encoding"], expected || undefined);
    assert.equal(r.headers.vary, "Accept-Encoding");
    assert.match(r.headers["cache-control"], /immutable/);
    assert.match(r.headers["content-security-policy"], /default-src/);
    if (expected) {
      assert.equal(Number(r.headers["content-length"]), r.bytes.length);
      assert.ok(r.bytes.length < data.length / 2);
      assert.equal((expected === "br" ? brotliDecompressSync : gunzipSync)(r.bytes).toString(), data);
    } else assert.equal(r.body, data);
  }
  for (const accept of ["identity;q=0, *;q=0", "identity;q=0, deflate", "br;q=0, gzip;q=0, *;q=0"]) {
    assert.equal((await request("/" + name, "GET", { "Accept-Encoding": accept })).status, 406);
  }
  write("assets/font-unitabc0.woff2", data);
  write("assets/oversized-unitabc0.js", "x".repeat(1024 * 1024 + 1));
  write("data-private.json", data);
  for (const path of ["/healthz", "/assets/font-unitabc0.woff2", "/data-private.json",
    "/assets/oversized-unitabc0.js", "/assets/plain.js", "/missing.txt"]) {
    const r = await request(path, "GET", { "Accept-Encoding": "br, gzip" });
    assert.equal(r.headers["content-encoding"], undefined, path);
  }
});

test("revalidate static files across representations and re-check the source on every deployment", async () => {
  const { gunzipSync } = require("node:zlib");
  const data = "body { color: navy; }\n".repeat(129);
  const name = "assets/updated-123abc45.css";
  const file = write(name, data);
  const headers = { "Accept-Encoding": "gzip" };
  const get = extra => request("/" + name, "GET", { ...headers, ...extra });
  const uncached = await request("/" + name, "HEAD", headers);
  assert.equal(uncached.status, 200);
  assert.equal(uncached.headers["content-encoding"], "gzip");
  assert.equal(uncached.headers["content-length"], undefined);
  const first = await get();
  const tag = first.headers.etag;
  assert.ok(tag.startsWith('W/"'));
  assert.equal(first.headers.etag, uncached.headers.etag);
  const cached = await request("/" + name, "HEAD", headers);
  assert.equal(Number(cached.headers["content-length"]), first.bytes.length);
  assert.equal(cached.body, "");
  for (const condition of [tag, tag.slice(2), "*", '"other", ' + tag]) {
    const validated = await get({ "If-None-Match": condition, "Accept-Encoding": "br" });
    assert.equal(validated.status, 304);
    assert.equal(validated.body, "");
    assert.equal(validated.headers.vary, "Accept-Encoding");
    assert.equal(validated.headers.etag, tag);
    assert.equal(validated.headers["x-content-type-options"], "nosniff");
  }
  const previous = fs.statSync(file);
  const changed = data.replaceAll("navy", "blue");
  const replacement = write("assets/updated-new.css", changed);
  fs.utimesSync(replacement, previous.atime, previous.mtime);
  fs.renameSync(replacement, file);
  const next = await get({ "If-None-Match": tag });
  assert.equal(next.status, 200);
  assert.notEqual(next.headers.etag, tag);
  assert.equal(gunzipSync(next.bytes).toString(), changed);
  fs.unlinkSync(file);
  assert.equal((await get()).status, 404, "a cached copy must not survive removal");
});

test("concurrent cold requests share one compression job per representation", async t => {
  const { brotliDecompressSync } = require("node:zlib");
  const data = "let screen = 'mobile';\n".repeat(22000);
  const file = write("assets/lazy-bbbbbbbb.js", data);
  const open = t.mock.method(fs.promises, "open");
  const results = await Promise.all(Array.from({ length: 14 }, () =>
    request("/assets/lazy-bbbbbbbb.js", "GET", { "Accept-Encoding": "br" })));
  for (const result of results) {
    assert.equal(result.status, 200);
    assert.equal(brotliDecompressSync(result.bytes).toString(), data);
  }
  assert.equal(open.mock.calls.filter(c => c.arguments[0] === fs.realpathSync(file)).length, 1);
});

test("a deployment racing the first compressed request revalidates the asset before replying", async t => {
  const { gunzipSync } = require("node:zlib");
  const asset = "assets/updated-20a2bac1.js";
  const headers = { "Accept-Encoding": "gzip" };
  const original = "const a = 1;\n".repeat(140);
  const changed = "window.current = true;\n".repeat(140);
  const target = fs.realpathSync(write(asset, original));
  const previous = await request("/" + asset, "HEAD", headers);
  const open = fs.promises.open;
  let attempts = 0;
  t.mock.method(fs.promises, "open", (file, ...args) => {
    if (file === target && ++attempts === 1) write(asset, changed);
    return open(file, ...args);
  });
  const result = await request("/" + asset, "GET", headers);
  assert.equal(result.status, 200);
  assert.equal(attempts, 2);
  assert.equal(result.headers["content-encoding"], "gzip");
  assert.notEqual(result.headers.etag, previous.headers.etag);
  assert.equal(gunzipSync(result.bytes).toString(), changed);
  assert.equal((await request("/" + asset, "GET", { ...headers, "If-None-Match": result.headers.etag })).status, 304);
  const hit = await request("/" + asset, "GET", headers);
  assert.equal(hit.headers.etag, result.headers.etag);
  assert.deepEqual(hit.bytes, result.bytes);
  assert.equal(attempts, 2);
});

test("a repeatedly changing asset cannot spin the compression queue or poison its cache", async t => {
  const { brotliDecompressSync } = require("node:zlib");
  const asset = "assets/flapping-b544f000.css";
  const headers = { "Accept-Encoding": "br" };
  const css = "body { background: white; }\n".repeat(400);
  const target = fs.realpathSync(write(asset, css));
  const open = fs.promises.open;
  let attempts = 0;
  const churn = t.mock.method(fs.promises, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === target) {
      attempts++;
      const stat = handle.stat.bind(handle);
      let checks = 0;
      t.mock.method(handle, "stat", async () => {
        if (++checks === 2) fs.appendFileSync(file, " ");
        return stat();
      });
    }
    return handle;
  });
  const busy = await request("/" + asset, "GET", headers);
  assert.equal(busy.status, 503);
  assert.equal(attempts, 2);
  churn.mock.restore();
  const latest = await request("/" + asset, "GET", headers);
  assert.equal(latest.status, 200);
  assert.equal(brotliDecompressSync(latest.bytes).toString(), css + "  ");
});
