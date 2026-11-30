/**
 * Unit & packaging integrity tests for Pi-Remote Android App (Capacitor v7),
 * multi-server endpoint management, Android back-gesture stack, and Web PWA.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_SAVED_SERVERS,
  loadSavedServers,
  parseRelayInput,
  readActiveRelayUrl,
  removeServerProfile,
  resolveRelayDisplayHost,
  resolveRelayWsUrl,
  saveServerProfile,
  writeActiveRelayUrl,
} from "../ui/src/relay/relayEndpoint.ts";
import { resolveAndroidBackAction } from "../ui/src/platform/android.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function memStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

test("parseRelayInput normalizes LAN IPs, public domains, share links, pair links, and pi-remote:// deep links", () => {
  // Bare LAN IP + port -> ws://
  const lan = parseRelayInput("192.168.1.10:7002");
  assert.equal("error" in lan, false);
  assert.equal(lan.wsUrl, "ws://192.168.1.10:7002/");
  assert.equal(lan.host, "192.168.1.10:7002");

  // Bare mDNS .local host -> ws://
  const mdns = parseRelayInput("my-mac.local:7002");
  assert.equal("error" in mdns, false);
  assert.equal(mdns.wsUrl, "ws://my-mac.local:7002/");

  // Bare public domain -> wss://
  const pub = parseRelayInput("relay.example.com");
  assert.equal("error" in pub, false);
  assert.equal(pub.wsUrl, "wss://relay.example.com/");
  assert.equal(pub.host, "relay.example.com");

  // Share HTTP URL with hash token
  const share = parseRelayInput("http://192.168.1.10:7002/#t=tok_demo_1234567890");
  assert.equal("error" in share, false);
  assert.equal(share.wsUrl, "ws://192.168.1.10:7002/");
  assert.equal(share.token, "tok_demo_1234567890");

  // Cloudflare quick tunnel HTTPS link with pair code
  const pair = parseRelayInput("https://demo-abc.trycloudflare.com/#pair=K7Q4-MX2P");
  assert.equal("error" in pair, false);
  assert.equal(pair.wsUrl, "wss://demo-abc.trycloudflare.com/");
  assert.equal(pair.pairCode, "K7Q4MX2P");

  // Custom pi-remote:// deep link
  const deep = parseRelayInput("pi-remote://connect?url=http%3A%2F%2F10.0.0.5%3A7002&token=secret_viewer_tok&name=OfficeMac");
  assert.equal("error" in deep, false);
  assert.equal(deep.wsUrl, "ws://10.0.0.5:7002/");
  assert.equal(deep.token, "secret_viewer_tok");
  assert.equal(deep.name, "OfficeMac");

  // Reject unsafe/malformed inputs
  for (const bad of ["", "   ", "javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "http://192.168.1.10:7002 extra"]) {
    const res = parseRelayInput(bad);
    assert.equal("error" in res, true, `Must reject ${JSON.stringify(bad)}`);
  }
});

test("multi-server profile store persists, deduplicates, caps, and deletes cleanly", () => {
  const store = memStorage();
  assert.deepEqual(loadSavedServers(store), []);

  saveServerProfile({ url: "http://192.168.1.5:7002", name: "家里 Mac", token: "tok_a" }, store);
  saveServerProfile({ url: "https://relay.example.com", name: "云服务器", token: "tok_b" }, store);
  // Updating same canonical URL deduplicates and preserves/updates fields
  saveServerProfile({ url: "ws://192.168.1.5:7002/", name: "客厅 Mac" }, store);

  const list = loadSavedServers(store);
  assert.equal(list.length, 2);
  const home = list.find((s) => s.host === "192.168.1.5:7002");
  assert.ok(home);
  assert.equal(home.name, "客厅 Mac");
  assert.equal(home.token, "tok_a", "existing saved token must be preserved when omitted");

  // Active URL read/write
  writeActiveRelayUrl("192.168.1.5:7002", store);
  assert.equal(readActiveRelayUrl(store), "ws://192.168.1.5:7002/");

  // Cap check
  for (let i = 0; i < MAX_SAVED_SERVERS + 5; i++) {
    saveServerProfile({ url: `192.168.1.${20 + i}:7002` }, store);
  }
  assert.equal(loadSavedServers(store).length, MAX_SAVED_SERVERS);

  // Removal
  const afterDel = removeServerProfile("ws://192.168.1.20:7002/", store);
  assert.equal(afterDel.some((s) => s.host === "192.168.1.20:7002"), false);
});

test("resolveRelayWsUrl & resolveRelayDisplayHost differentiate Web same-origin vs Native Android app", () => {
  const store = memStorage();
  // Standard Web browser without custom server -> same-origin
  assert.equal(
    resolveRelayWsUrl("", { host: "relay.example.com", protocol: "https:" }, store, false),
    "wss://relay.example.com/",
  );
  // Native Android app without custom server -> empty string (never auto-dial localhost!)
  assert.equal(
    resolveRelayWsUrl("", { host: "localhost", protocol: "http:" }, store, true),
    "",
  );
  assert.equal(
    resolveRelayDisplayHost("", { host: "localhost", protocol: "http:" }, store, true),
    "",
  );
  // Once user configures a server in Android app -> resolves to that server
  writeActiveRelayUrl("192.168.1.10:7002", store);
  assert.equal(
    resolveRelayWsUrl("", { host: "localhost", protocol: "http:" }, store, true),
    "ws://192.168.1.10:7002/",
  );
  assert.equal(
    resolveRelayDisplayHost("", { host: "localhost", protocol: "http:" }, store, true),
    "192.168.1.10:7002",
  );
});

test("resolveAndroidBackAction peels overlays, sub-views, panes, and phone chat before exiting", () => {
  const base = {
    hasPairEntry: false,
    hasMenu: false,
    hasSheet: false,
    hasDialog: false,
    paletteOpen: false,
    hasSearch: false,
    view: "session",
    hasPane: false,
    deviceHub: false,
    phonePage: "list",
    isPhone: true,
  };
  assert.equal(resolveAndroidBackAction({ ...base, hasPairEntry: true, hasMenu: true }), "close-pair");
  assert.equal(resolveAndroidBackAction({ ...base, hasMenu: true, hasSheet: true }), "close-menu");
  assert.equal(resolveAndroidBackAction({ ...base, hasSheet: true, hasDialog: true }), "close-sheet");
  assert.equal(resolveAndroidBackAction({ ...base, hasDialog: true, paletteOpen: true }), "close-dialog");
  assert.equal(resolveAndroidBackAction({ ...base, paletteOpen: true, hasSearch: true }), "close-palette");
  assert.equal(resolveAndroidBackAction({ ...base, hasSearch: true, view: "settings" }), "close-search");
  assert.equal(resolveAndroidBackAction({ ...base, view: "settings", hasPane: true }), "close-settings");
  assert.equal(resolveAndroidBackAction({ ...base, view: "inbox", phonePage: "chat" }), "close-subview");
  assert.equal(resolveAndroidBackAction({ ...base, hasPane: true, phonePage: "chat" }), "close-pane");
  assert.equal(resolveAndroidBackAction({ ...base, phonePage: "chat" }), "back-to-list");
  assert.equal(resolveAndroidBackAction(base), "exit");
});

test("Capacitor Android config, manifest, MainActivity, and PWA assets meet security & Android 15 requirements", () => {
  const capCfg = fs.readFileSync(path.join(ROOT, "ui", "capacitor.config.ts"), "utf8");
  assert.match(capCfg, /appId:\s*"com\.piremote\.app"/);
  assert.match(capCfg, /webDir:\s*"\.\.\/web"/);
  assert.match(capCfg, /androidScheme:\s*"http"/);
  assert.match(capCfg, /allowMixedContent:\s*true/);

  const manifest = fs.readFileSync(path.join(ROOT, "android", "app", "src", "main", "AndroidManifest.xml"), "utf8");
  assert.match(manifest, /android:usesCleartextTraffic="true"/);
  assert.match(manifest, /android:windowSoftInputMode="adjustResize"/);
  assert.match(manifest, /android:scheme="pi-remote"/);
  assert.match(manifest, /android\.permission\.INTERNET/);
  assert.match(manifest, /android\.permission\.CAMERA/);
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/);

  const mainAct = fs.readFileSync(
    path.join(ROOT, "android", "app", "src", "main", "java", "com", "piremote", "app", "MainActivity.java"),
    "utf8",
  );
  assert.match(mainAct, /WindowInsetsCompat\.Type\.systemBars\(\)\s*\|\s*WindowInsetsCompat\.Type\.ime\(\)/);
  assert.match(mainAct, /MIXED_CONTENT_ALWAYS_ALLOW/);

  // PWA manifest & PNG icons exist with valid PNG headers
  const pwa = JSON.parse(fs.readFileSync(path.join(ROOT, "ui", "public", "manifest.webmanifest"), "utf8"));
  assert.equal(pwa.name, "Pi-Remote");
  assert.equal(pwa.display, "standalone");
  const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  for (const rel of [
    "ui/public/icon-192.png",
    "ui/public/icon-512.png",
    "android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png",
    "android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_foreground.png",
  ]) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    assert.ok(buf.subarray(0, 8).equals(PNG_SIG), `${rel} must be a valid PNG`);
  }
});
