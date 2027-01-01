/**
 * Tests for local / temporary-random-domain mobile QR join across:
 *   - deploy/lib/local-qr.cjs (join URLs, app deep links, adaptive terminal QR, 127.0.0.1 QR window + nonce /copy-link)
 *   - deploy/qr.cjs (standalone CLI for local / Docker / third-party temp domains & --tunnel)
 *   - deploy/attach.cjs & deploy/lib/attach-local-mode.cjs (--qr, --tunnel, --share, --url-only-qr, printBlock)
 *   - relay/server.js & deploy/docker/* (CLI/env flags, Dockerfile, Compose tunnel profile)
 *   - ui/src/relay/relayEndpoint.ts, PiApp.tsx & LoginContainer.tsx (Web #t= auto-login + hash scrub, App QR auto-connect)
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import {
  extractViewerTokenFromHash,
  parseRelayInput,
  takeViewerTokenFromLocation,
} from "../ui/src/relay/relayEndpoint.ts";

const require = createRequire(import.meta.url);
const REPO = path.join(import.meta.dirname, "..");

const localQr = require("../deploy/lib/local-qr.cjs");
const qrCli = require("../deploy/qr.cjs");
const attach = require("../deploy/attach.cjs");

function mkTmp(t, prefix = "pi-local-qr-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, (res) => {
      let body = "";
      res.on("data", (c) => {
        body += c;
      });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

test("buildMobileJoinUrl & buildAppDeepLink round-trip cleanly through UI parseRelayInput", () => {
  const token = "K9mP2x7vR4nQ8wL1zJ5cT3bH6fY0aS9dE8uG7hI6jKl";
  const tunnelOrigin = "https://alpha-bravo-charlie-delta.trycloudflare.com";

  // normalizeViewerOrigin strips query/hash and rejects non-http(s)
  assert.equal(localQr.normalizeViewerOrigin(tunnelOrigin + "?x=1#y"), tunnelOrigin + "/");
  assert.equal(localQr.normalizeViewerOrigin("javascript:alert(1)"), "");
  assert.equal(localQr.normalizeViewerOrigin("ws://127.0.0.1:7002"), "");

  // Universal Web + App one-scan URL uses #t= fragment
  const joinUrl = localQr.buildMobileJoinUrl(tunnelOrigin, token);
  assert.equal(joinUrl, `${tunnelOrigin}/#t=${encodeURIComponent(token)}`);
  const parsedJoin = parseRelayInput(joinUrl);
  assert.equal("error" in parsedJoin, false);
  assert.equal(parsedJoin.wsUrl, "wss://alpha-bravo-charlie-delta.trycloudflare.com/");
  assert.equal(parsedJoin.token, token);

  // Native App deep link encodes url + token + serverName
  const appLink = localQr.buildAppDeepLink(tunnelOrigin, { viewerToken: token, serverName: "My Mac Studio" });
  assert.match(appLink, /^pi-remote:\/\/connect\?/);
  const parsedApp = parseRelayInput(appLink);
  assert.equal("error" in parsedApp, false);
  assert.equal(parsedApp.wsUrl, "wss://alpha-bravo-charlie-delta.trycloudflare.com/");
  assert.equal(parsedApp.token, token);
  assert.equal(parsedApp.name, "My Mac Studio");

  // Without token -> clean URL only
  assert.equal(localQr.buildMobileJoinUrl(tunnelOrigin, ""), tunnelOrigin + "/");
});

test("rankLanCandidates excludes proxy TUN fake-IP 198.18.0.0/15 and prefers real Wi-Fi over VPN utun default route", () => {
  const ifaces = {
    utun5: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
    utun4: [{ address: "100.124.98.14", family: "IPv4", internal: false }],
    en0: [{ address: "10.210.123.87", family: "IPv4", internal: false }],
  };
  const ranked1 = localQr.rankLanCandidates(ifaces, "198.18.0.1");
  assert.equal(ranked1[0].address, "10.210.123.87");
  assert.equal(ranked1.some((r) => r.address === "198.18.0.1"), false);

  const ranked2 = attach.rankLanCandidates(ifaces, "100.124.98.14");
  assert.equal(ranked2[0].address, "10.210.123.87");
  assert.equal(ranked2.some((r) => r.address === "198.18.0.1"), false);
});

test("printTerminalQr fits ~100-byte random tunnel + 43-char token inside standard 80-col terminal without leaking token text", () => {
  const token = "K9mP2x7vR4nQ8wL1zJ5cT3bH6fY0aS9dE8uG7hI6jKl";
  const tunnelUrl = "https://alpha-bravo-charlie-delta.trycloudflare.com";
  const lines = [];
  const res = localQr.printMobileJoinOffer({
    title: "Public access QR code:",
    url: tunnelUrl,
    viewerToken: token,
    out: (l) => lines.push(String(l)),
    terminalWidth: 80,
  });
  assert.equal(res.printed, true, "80-column terminal must render full tunnel+token QR");
  assert.ok(lines.some((l) => l.includes("█")), "QR half-block characters printed");
  assert.ok(lines.some((l) => l.includes(tunnelUrl + "/")), "clean URL text printed");
  const joined = lines.join("\n");
  assert.equal(joined.includes(token), false, "plaintext viewerToken must NEVER appear in terminal output");
});

test("127.0.0.1 QR window server serves join/app/url SVGs, never exposes raw token in GET /state or HTML, and gates POST /copy-link by nonce", async (t) => {
  const token = "viewer-secret-token-0123456789abcdefABCDEF";
  const state = {
    deviceName: "Test Workstation",
    serverName: "Office-Mac",
    platformLabel: "macOS",
    lanUrl: "http://192.168.1.25:7002/",
    lanCandidates: ["http://10.0.0.8:7002/"],
    viewerToken: token,
    tunnel: { status: "ready", url: "https://quick-demo-123.trycloudflare.com", error: "" },
  };
  const win = await localQr.startQrWindowServer(state);
  assert.ok(win);
  t.after(() => win.close());

  // 1. GET /state has join + app + url SVGs, no raw token plaintext
  const stRes = await httpRequest(win.url + "state");
  assert.equal(stRes.status, 200);
  assert.equal(stRes.body.includes(token), false, "GET /state must NEVER leak plaintext viewerToken");
  const stJson = JSON.parse(stRes.body);
  assert.equal(stJson.hasJoinToken, true);
  assert.match(stJson.tunnelQrSvg, /<svg/);
  assert.match(stJson.tunnelJoinQrSvg, /<svg/);
  assert.match(stJson.tunnelAppQrSvg, /<svg/);
  assert.match(stJson.lanJoinQrSvg, /<svg/);
  assert.match(stJson.lanAppQrSvg, /<svg/);
  assert.notEqual(stJson.tunnelJoinQrSvg, stJson.tunnelQrSvg, "join QR SVG must differ from URL-only QR SVG");

  // 2. GET / HTML has mode switcher, no raw token plaintext
  const htmlRes = await httpRequest(win.url);
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.body.includes(token), false, "HTML page must NEVER embed plaintext viewerToken");
  assert.match(htmlRes.body, /One-tap join/);
  assert.match(htmlRes.body, /App link/);
  assert.match(htmlRes.body, /URL only/);

  // 3. POST /copy-link rejects missing or bad nonce
  const badRes = await httpRequest(win.url + "copy-link", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pi-Nonce": "wrong-nonce" },
    body: JSON.stringify({ source: "tunnel", mode: "join" }),
  });
  assert.equal(badRes.status, 403);

  // 4. POST /copy-link succeeds with page nonce for join, app, and url modes
  const okJoin = await httpRequest(win.url + "copy-link", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pi-Nonce": win.copyNonce },
    body: JSON.stringify({ source: "tunnel", mode: "join" }),
  });
  assert.equal(okJoin.status, 200);
  assert.equal(JSON.parse(okJoin.body).link, `https://quick-demo-123.trycloudflare.com/#t=${encodeURIComponent(token)}`);

  const okApp = await httpRequest(win.url + "copy-link", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pi-Nonce": win.copyNonce },
    body: JSON.stringify({ source: "lan", mode: "app" }),
  });
  assert.equal(okApp.status, 200);
  const parsedApp = parseRelayInput(JSON.parse(okApp.body).link);
  assert.equal("error" in parsedApp, false);
  assert.equal(parsedApp.wsUrl, "ws://192.168.1.25:7002/");
  assert.equal(parsedApp.token, token);
  assert.equal(parsedApp.name, "Office-Mac");
});

test("parseRelayCliArgs & startRelayLocalCompanion handle --tunnel / --qr / --public-url and clean shutdown", async t => {
  const parsed = localQr.parseRelayCliArgs(
    ["--tunnel", "--no-browser", "--qr-port", "0"],
    {},
  );
  assert.equal(parsed.tunnel, true);
  assert.equal(parsed.qr, true);
  assert.equal(parsed.noBrowser, true);
  assert.equal(parsed.urlOnlyQr, false);

  const envParsed = localQr.parseRelayCliArgs([], {
    PI_REMOTE_QR: "1",
    PI_REMOTE_PUBLIC_URL: "https://demo.cpolar.top",
    PI_REMOTE_QR_INCLUDE_TOKEN: "0",
    PI_REMOTE_NO_BROWSER: "1",
  });
  assert.equal(envParsed.qr, true);
  assert.equal(envParsed.publicUrl, "https://demo.cpolar.top/");
  assert.equal(envParsed.urlOnlyQr, true);
  assert.equal(envParsed.noBrowser, true);

  // Full companion flow with mocked Cloudflare tunnel
  const outLines = [];
  let stoppedTunnel = false;
  const token = "companion-viewer-tok-9876543210abcdef";
  const companion = await localQr.startRelayLocalCompanion({
    cfg: { localPort: 7001, viewerPort: 7002, viewerToken: token, serverName: "HomeMac", viewerHost: "0.0.0.0" },
    cli: parsed,
    out: (l) => outLines.push(String(l)),
    err: (l) => outLines.push(String(l)),
    terminalWidth: 100,
    lanDeps: {
      defaultRouteAddress: "192.168.50.10",
      networkInterfaces: () => ({
        en0: [{ address: "192.168.50.10", family: "IPv4", internal: false }],
      }),
    },
    resolveCloudflared: async () => ({ bin: "/fake/cloudflared", source: "path", version: "2026.10.4" }),
    tunnelStartImpl: (opts) => {
      assert.equal(opts.viewerPort, 7002);
      assert.equal(opts.localPort, 7001);
      queueMicrotask(() => {
        opts.onUrl("https://fresh-random-domain.trycloudflare.com");
        opts.onReady("https://fresh-random-domain.trycloudflare.com");
      });
      return {
        ready: Promise.resolve({ url: "https://fresh-random-domain.trycloudflare.com" }),
        stop: async () => {
          stoppedTunnel = true;
        },
      };
    },
  });

  t.after(() => companion.stop());
  assert.ok(companion.win, "local 127.0.0.1 QR window server started");
  const joinedOut = outLines.join("\n");
  assert.ok(joinedOut.includes("http://192.168.50.10:7002/"), "LAN URL printed");
  assert.ok(joinedOut.includes("https://fresh-random-domain.trycloudflare.com/"), "tunnel URL printed");
  assert.ok(outLines.some((l) => l.includes("█")), "terminal QR printed");
  assert.equal(joinedOut.includes(token), false, "viewerToken plaintext must not leak into stdout");
  assert.equal(companion.state.tunnel.status, "ready");

  await companion.stop();
  assert.equal(stoppedTunnel, true, "tunnel stopped on shutdown");
});

test("deploy/qr.cjs CLI reads --env / relay/config.json, supports one-shot custom domain and --tunnel Ctrl-C cleanup", async (t) => {
  const root = mkTmp(t, "pi-qr-cli-");
  const dockerEnv = path.join(root, "docker.env");
  const tok = "docker-viewer-token-1234567890abcdef";
  fs.writeFileSync(
    dockerEnv,
    `PI_REMOTE_VIEWER_TOKEN=${tok}\nPI_REMOTE_VIEWER_PORT=7002\nPI_REMOTE_SERVER_NAME=DockerBox\n`,
    "utf8",
  );

  // One-shot custom temporary domain
  const lines = [];
  const rc = await qrCli.main(["https://xyz-999.ngrok-free.app", "--env", dockerEnv], {
    root,
    env: {},
    writeOut: (l) => lines.push(String(l)),
    writeErr: (l) => lines.push(String(l)),
    terminalWidth: 100,
    lanDeps: { defaultRouteAddress: "", networkInterfaces: () => ({}) },
  });
  assert.equal(rc, 0);
  const text = lines.join("\n");
  assert.ok(text.includes("https://xyz-999.ngrok-free.app/"));
  assert.ok(lines.some((l) => l.includes("█")));
  assert.equal(text.includes(tok), false, "must not print raw viewerToken in stdout");

  // --tunnel mode shuts down cleanly on SIGINT (exit 130)
  const sig = new EventEmitter();
  const tLines = [];
  let tunnelStopped = false;
  const runPromise = qrCli.main(["--tunnel", "--no-browser", "--env", dockerEnv], {
    root,
    env: {},
    signalSource: sig,
    writeOut: (l) => tLines.push(String(l)),
    writeErr: (l) => tLines.push(String(l)),
    terminalWidth: 100,
    lanDeps: { defaultRouteAddress: "", networkInterfaces: () => ({}) },
    resolveCloudflared: async () => ({ bin: "/fake/cf", source: "path", version: "2026.10.4" }),
    tunnelStartImpl: (opts) => {
      setTimeout(() => {
        opts.onUrl("https://docker-temp.trycloudflare.com");
        opts.onReady("https://docker-temp.trycloudflare.com");
        setTimeout(() => sig.emit("SIGINT"), 15);
      }, 10);
      return {
        ready: Promise.resolve({ url: "https://docker-temp.trycloudflare.com" }),
        stop: async () => {
          tunnelStopped = true;
        },
      };
    },
  });
  const code = await runPromise;
  assert.equal(code, 130);
  assert.equal(tunnelStopped, true);
  assert.ok(tLines.join("\n").includes("https://docker-temp.trycloudflare.com/"));
});

test("attach parseArgs supports --qr / --url-only-qr / --no-browser and AttachController.printBlock preserves TTY status", () => {
  const args = attach.parseArgs(["--tunnel", "--qr", "--url-only-qr", "--no-browser"]);
  assert.equal(args.tunnel, true);
  assert.equal(args.qr, true);
  assert.equal(args.urlOnlyQr, true);
  assert.equal(args.noBrowser, true);

  // printBlock clears TTY status, emits block, and repaints status cleanly below
  const writes = [];
  const fakeStdout = {
    isTTY: true,
    write: (s) => {
      writes.push(String(s));
      return true;
    },
  };
  const ctl = new attach.AttachController({
    relay: "ws://127.0.0.1:7001",
    deviceId: "dev-qr-test",
    stdout: fakeStdout,
    status: true,
    writeOut: (s) => writes.push(String(s) + "\n"),
  });
  ctl.paintStatus();
  assert.ok(ctl._statusLines > 0);
  const blockLogged = [];
  ctl.printBlock(() => {
    blockLogged.push("QR_LINE_1");
    writes.push("QR_LINE_1\n");
  });
  assert.deepEqual(blockLogged, ["QR_LINE_1"]);
  const combined = writes.join("");
  const qrIdx = combined.indexOf("QR_LINE_1");
  const lastClearIdx = combined.lastIndexOf("\x1b[2K");
  assert.ok(qrIdx > 0 && lastClearIdx > qrIdx, "status bar must be repainted AFTER QR block");
});

test("Web #t= hash extraction & takeViewerTokenFromLocation scrub address bar while preserving #pair=", () => {
  const tok = "web_join_tok_0123456789ABCDEF";
  assert.deepEqual(extractViewerTokenFromHash(`#t=${encodeURIComponent(tok)}`), {
    token: tok,
    restHash: "",
  });
  assert.deepEqual(extractViewerTokenFromHash(`#t=${tok}&pair=K7Q4MX2P`), {
    token: tok,
    restHash: "pair=K7Q4MX2P",
  });
  assert.deepEqual(extractViewerTokenFromHash("#/live"), { token: "", restHash: "/live" });
  assert.deepEqual(extractViewerTokenFromHash("#pair=K7Q4MX2P"), { token: "", restHash: "pair=K7Q4MX2P" });

  // replaceState scrubs #t= completely
  const replaced = [];
  const fakeHist = { replaceState: (_d, _u, url) => replaced.push(url) };
  const got1 = takeViewerTokenFromLocation({ hash: `#t=${tok}`, pathname: "/", search: "" }, fakeHist);
  assert.equal(got1, tok);
  assert.deepEqual(replaced, ["/"]);

  // Preserves #pair= when combined
  replaced.length = 0;
  const got2 = takeViewerTokenFromLocation(
    { hash: `#t=${tok}&pair=K7Q4MX2P`, pathname: "/", search: "?x=1" },
    fakeHist,
  );
  assert.equal(got2, tok);
  assert.deepEqual(replaced, ["/?x=1#pair=K7Q4MX2P"]);

  // Does not touch history when no #t= present
  replaced.length = 0;
  const got3 = takeViewerTokenFromLocation({ hash: "#pair=K7Q4MX2P", pathname: "/", search: "" }, fakeHist);
  assert.equal(got3, "");
  assert.deepEqual(replaced, []);
});

test("PiApp, LoginContainer, relay/server.js, and Docker deployment files wire local QR & tunnel support cleanly", () => {
  const piApp = fs.readFileSync(path.join(REPO, "ui", "src", "pi", "PiApp.tsx"), "utf8");
  assert.match(piApp, /takeViewerTokenFromLocation/);
  const connected = fs.readFileSync(path.join(REPO, "ui", "src", "pi", "PersonalRelay.tsx"), "utf8");
  assert.match(connected, /relay\.login\(hashJoinToken\)/);

  const loginContainer = fs.readFileSync(path.join(REPO, "ui", "src", "pi", "containers", "LoginContainer.tsx"), "utf8");
  assert.match(loginContainer, /autoSubmit:\s*true/);

  const relayServer = fs.readFileSync(path.join(REPO, "relay", "server.js"), "utf8");
  assert.match(relayServer, /startRelayLocalCompanion/);
  assert.match(relayServer, /PI_REMOTE_TUNNEL/);
  assert.match(relayServer, /PI_REMOTE_QR/);

  const dockerfile = fs.readFileSync(path.join(REPO, "deploy", "docker", "Dockerfile"), "utf8");
  assert.match(dockerfile, /deploy\/qrcode\.js/);
  assert.match(dockerfile, /deploy\/qr\.cjs/);
  assert.match(dockerfile, /deploy\/lib\/local-qr\.cjs/);

  const compose = fs.readFileSync(path.join(REPO, "deploy", "docker", "docker-compose.yml"), "utf8");
  assert.match(compose, /PI_REMOTE_QR:/);
  assert.match(compose, /PI_REMOTE_PUBLIC_URL:/);
  assert.match(compose, /profiles:\s*\["tunnel"\]/);
  assert.match(compose, /http:\/\/relay:7002/);
  assert.doesNotMatch(compose, /http:\/\/relay:7001/);
});

test("personal QR paths advertise only the active interface and never use another installation's tunnel", async t => {
  const root = mkTmp(t, "pi-qr-bound-");
  const agent = path.join(root, "agent");
  fs.mkdirSync(agent);
  fs.mkdirSync(path.join(root, "relay"));
  const ip = "192.168.15.4";
  const env = { PI_CODING_AGENT_DIR: agent };
  const cfg = { viewerHost: "127.0.0.1", localHost: "127.0.0.1", viewerPort: 7102, localPort: 7101,
    viewerToken: "test-only-viewer-personal", personalAccess: "local" };
  fs.writeFileSync(path.join(agent, "pi-remote-local.json"), JSON.stringify({ viewerPort: 8000, tunnelPid: process.pid,
    tunnelUrl: "https://stale.example.com" }));
  const networkInterfaces = () => ({ en0: [{ family: 4, address: ip }, { family: 4, address: "10.10.0.2" }] });
  const lines = [];
  const run = async (mode, ready) => {
    lines.length = 0;
    fs.writeFileSync(path.join(root, "relay/config.json"), JSON.stringify({ ...cfg, personalAccess: mode }));
    const status = await qrCli.main(["--url-only"], { root, env, lanDeps: { networkInterfaces, lanRunning: async () => ready },
      writeOut: line => lines.push(line), writeErr: line => lines.push(line) });
    assert(!lines.join().includes("stale.example.com"));
    assert(!lines.join().includes(cfg.viewerToken));
    assert(!lines.join().includes("10.10.0.2"));
    return status;
  };
  assert.equal(await run("local", true), 1);
  assert(!lines.join().includes(ip));
  assert.equal(await run(ip, false), 1);
  assert(!lines.join().includes(ip));
  assert.equal(await run(ip, true), 0);
  assert(lines.join().includes("http://" + ip + ":7102/"));
  const removed = await localQr.lanForViewer({ ...cfg, personalAccess: ip }, { networkInterfaces: () => ({}), lanRunning: async () => true });
  assert.equal(removed.origin, "");
  assert.equal(removed.alternatives.length, 0);
});

test("the selected Docker QR profile cannot inherit a personal viewer, port, LAN or public origin", async t => {
  const root = mkTmp(t, "qr-sources-")
  const file = path.join(root, "deploy", "docker", ".env")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.mkdirSync(path.join(root, "relay"))
  const local = { viewerPort: 7122, viewerHost: "127.0.0.1", personalAccess: "local", viewerToken: "fixture-local-viewer" }
  fs.writeFileSync(path.join(root, "relay", "config.json"), JSON.stringify(local))
  fs.writeFileSync(file, "PI_REMOTE_VIEWER_BIND=127.0.0.1\nPI_REMOTE_PUBLIC_URL=https://elsewhere.example\n")
  const own = qrCli.resolveQrConfig({}, { root, env: {} })
  assert.equal(own.publicUrl, "")
  assert.equal(own.viewerToken, local.viewerToken)
  const chosen = qrCli.resolveQrConfig({ envFile: file }, { root, env: {
    PI_REMOTE_VIEWER_TOKEN: "other-credentials", PI_REMOTE_VIEWER_PORT: "7008",
  } })
  assert.equal(chosen.publicUrl, "https://elsewhere.example/")
  assert.equal(chosen.viewerToken, "")
  assert.equal(chosen.viewerPort, 7002)
  assert.equal(chosen.personalAccess, undefined)
})

test("standalone QR respects a Compose binding and URL-only choice in files and in the container", async t => {
  const root = mkTmp(t, "qr-preferences-")
  const file = path.join(root, "test.env")
  const addr = "192.168.1.14"
  const viewer = "fixture-viewer-join-token"
  const lanDeps = { defaultRouteAddress: "", networkInterfaces: () => ({ eth0: [{ family: "IPv4", address: "172.21.0.3" }] }) }
  for (const method of ["file", "process"]) {
    const qr = async (host, flag, url = "") => {
      const env = { PI_REMOTE_VIEWER_TOKEN: viewer, PI_REMOTE_QR_INCLUDE_TOKEN: flag, PI_REMOTE_VIEWER_BIND: host }
      if (method === "file") env.PI_REMOTE_VIEWER_PORT = "7322"
      else env.PI_REMOTE_PUBLISHED_VIEWER_PORT = "7322"
      fs.writeFileSync(file, Object.entries(env).map(entry => entry.join("=")).join("\n"))
      const options = method === "file" ? ["--env", file] : []
      const lines = []
      const code = await qrCli.main([...options, ...(url ? [url] : [])], {
        root, env: method === "file" ? {} : env, lanDeps, terminalWidth: 130,
        writeOut: s => lines.push(s), writeErr: s => lines.push(s),
      })
      const output = lines.join("\n")
      assert(!output.includes(viewer))
      assert(!output.includes("172.21.0.3"))
      return { code, output }
    }
    const privateHost = await qr("127.0.0.1", "0")
    assert.equal(privateHost.code, 1)
    assert(privateHost.output.includes("PI_REMOTE_VIEWER_BIND"))
    const only = await qr(addr, "0")
    assert.equal(only.code, 0)
    assert(only.output.includes("http://" + addr + ":7322/"))
    assert(!only.output.includes("embeds the viewer token"))
    const shared = await qr(addr, "1")
    assert(shared.output.includes("embeds the viewer token"))
    const web = await qr("127.0.0.1", "off", "https://selected.example")
    assert.equal(web.code, 0)
    assert(web.output.includes("https://selected.example/"))
    assert(!web.output.includes("embeds the viewer token"))
  }
})

test("phone addresses follow effective LAN policy, IPv6 listeners and the relay's public origin", async t => {
  const root = mkTmp(t, "qr-network-")
  fs.mkdirSync(path.join(root, "relay"))
  const networkInterfaces = () => ({ wlan0: [
    {family:"IPv4",internal:false,address:"192.168.12.34"},
    {family:"IPv6",internal:false,address:"fd01:11::123"},
  ] })
  const run = async (file,env={}) => {
    fs.writeFileSync(path.join(root,"relay/config.json"),JSON.stringify(file))
    const lines = []
    const code = await qrCli.main(["--url-only"],{root,env,lanDeps:{networkInterfaces, defaultRouteAddress:""},
      tailscaleProbe:()=>({running:false}),writeOut:s=>lines.push(s),writeErr:s=>lines.push(s)})
    return {code,text:lines.join("\n")}
  }
  const loopback = {viewerHost:"127.0.0.1", lanPolicy:"private-subnet",allowIpv6Lan:true}
  for(const result of [
    await run(loopback), await run({...loopback,viewerHost:"::",lanPolicy:"off"}),
    await run({viewerHost:"0.0.0.0"},{PI_REMOTE_LAN_POLICY:"off"}),
  ]){
    assert.equal(result.code,1)
    assert.doesNotMatch(result.text,/fd01:11|192\.168\.12\.34/)
  }
  const file = {viewerHost:"127.0.0.1",publicUrl:"https://qa.invalid"}
  assert.match((await run(file)).text,/https:\/\/qa\.invalid/)
  assert.doesNotMatch((await run(file,{PI_REMOTE_PUBLIC_URL:""})).text,/qa\.invalid/)
  const wildcard=await run({lanPolicy:"private-subnet"},{PI_REMOTE_ALLOW_IPV6_LAN:"true"})
  assert.equal(wildcard.code,0)
  assert.match(wildcard.text,/fd01:11/)
  assert.match(wildcard.text,/192\.168\.12\.34/)
})

test("manual, app and fragment links agree on encoded whitespace, control codes and team-only credentials", () => {
  const reserved = "ptm1." + "1".repeat(32) + ".fixture";
  for (const encoded of [
    ...Array.from({ length: 32 }, (_, n) => "left" + encodeURIComponent(String.fromCharCode(n)) + "right"),
    "left%7Fright", "left%20right", "left%E3%80%80right", reserved.replace("p", "%70"),
  ]) {
    for (const url of [
      "https://relay.example/#t=" + encoded, "https://relay.example/?token=" + encoded,
      "pi-remote://connect?url=https%3A%2F%2Frelay.example&token=" + encoded,
    ]) assert.deepEqual(Object.keys(parseRelayInput(url)), ["error"]);
    assert.deepEqual(extractViewerTokenFromHash("#t=" + encoded + "&pair=K7Q4MX2P"), {
      token: "", restHash: "pair=K7Q4MX2P",
    });
  }
  const valid = "a+b/c==";
  const url = localQr.buildAppDeepLink("https://relay.example", { viewerToken: valid, serverName: "工作 🧭" });
  assert.equal(parseRelayInput(url).token, valid);
  assert.equal(parseRelayInput(url).name, "工作 🧭");
  assert.equal(extractViewerTokenFromHash("#t=" + encodeURIComponent(valid)).token, valid);
  assert.equal(parseRelayInput("https://relay.example/#t=" + valid).token, valid);
});
