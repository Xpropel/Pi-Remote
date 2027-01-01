/**
 * Tests for v2.2.2 Remote Control Devices ("Pi Remote") & "Add controller device" QR share:
 *   - relay/controllers.js (UA + client meta parsing, snapshot & counts, LAN detection, tunnel discovery, broadcaster)
 *   - relay/server.js + relay/viewer.js + relay/config.js (live WS multi-controller tracking, controllers.watch,
 *     controller updates push on join/disconnect/setPublicUrl, capability gating for legacy viewers, PI_REMOTE_PUBLIC_URL)
 *   - ui/src/lib/qrEncode.ts (UTF-8 QR matrix & black-on-white SVG generation without hex literals)
 *   - ui/src/relay/controllers.ts (local controller classification, access URL priority, join/app/url payload round-trip)
 *   - Desktop & Mobile DevicesPage two-part layout ("My devices + Add device" / "Remote control devices + Add controller device") & v2.2.2 version parity
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
  createQrMatrix,
  qrMatrixToSvg,
  qrToSvgDataUrl,
} from "../ui/src/lib/qrEncode.ts";
import {
  buildControllerAccessOptions,
  buildControllerJoinPayload,
  detectLocalControllerMeta,
  controllerView,
} from "../ui/src/relay/controllers.ts";
import { ControllerFeed } from "../ui/src/relay/data/controllerFeed.ts";
import { parseRelayInput } from "../ui/src/relay/relayEndpoint.ts";

const require = createRequire(import.meta.url);
const REPO = path.join(import.meta.dirname, "..");

const WebSocket = require("ws");
const { startRelay } = require("../relay/server");
const { loadConfig } = require("../relay/config");
const controllers = require("../relay/controllers");

function mkTmp(t, prefix = "pi-v222-ctrl-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function connectWs(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const queue = [];
    const waiters = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (waiters.length) {
        const idx = waiters.findIndex((w) => w.pred(msg));
        if (idx >= 0) {
          const [w] = waiters.splice(idx, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      queue.push(msg);
    });
    ws.nextMessage = (pred = () => true, timeoutMs = 4000) => {
      const queuedIdx = queue.findIndex(pred);
      if (queuedIdx >= 0) {
        const [msg] = queue.splice(queuedIdx, 1);
        return Promise.resolve(msg);
      }
      return new Promise((res, rej) => {
        const entry = {
          pred,
          resolve: res,
          timer: setTimeout(() => {
            const pos = waiters.indexOf(entry);
            if (pos >= 0) waiters.splice(pos, 1);
            rej(new Error("timeout waiting for WebSocket frame"));
          }, timeoutMs),
        };
        waiters.push(entry);
      });
    };
    ws.drainMessages = () => queue.splice(0, queue.length);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

test("relay/controllers.js parses UA, prefers declared client metadata, and never leaks raw UA/IP", () => {
  const macChrome = controllers.parseControllerFromUa(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  );
  assert.deepEqual(macChrome, { category: "web", platform: "macos", browser: "Chrome", appKind: "web" });

  const iphoneSafari = controllers.parseControllerFromUa(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  );
  assert.deepEqual(iphoneSafari, { category: "phone", platform: "ios", browser: "Safari", appKind: "web" });

  const ipadSafari = controllers.parseControllerFromUa(
    "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  );
  assert.deepEqual(ipadSafari, { category: "tablet", platform: "ipados", browser: "Safari", appKind: "web" });

  const androidPhone = controllers.parseControllerFromUa(
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
  );
  assert.deepEqual(androidPhone, { category: "phone", platform: "android", browser: "Chrome", appKind: "web" });

  const androidTablet = controllers.parseControllerFromUa(
    "Mozilla/5.0 (Linux; Android 14; SM-X910) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  );
  assert.deepEqual(androidTablet, { category: "tablet", platform: "android", browser: "Chrome", appKind: "web" });

  // Client metadata overrides UA and promotes native app from generic web to phone
  const nativeAndroid = controllers.createControllerMeta(
    { appKind: "android_app", deviceType: "web", label: "Pixel 9\u0007 Pro", version: "2.2.2", instanceId: "ci_12345678" },
    "Mozilla/5.0 (X11; Linux x86_64)",
    { now: 1700000000000 },
  );
  assert.equal(nativeAndroid.category, "phone");
  assert.equal(nativeAndroid.appKind, "android_app");
  assert.equal(nativeAndroid.platform, "android");
  assert.equal(nativeAndroid.label, "Pixel 9 Pro");
  assert.equal(nativeAndroid.version, "2.2.2");
  assert.match(nativeAndroid.id, /^ctrl_[0-9a-f]{12}$/);
  assert.equal("userAgent" in nativeAndroid, false);
  assert.equal("ip" in nativeAndroid, false);
});

test("relay/controllers.js detects LAN URLs excluding 198.18.0.0/15 fake-IP and resolves access priority", (t) => {
  const dir = mkTmp(t);
  const keeperFile = path.join(dir, "pi-remote-local.json");
  fs.writeFileSync(
    keeperFile,
    JSON.stringify({
      viewerPort: 7002,
      tunnelUrl: "https://keeper-active.trycloudflare.com",
      tunnelPid: process.pid,
    }),
  );

  const fakeIfaces = () => ({
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    utun4: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
    utun5: [{ address: "198.19.12.34", family: "IPv4", internal: false }],
    en1: [{ address: "169.254.12.34", family: "IPv4", internal: false }],
    docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false }],
    en0: [{ address: "192.168.31.88", family: "IPv4", internal: false }],
  });

  const lanUrls = controllers.detectLanUrls(7002, { networkInterfaces: fakeIfaces });
  assert.deepEqual(lanUrls, ["http://192.168.31.88:7002/", "http://172.17.0.1:7002/"]);

  // Keeper tunnel is used when neither live nor config publicUrl is set
  const fromKeeper = controllers.resolveDeploymentAccess(
    { viewerPort: 7002, publicUrl: "", serverName: "Studio", viewerHost: "0.0.0.0" },
    { viewerPort: 7002, publicUrl: "" },
    { keeperStateFile: keeperFile, networkInterfaces: fakeIfaces },
  );
  assert.equal(fromKeeper.publicUrl, "https://keeper-active.trycloudflare.com/");
  assert.equal(fromKeeper.serverName, "Studio");
  assert.equal(fromKeeper.lanUrls[0], "http://192.168.31.88:7002/");

  // Live relayContext.publicUrl overrides config.publicUrl and keeper tunnel
  const fromLive = controllers.resolveDeploymentAccess(
    { viewerPort: 7002, publicUrl: "https://cfg.example.com" },
    { viewerPort: 7002, publicUrl: "https://live-tunnel.trycloudflare.com" },
    { keeperStateFile: keeperFile, networkInterfaces: fakeIfaces },
  );
  assert.equal(fromLive.publicUrl, "https://live-tunnel.trycloudflare.com/");
  assert.deepEqual(fromLive.lanUrls, [], "no implicit LAN address for a viewer on loopback");

  // Dead tunnelPid or mismatched port is ignored
  const stale = controllers.readActiveLocalTunnelUrl(7002, {
    keeperStateFile: keeperFile,
    pidAlive: () => false,
  });
  assert.equal(stale, "");
  const wrongPort = controllers.readActiveLocalTunnelUrl(7099, {
    keeperStateFile: keeperFile,
    pidAlive: () => true,
  });
  assert.equal(wrongPort, "");
});

test("relay tracks Web/Phone/Tablet controllers live, pushes controller updates, gates legacy viewers, and loads PI_REMOTE_PUBLIC_URL", async (t) => {
  const dir = mkTmp(t);
  const viewerToken = "v222-viewer-token-test-0123456789";

  // Verify env var loading in relay/config.js
  const prevPub = process.env.PI_REMOTE_PUBLIC_URL;
  process.env.PI_REMOTE_PUBLIC_URL = "https://env-relay.example.com";
  t.after(() => {
    if (prevPub === undefined) delete process.env.PI_REMOTE_PUBLIC_URL;
    else process.env.PI_REMOTE_PUBLIC_URL = prevPub;
  });
  const envCfg = loadConfig();
  assert.equal(envCfg.publicUrl, "https://env-relay.example.com");

  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    bridgeToken: "v222-bridge-token-0123456789",
    viewerToken,
    adminToken: "v222-admin-token-0123456789",
    dataDir: dir,
    serverName: "Home-Relay",
    publicUrl: "https://initial-public.example.com",
    log: () => {},
  });
  t.after(async () => {
    await relay.close();
  });

  const wsUrl = `ws://127.0.0.1:${relay.viewerPort}`;

  // 1. Desktop Web viewer requesting both independent capabilities
  const wsWeb = await connectWs(wsUrl, {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36",
  });
  t.after(() => wsWeb.close());
  wsWeb.send(
    JSON.stringify({
      type: "auth",
      role: "viewer",
      token: viewerToken,
      proto: 5,
      caps: ["viewer.controllers", "viewer.endpoints"],
      client: {
        name: "pi-remote-web",
        version: "2.2.2",
        deviceType: "web",
        appKind: "web",
        platform: "macos",
        browser: "Chrome",
        label: "macOS · Chrome",
        instanceId: "ci_desktop_001",
      },
    }),
  );
  const authWeb = await wsWeb.nextMessage((m) => m.type === "auth_result");
  assert.equal(authWeb.ok, true);
  assert.equal(authWeb.caps.includes("viewer.controllers"), true);
  assert.equal(authWeb.caps.includes("viewer.endpoints"), true);
  assert.equal(authWeb.endpoints.accountId, authWeb.accountId);
  assert.match(authWeb.endpoints.relayId, /^[0-9a-f]{32}$/);
  assert.equal(authWeb.endpoints.access.publicUrl, "https://initial-public.example.com/");

  // 2. Legacy viewer WITHOUT viewer.controllers capability (must NOT receive unsolicited controller updates)
  const wsLegacy = await connectWs(wsUrl, {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/131.0",
  });
  t.after(() => wsLegacy.close());
  wsLegacy.send(
    JSON.stringify({
      type: "auth",
      role: "viewer",
      token: viewerToken,
      proto: 5,
      caps: [],
    }),
  );
  const authLegacy = await wsLegacy.nextMessage((m) => m.type === "auth_result");
  assert.equal(authLegacy.ok, true);
  assert.equal("controllers" in authLegacy, false);
  assert.equal("endpoints" in authLegacy, false);

  // 3. Phone native iOS App viewer
  const wsPhone = await connectWs(wsUrl, {
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15",
  });
  t.after(() => wsPhone.close());
  wsPhone.send(
    JSON.stringify({
      type: "auth",
      role: "viewer",
      token: viewerToken,
      proto: 5,
      caps: ["viewer.controllers"],
      client: {
        name: "pi-remote-web",
        version: "2.2.2",
        deviceType: "phone",
        appKind: "ios_app",
        platform: "ios",
        browser: "Pi-Remote App",
        label: "iPhone · iOS App",
      },
    }),
  );
  await wsPhone.nextMessage((m) => m.type === "auth_result");

  // 4. Tablet iPad Safari viewer (relying on UA + basic client)
  const wsTablet = await connectWs(wsUrl, {
    "User-Agent": "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Safari/604.1",
  });
  t.after(() => wsTablet.close());
  wsTablet.send(
    JSON.stringify({
      type: "auth",
      role: "viewer",
      token: viewerToken,
      proto: 5,
      caps: ["viewer.controllers"],
    }),
  );
  await wsTablet.nextMessage((m) => m.type === "auth_result");

  // Explicitly start observing. Declaring the capability alone sends nothing.
  const live = message => message.type === "update" && message.op === "controllers";
  assert.equal(wsWeb.drainMessages().some(live), false);
  const query = { type: "query", op: "controllers.watch", id: "watch-web", params: { ifAccountId: authWeb.accountId } };
  wsLegacy.send(JSON.stringify(query));
  assert.equal((await wsLegacy.nextMessage(m => m.id === query.id)).error.code, "unsupported");
  wsWeb.send(JSON.stringify({ ...query, params: { ifAccountId: "another" } }));
  assert.equal((await wsWeb.nextMessage(m => m.id === query.id)).error.code, "session_switched");
  wsWeb.send(JSON.stringify(query));
  const initial = await wsWeb.nextMessage(m => m.type === "result" && m.id === query.id);
  assert.equal(initial.ok, true, initial.error?.code);
  const stateMsg = initial.data;
  assert.equal(stateMsg.accountId, authWeb.accountId);
  assert.deepEqual(stateMsg.controllers.map(row => row.category).sort(), ["phone", "tablet", "web", "web"]);
  const own = stateMsg.controllers.filter(row => row.id === stateMsg.selfId);
  assert.equal(own.length, 1);
  assert.equal(own[0].label, "macOS · Chrome");
  assert.equal(stateMsg.access.publicUrl, "https://initial-public.example.com/");
  assert.equal(stateMsg.access.serverName, "Home-Relay");
  assert.equal(stateMsg.access.viewerPort, relay.viewerPort);
  for (const item of stateMsg.controllers) {
    assert.equal("ip" in item, false);
    assert.equal("userAgent" in item, false);
    assert.equal("token" in item, false);
    assert.equal("instanceId" in item, false);
    assert.equal("currentRoomId" in item, false);
    assert.equal("self" in item, false);
  }

  // Live setPublicUrl pushes updated random domain to subscribed controllers
  wsWeb.drainMessages();
  relay.setPublicUrl("https://random-v222-demo.trycloudflare.com");
  const tunnelPush = (await wsWeb.nextMessage(live)).data;
  assert.equal(tunnelPush.access.publicUrl, "https://random-v222-demo.trycloudflare.com/");
  assert.equal(tunnelPush.controllers.length, 4);
  assert.ok(tunnelPush.revision > stateMsg.revision);
  assert.equal("selfId" in tunnelPush, false);

  // Disconnecting phone updates counts in real time
  wsWeb.drainMessages();
  wsPhone.close();
  const afterClose = (await wsWeb.nextMessage(m => live(m) && m.data.controllers.length === 3)).data;
  assert.deepEqual(afterClose.controllers.map(row => row.category).sort(), ["tablet", "web", "web"]);
  assert.ok(afterClose.revision > tunnelPush.revision);
  wsWeb.send(JSON.stringify({ type: "cancel", op: query.op, id: query.id }));
  wsWeb.send(JSON.stringify({ type: "ping" }));
  await wsWeb.nextMessage(m => m.type === "pong");
  relay.setPublicUrl("https://after-cancel.example.com/");
  const endpoints = await wsWeb.nextMessage(frame => frame.op === "viewer.endpoints" &&
    frame.data.access.publicUrl === "https://after-cancel.example.com/");
  assert.equal(endpoints.data.relayId, authWeb.endpoints.relayId);
  assert.equal("controllers" in endpoints.data, false);
  wsWeb.send(JSON.stringify({ type: "ping" }));
  await wsWeb.nextMessage(m => m.type === "pong");
  assert.equal(wsWeb.drainMessages().some(live), false);
  wsLegacy.send(JSON.stringify({ type: "ping" }));
  const legacyPong = await wsLegacy.nextMessage((m) => m.type === "pong");
  assert.equal(legacyPong.type, "pong");
  const leaked = wsLegacy.drainMessages().filter(live);
  assert.equal(leaked.length, 0);
});

test("ui/src/lib/qrEncode.ts renders UTF-8 QR matrices and black-on-white SVGs without hex literals", () => {
  const payload = "pi-remote://connect?url=https%3A%2F%2Frandom-demo.trycloudflare.com&token=abc123XYZ&name=%E6%88%91%E7%9A%84Pi";
  const matrix = createQrMatrix(payload);
  assert.ok(matrix.size >= 29 && matrix.size <= 177);
  assert.equal(matrix.modules.length, matrix.size);
  assert.equal(matrix.modules[0].length, matrix.size);
  // Top-left finder pattern corner must be dark
  assert.equal(matrix.modules[0][0], true);

  const svg = qrMatrixToSvg(matrix);
  assert.match(svg, /^<svg\b/);
  assert.ok(svg.includes('fill="white"'));
  assert.ok(svg.includes('fill="black"'));
  assert.equal(/#[0-9a-fA-F]{3,8}/.test(svg), false);

  const dataUrl = qrToSvgDataUrl(payload);
  assert.ok(dataUrl.startsWith("data:image/svg+xml;charset=utf-8,"));
});

test("ui/src/relay/controllers.ts classifies devices, prioritizes reachable access URLs, and round-trips QR join payloads", () => {
  const desktop = detectLocalControllerMeta({
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36",
    maxTouchPoints: 0,
    standalone: false,
    androidNative: false,
    iosNative: false,
    instanceId: "ci_mac",
  });
  assert.equal(desktop.deviceType, "web");
  assert.equal(desktop.appKind, "web");
  assert.equal(desktop.platform, "macos");
  assert.equal(desktop.label, "macOS · Chrome");

  const ipados = detectLocalControllerMeta({
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.1 Safari/605.1.15",
    maxTouchPoints: 5,
    standalone: false,
    androidNative: false,
    iosNative: false,
    instanceId: "ci_ipad",
  });
  assert.equal(ipados.deviceType, "tablet");
  assert.equal(ipados.platform, "ipados");
  assert.equal(ipados.label, "iPad · Safari");

  const iosApp = detectLocalControllerMeta({
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15",
    maxTouchPoints: 5,
    standalone: false,
    androidNative: false,
    iosNative: true,
    instanceId: "ci_ios",
  });
  assert.equal(iosApp.deviceType, "phone");
  assert.equal(iosApp.appKind, "ios_app");
  assert.equal(iosApp.label, "iPhone · iOS App");

  const pwaPhone = detectLocalControllerMeta({
    userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/131.0.0.0 Mobile Safari/537.36",
    maxTouchPoints: 5,
    standalone: true,
    androidNative: false,
    iosNative: false,
    instanceId: "ci_pwa",
  });
  assert.equal(pwaPhone.deviceType, "phone");
  assert.equal(pwaPhone.appKind, "pwa");
  assert.equal(pwaPhone.label, "Android Phone · PWA");

  // Access URL option priority: tunnel publicUrl > LAN URL, avoiding 127.0.0.1 when reachable URL exists
  const opts = buildControllerAccessOptions(
    {
      publicUrl: "https://my-temp.trycloudflare.com/",
      lanUrls: ["http://192.168.1.50:7002/"],
      viewerPort: 7002,
      serverName: "Lab",
    },
    { pageOrigin: "http://127.0.0.1:7002", native: false },
  );
  assert.equal(opts.length, 2);
  assert.equal(opts[0].url, "https://my-temp.trycloudflare.com/");
  assert.equal(opts[0].kind, "public");
  assert.equal(opts[1].url, "http://192.168.1.50:7002/");
  assert.equal(opts[1].kind, "lan");

  // Loopback fallback only appears when zero public/LAN URLs exist
  const loopbackOnly = buildControllerAccessOptions(
    { publicUrl: "", lanUrls: [], viewerPort: 7002, serverName: "" },
    { pageOrigin: "http://127.0.0.1:7002", native: false },
  );
  assert.equal(loopbackOnly.length, 1);
  assert.equal(loopbackOnly[0].kind, "loopback");

  // Round-trip join / app / url QR payloads through parseRelayInput
  const token = "T9xK2mP7vR4nQ8wL1zJ5cT3bH6fY0aS9";
  const joinPayload = buildControllerJoinPayload("https://my-temp.trycloudflare.com", {
    mode: "join",
    viewerToken: token,
    serverName: "My Workstation",
  });
  assert.equal(joinPayload, `https://my-temp.trycloudflare.com/#t=${token}`);
  const parsedJoin = parseRelayInput(joinPayload);
  assert.equal("error" in parsedJoin, false);
  assert.equal(parsedJoin.wsUrl, "wss://my-temp.trycloudflare.com/");
  assert.equal(parsedJoin.token, token);

  const appPayload = buildControllerJoinPayload("https://my-temp.trycloudflare.com", {
    mode: "app",
    viewerToken: token,
    serverName: "My Workstation",
  });
  assert.ok(appPayload.startsWith("pi-remote://connect?"));
  const parsedApp = parseRelayInput(appPayload);
  assert.equal("error" in parsedApp, false);
  assert.equal(parsedApp.wsUrl, "wss://my-temp.trycloudflare.com/");
  assert.equal(parsedApp.token, token);
  assert.equal(parsedApp.name, "My Workstation");

  const urlOnly = buildControllerJoinPayload("https://my-temp.trycloudflare.com?foo=bar#baz", {
    mode: "url",
    viewerToken: token,
  });
  assert.equal(urlOnly, "https://my-temp.trycloudflare.com/");

  const verified = {
    controllers: [
      { id: "ctrl_111111111111", category: "web", appKind: "web", platform: "macos", label: "macOS · Chrome",
        browser: "Chrome", version: "", connectedAt: 150 },
      { id: "ctrl_222222222222", category: "phone", appKind: "android_app", platform: "android", label: "Android Phone · App",
        browser: "Pi-Remote App", version: "", connectedAt: 100 },
    ],
    access: { publicUrl: "https://my-temp.trycloudflare.com/", lanUrls: ["http://192.168.1.50:7002/"], viewerPort: 7002, serverName: "Lab" },
    accountId: "admin", revision: 5,
  };
  const own = verified.controllers[1].id;
  const view = controllerView(verified, own);
  assert.equal(view.loaded, true);
  assert.deepEqual(view.counts, { total: 2, web: 1, phone: 1, tablet: 0 });
  assert.equal(view.controllers[0].id, own);
  assert.deepEqual(view.controllers.map(row => row.self), [true, false]);
  assert.equal(controllerView(verified, "ctrl_333333333333"), null);
  assert.equal(controllerView({ ...verified, controllers: [...verified.controllers, verified.controllers[1]] }, own), null);
  assert.equal("instanceId" in desktop, false);
});

test("v2.2.2+ version parity and two-part Devices page structure (Desktop & Mobile)", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
  const verMatch = /^(\d+)\.(\d+)\.(\d+)/.exec(String(pkg.version || ""));
  assert.ok(verMatch, `invalid semver in package.json: ${pkg.version}`);
  const expectedCode = Number(verMatch[1]) * 10000 + Number(verMatch[2]) * 100 + Number(verMatch[3]);
  const escapedVer = pkg.version.replace(/\./g, "\\.");

  const gradle = fs.readFileSync(path.join(REPO, "android/app/build.gradle"), "utf8");
  assert.match(gradle, new RegExp(`versionCode\\s+${expectedCode}\\b`));
  assert.match(gradle, new RegExp(`versionName\\s+"${escapedVer}"`));

  const pbx = fs.readFileSync(path.join(REPO, "ios/App/App.xcodeproj/project.pbxproj"), "utf8");
  assert.equal((pbx.match(new RegExp(`CURRENT_PROJECT_VERSION = ${expectedCode};`, "g")) || []).length, 4);
  assert.equal((pbx.match(new RegExp(`MARKETING_VERSION = ${escapedVer};`, "g")) || []).length, 4);

  const desktopDevices = fs.readFileSync(path.join(REPO, "ui/src/pi/settings/pages/DevicesPage.tsx"), "utf8");
  const idxDesktopTop = desktopDevices.indexOf('label={t("My devices")}');
  const idxDesktopAddHost = desktopDevices.indexOf("Add device", idxDesktopTop);
  const idxDesktopRemote = desktopDevices.indexOf("<DesktopRemoteControllersSection", idxDesktopTop);
  const idxDesktopIdentity = desktopDevices.indexOf("<IdentitySection", idxDesktopTop);
  assert.ok(idxDesktopTop >= 0 && idxDesktopAddHost > idxDesktopTop);
  assert.ok(idxDesktopRemote > idxDesktopAddHost && idxDesktopIdentity > idxDesktopRemote);

  const mobileDevices = fs.readFileSync(path.join(REPO, "ui/src/pi/settings/mobile/pages/DevicesPage.tsx"), "utf8");
  const idxMobileTop = mobileDevices.indexOf('label={t("My devices")}');
  const idxMobileAddHost = mobileDevices.indexOf("Add device", idxMobileTop);
  const idxMobileRemote = mobileDevices.indexOf("<MobileRemoteControllersSection", idxMobileTop);
  const idxMobileIdentity = mobileDevices.indexOf("<MobileIdentitySection", idxMobileTop);
  assert.ok(idxMobileTop >= 0 && idxMobileAddHost > idxMobileTop);
  assert.ok(idxMobileRemote > idxMobileAddHost && idxMobileIdentity > idxMobileRemote);

  const remoteSection = fs.readFileSync(path.join(REPO, "ui/src/pi/settings/pages/RemoteControllersSection.tsx"), "utf8");
  assert.ok(remoteSection.includes("Remote control devices"));
  assert.ok(remoteSection.includes("Add controller device"));
  assert.ok(remoteSection.includes("qrToSvgDataUrl"));
  assert.ok(remoteSection.includes("renderQrToPngBlob"));
  assert.equal(/#[0-9a-fA-F]{3,8}|rgba?\(/.test(remoteSection), false);

  // Device Center (PiDeviceHub) must also split cleanly into upper Pi hosts ("My devices" + "Add device")
  // and lower Remote Controllers ("Remote control devices" + "Add controller device" + QR share panel)
  const hubSource = fs.readFileSync(path.join(REPO, "ui/src/components/pi/shell/PiDeviceHub.tsx"), "utf8");
  const idxHubHosts = hubSource.indexOf("data-pi-hub-hosts");
  const idxHubAdd = hubSource.indexOf("Add device", idxHubHosts);
  const idxHubRemote = hubSource.indexOf("<PiDeviceHubRemote", idxHubHosts);
  assert.ok(idxHubHosts >= 0 && idxHubAdd > idxHubHosts && idxHubRemote > idxHubAdd);
  assert.equal(/#[0-9a-fA-F]{3,8}|rgba?\(/.test(hubSource), false);

  const hubRemote = fs.readFileSync(path.join(REPO, "ui/src/components/pi/shell/PiDeviceHubRemote.tsx"), "utf8");
  assert.ok(hubRemote.includes("data-pi-hub-remote"));
  assert.ok(hubRemote.includes("data-pi-hub-qr-panel"));
  assert.ok(hubRemote.includes("Remote control devices"));
  assert.ok(hubRemote.includes("Add controller device"));
  assert.ok(hubRemote.includes("qrToSvgDataUrl"));
  assert.ok(hubRemote.includes("renderQrToPngBlob"));
  assert.equal(/#[0-9a-fA-F]{3,8}|rgba?\(/.test(hubRemote), false);

  const hubContainer = fs.readFileSync(path.join(REPO, "ui/src/pi/containers/DeviceHubContainer.tsx"), "utf8");
  assert.ok(hubContainer.includes("refreshRemoteControllers"));
  assert.ok(hubContainer.includes("useRemoteControllers(relay)"));
  assert.ok(remoteSection.includes("useRemoteControllers(relay)"));
  assert.ok(hubContainer.includes("remoteControllers={remoteControllers}"));
});

test("phone links require an eligible viewer listener even when a different interface is available", () => {
  const cfg = { viewerPort: 8921, viewerHost: "127.0.0.1", localHost: "127.0.0.1" };
  const addr = "10.22.3.17";
  const deps = { networkInterfaces: () => ({ lan: [{ address: addr, family: 4 }], alt: [{ address: "192.168.2.8", family: 4 }] }) };
  const urls = (config, context) => controllers.resolveDeploymentAccess(config, context, deps).lanUrls;
  assert.deepEqual(urls(cfg, {}), []);
  assert.deepEqual(urls({ ...cfg, personalAccess: "local" }, { lanAddress: addr }), []);
  const lan = { ...cfg, personalAccess: addr };
  assert.deepEqual(urls(lan, {}), []);
  assert.deepEqual(urls(lan, { lanAddress: "192.168.2.8" }), []);
  assert.deepEqual(urls(lan, { lanAddress: addr }), ["http://10.22.3.17:8921/"]);
  assert.deepEqual(urls({ ...cfg, viewerHost: "192.168.2.8" }, {}), ["http://192.168.2.8:8921/"]);
  for (const mode of ["join", "app", "url"]) {
    for (const origin of ["http://localhost", "http://127.0.0.2", "http://test.localhost/", "http://[::1]", "http://0.0.0.0",
      "http://[::]", "https://name@example.com"]) {
      assert.equal(buildControllerJoinPayload(origin, { mode, viewerToken: "private-test" }), "");
    }
  }
});

test("the personal relay rejects unintended host changes and stays local when a selected interface vanishes", async t => {
  const tmp = mkTmp(t);
  const cfg = { localPort: 0, viewerPort: 0, dataDir: tmp, localHost: "127.0.0.1", viewerHost: "127.0.0.1",
    localToken: "fixture-private-local-channel", viewerToken: "fixture-private-viewer-channel", personalAccess: "local", quiet: true };
  for (const invalid of [{ localHost: "0.0.0.0" }, { viewerHost: "0.0.0.0" }, { personalAccess: "0.0.0.0" }, { personalAccess: 3 }]) {
    await assert.rejects(Promise.resolve().then(() => startRelay({ ...cfg, ...invalid })), /Personal mode|personalAccess/);
  }
  const { privateInterfaces } = require("../relay/access.js");
  const addresses = privateInterfaces().map(item => item.address);
  const missing = ["192.168.254.222", "10.43.2.84", "172.20.22.188"].find(a => !addresses.includes(a));
  if (!missing) return t.skip("All test addresses are assigned to this computer");
  const relay = await startRelay({ ...cfg, personalAccess: missing });
  try {
    const health = await (await fetch("http://127.0.0.1:" + relay.viewerPort + "/healthz")).json();
    assert.equal(health.lanReady, false);
    assert.equal(health.ok, true);
    assert(!JSON.stringify(health).includes(missing));
  } finally { await relay.close(); }
});

test("controller subscriptions isolate accounts, share one projection, and read interfaces only when needed", async () => {
  const wait = () => new Promise(resolve => setImmediate(resolve));
  let probes = 0;
  const make = (accountId, label, caps = ["viewer.controllers"]) => ({
    _room: { id: "private-" + label }, readyState: 1, frames: [],
    _state: { authed: true, accountId, caps: new Set(caps), controller: controllers.createControllerMeta({ label }, "") },
    send(text) { this.frames.push(JSON.parse(text)); },
  });
  const a = make("one", "desk"), b = make("one", "browser"), c = make("two", "tablet");
  const fallback = make("one", "laptop", ["viewer.endpoints"]);
  const rooms = { viewers: new Set([a, b, c, fallback]) };
  const config = { viewerHost: "0.0.0.0", viewerPort: 7002, publicUrl: "https://local.invalid/" };
  const context = { relayId: "1".repeat(32) };
  const directory = new controllers.ControllerDirectory(rooms, config, context, { networkInterfaces: () => { probes++; return {}; } });
  directory.changed();
  await wait();
  assert.equal(probes, 0);
  assert.throws(() => directory.watch(a, "two"), { code: "session_switched" });
  assert.throws(() => directory.watch(fallback, "one"), { code: "unsupported" });
  const first = directory.watch(a, "one");
  const second = directory.watch(b, "one");
  const third = directory.watch(c, "two");
  assert.equal(first.controllers.length, 3);
  assert.deepEqual(first.controllers, second.controllers);
  assert.notEqual(first.selfId, second.selfId);
  assert.deepEqual(third.controllers.map(item => item.label), ["tablet"]);
  assert.ok(!JSON.stringify([first, second, third]).includes("private-"));
  assert.equal(probes, 1);
  await wait();
  directory.changed("one");
  directory.changed("one");
  await wait();
  assert.equal(a.frames.length, 1);
  assert.deepEqual(a.frames, b.frames);
  assert.deepEqual(c.frames, []);
  assert.deepEqual(fallback.frames, []);
  assert.equal(probes, 2);
  directory.unwatch(a);
  b._state.accountId = "two"; // login replaced while a broadcast is queued
  directory.changed();
  await wait();
  assert.equal(a.frames.length, 1);
  assert.equal(b.frames.length, 1);
  assert.equal(c.frames.length, 1);
  context.publicUrl = "https://second.invalid/";
  directory.endpointsChanged();
  await wait();
  assert.deepEqual(fallback.frames.map(row => row.op), ["viewer.endpoints"]);
  assert.equal(fallback.frames[0].data.relayId, context.relayId);
  assert.equal(fallback.frames[0].data.access.publicUrl, context.publicUrl);
  assert.equal("controllers" in fallback.frames[0].data, false);
  assert.equal(c.frames.at(-1).data.access.publicUrl, context.publicUrl);
  assert.equal(c.frames.at(-1).data.controllers.some(row => row.label === "desk"), false);
});

test("the device list shares one subscription, ignores old updates and clears on logout or timeout", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const feed = new ControllerFeed();
  const socket = () => ({ readyState: 1, sent: [], send(text) { this.sent.push(JSON.parse(text)); } });
  const first = socket(), second = socket();
  const channel = { acceptsFrame: () => true };
  const link = (target, accountId = "one") => feed.connect({ socket: target, channel, accountId });
  const row = { id: "ctrl_0123456789ab", category: "web", platform: "macos", appKind: "web", browser: "Chrome",
    label: "Desktop", version: "", connectedAt: 10 };
  const snap = { revision: 10, accountId: "one", controllers: [row],
    access: { publicUrl: "https://one.example/", serverName: "One", lanUrls: [], viewerPort: 7002 } };
  const respond = (source, request, patch = {}) => feed.receive(source, { type: "result", op: "controllers.watch",
    id: request.id, ok: true, data: { ...snap, selfId: row.id, ...patch } });
  link(first);
  assert.deepEqual(first.sent, []);
  let renders = 0;
  const stop = feed.subscribe(() => renders++);
  const stopOther = feed.subscribe(() => renders++);
  feed.refresh();
  assert.equal(first.sent.length, 1);
  assert.equal(feed.getSnapshot().refreshing, true);
  const initial = first.sent[0];
  assert.equal(initial.op, "controllers.watch");
  assert.deepEqual(initial.params, { ifAccountId: "one" });
  t.mock.timers.tick(750);
  assert.equal(feed.getSnapshot().refreshing, true);
  respond(first, initial);
  assert.equal(feed.getSnapshot().refreshing, false);
  assert.equal(feed.getSnapshot().controllers[0].self, true);
  const live = data => feed.receive(first, { type: "update", op: "controllers", data });
  live({ ...snap, revision: 12, controllers: [row, { ...row, id: "ctrl_aaaaaaaaaaaa" }] });
  assert.equal(feed.getSnapshot().counts.total, 2);
  const count = renders;
  live({ ...snap, revision: 11 });
  respond(first, initial);
  assert.equal(renders, count);
  assert.equal(feed.getSnapshot().counts.total, 2);
  stop();
  assert.equal(first.sent.length, 1);
  feed.refresh();
  assert.deepEqual(first.sent[1], { type: "cancel", op: initial.op, id: initial.id });
  assert.equal(first.sent.length, 3);
  const refresh = first.sent[2];
  link(second, "two");
  assert.equal(first.sent.at(-1).type, "cancel");
  assert.equal(feed.getSnapshot().access.publicUrl, "");
  assert.equal(feed.getSnapshot().controllers.length, 0);
  respond(first, refresh);
  live({ ...snap, revision: 15 });
  assert.equal(feed.getSnapshot().refreshing, true);
  t.mock.timers.tick(10000);
  assert.equal(feed.getSnapshot().refreshing, false);
  assert.equal(second.sent.at(-1).type, "cancel");
  assert.ok(feed.getSnapshot().error);
  feed.refresh();
  respond(second, second.sent.at(-1)); // a matching id with another account
  assert.equal(feed.getSnapshot().controllers.length, 0);
  assert.equal(feed.getSnapshot().access.publicUrl, "");
  assert.ok(feed.getSnapshot().error);
  feed.refresh();
  respond(second, second.sent.at(-1), { accountId: "two", selfId: "ctrl_111111111111" });
  assert.equal(feed.getSnapshot().controllers.length, 0);
  feed.refresh();
  respond(second, second.sent.at(-1), { accountId: "two", access: { ...snap.access, publicUrl: "" } });
  assert.equal(feed.getSnapshot().counts.total, 1);
  stopOther();
  assert.equal(second.sent.at(-1).type, "cancel");
  assert.equal(feed.getSnapshot().controllers.length, 0);
  feed.disconnect();
});

test("app QR, saved profile and identity row agree on control removal and a Unicode-safe label limit", async () => {
  const { serverDisplayName } = await import("../ui/src/pi/model/serverName.ts");
  const { loadSavedServers, saveServerProfile } = await import("../ui/src/relay/relayEndpoint.ts");
  const { buildAppDeepLink } = require("../deploy/lib/local-qr.cjs");
  const origin = "https://relay.example";
  const storage = new Map();
  const adapter = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
  const controls = Array.from({ length: 32 }, (_, n) => String.fromCharCode(n)).join("") + "\x7f";
  for (const [name, expected] of [
    [" Test" + controls + "界 🧭 ", "Test界 🧭"], ["x".repeat(63) + "🧭", "x".repeat(63)],
    ["x".repeat(62) + "🧭", "x".repeat(62) + "🧭"], ["A\u0080B\u009f", "A\u0080B\u009f"],
  ]) {
    const qr = buildControllerJoinPayload(origin, { mode: "app", serverName: name });
    assert.equal(parseRelayInput(qr).name, expected);
    assert.equal(qr, buildAppDeepLink(origin, { serverName: name }));
    assert.equal(serverDisplayName(name, ""), expected);
    saveServerProfile({ url: origin, name }, adapter);
    assert.equal(loadSavedServers(adapter)[0].name, expected);
  }
});
