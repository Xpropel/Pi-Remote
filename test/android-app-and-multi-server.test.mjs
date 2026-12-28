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
  relayHttpBaseFromUrl,
  removeServerProfile,
  resolveRelayDisplayHost,
  resolveRelayWsUrl,
  saveServerProfile,
  writeActiveRelayUrl,
} from "../ui/src/relay/relayEndpoint.ts";
import { liveDetailTarget, liveStatusOnly } from "../ui/src/pi/model/livePrivacy.ts";
import { fetchRelayHealthVersion } from "../ui/src/pi/settings/pages/aboutData.ts";
import { resolveAndroidBackAction } from "../ui/src/platform/android.ts";
import {
  deriveLiveUpdatePayload,
  extractLatestLiveSnippet,
  formatContextRing,
  readAndroidLiveUpdateEnabled,
  sanitizeCardText,
  sanitizeEnglishLiveText,
  selectThreeTaskNodes,
  writeAndroidLiveUpdateEnabled,
} from "../ui/src/platform/liveActivity.ts";
import {
  compactThinkingLabel,
  resolveProviderBrand,
  SUPPORTED_PROVIDER_BRANDS,
} from "../ui/src/components/pi/composer/providerBrand.ts";
import { planQrScanPasses } from "../ui/src/components/pi/shell/qrImageDecode.ts";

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

  saveServerProfile({ url: "http://192.168.1.5:7002", name: "Home Mac", token: "tok_a" }, store);
  saveServerProfile({ url: "https://relay.example.com", name: "Cloud Server", token: "tok_b" }, store);
  // Updating same canonical URL deduplicates and preserves/updates fields
  saveServerProfile({ url: "ws://192.168.1.5:7002/", name: "Living Room Mac" }, store);

  const list = loadSavedServers(store);
  assert.equal(list.length, 2);
  const home = list.find((s) => s.host === "192.168.1.5:7002");
  assert.ok(home);
  assert.equal(home.name, "Living Room Mac");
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

test("relayHttpBaseFromUrl and fetchRelayHealthVersion probe the remote relay origin on Android", async () => {
  assert.equal(relayHttpBaseFromUrl("ws://203.0.113.10:7002/"), "http://203.0.113.10:7002");
  assert.equal(relayHttpBaseFromUrl("wss://relay.example.com/sub/"), "https://relay.example.com/sub");
  assert.equal(relayHttpBaseFromUrl(""), "");
  assert.equal(relayHttpBaseFromUrl("javascript:alert(1)"), "");

  let fetchedUrl = "";
  const info = await fetchRelayHealthVersion(async (url) => {
    fetchedUrl = String(url);
    return { ok: true, json: async () => ({ ok: true, version: "2.2.0", proto: 5 }) };
  }, "http://203.0.113.10:7002");
  assert.equal(fetchedUrl, "http://203.0.113.10:7002/healthz");
  assert.deepEqual(info, { version: "2.2.0", proto: 5 });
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
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /android:windowSoftInputMode="adjustResize"/);
  assert.match(manifest, /android:scheme="pi-remote"/);
  assert.match(manifest, /android\.permission\.INTERNET/);
  assert.match(manifest, /android\.permission\.CAMERA/);
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/);

  const mainAct = fs.readFileSync(
    path.join(ROOT, "android", "app", "src", "main", "java", "com", "piremote", "app", "MainActivity.java"),
    "utf8",
  );
  assert.match(mainAct, /WindowInsetsCompat\.Type\.systemBars\(\)/);
  assert.match(mainAct, /WindowInsetsCompat\.Type\.ime\(\)/);
  assert.match(mainAct, /windowInsets\.isVisible\(WindowInsetsCompat\.Type\.ime\(\)\)/);
  assert.match(mainAct, /public void onResume\(\)/);
  assert.match(mainAct, /public void onStop\(\)/);
  assert.match(mainAct, /public void onWindowFocusChanged\(boolean hasFocus\)/);
  assert.match(mainAct, /resetContentChildHeight/);
  assert.match(mainAct, /MIXED_CONTENT_ALWAYS_ALLOW/);

  const mobileVp = fs.readFileSync(
    path.join(ROOT, "ui", "src", "mobile", "useMobileViewport.ts"),
    "utf8",
  );
  assert.match(mobileVp, /visibilitychange/);
  assert.match(mobileVp, /!isTextInput\(document\.activeElement\)/);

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

test("live updates default to fixed status and numbers even when every rich field contains private data", () => {
  const secret = "Private content";
  const phases = {
    working: "Working", thinking: "Thinking", running: "Running", asking: "Asking",
    waiting: "Confirm", done: "Worked", error: "Failed",
  };
  for (const [phase, chip] of Object.entries(phases)) {
    const card = liveStatusOnly({
      phase, chip: secret, title: secret, detail: secret, roomId: secret, sessionTitle: secret,
      modelProvider: secret, modelId: secret, activeTask: secret, liveActivityText: secret,
      taskLines: [secret], unknown: secret, contextPercent: 12,
      progress: 75, taskCompleted: 3, taskTotal: 4, startedAt: 8000,
    });
    assert.equal(card.phase, phase);
    assert.equal(card.chip, chip);
    assert.equal(card.taskCompleted, 3);
    assert.equal(card.taskTotal, 4);
    assert.equal(card.progress, 75);
    assert.equal(card.startedAt, 8000);
    assert.ok(card.detail.length);
    assert.equal(JSON.stringify(card).includes(secret), false);
    assert.ok(!("contextPercent" in card));
  }
  assert.deepEqual(liveStatusOnly({ phase: secret }), { phase: "idle" });
  assert.deepEqual(liveStatusOnly({ phase: "idle", roomId: secret }), { phase: "idle" });
  assert.deepEqual(liveStatusOnly({ phase: "thinking", progress: 101, taskCompleted: 1000, taskTotal: 1, startedAt: -1 }),
    liveStatusOnly({ phase: "thinking" }));
  assert.equal(readAndroidLiveUpdateEnabled(null), false);
  assert.equal(readAndroidLiveUpdateEnabled({ getItem() { throw Error("blocked"); } }), false);
  assert.equal(readAndroidLiveUpdateEnabled({ getItem: () => "not a preference" }), false);
  assert.equal(writeAndroidLiveUpdateEnabled(false, { getItem: () => "1", setItem() {} }), false);
});

test("native details require a verified current plaintext computer and room. A change retires the previous target", () => {
  const revision = "a".repeat(32);
  const device = { id: "pc", accountId: "person", sessionAccess: "all", accessRevision: revision, auth: "token", requiresSealedContent: false };
  const room = { id: "chat", accountId: "person", deviceId: "pc", accessRevision: revision, enc: false, online: true };
  const view = {
    authed: true, online: true, selectedDevice: device, selectedDeviceId: device.id, roomId: room.id,
    rooms: [room], sidebarOwner: { accountId: "person" },
  };
  const target = liveDetailTarget(view);
  assert.ok(target);
  for (const patch of [{ authed: false }, { online: false }, { roomCryptoStatus: "ready" }, { lazySession: {} },
    { selectedDeviceId: "other" }, { sidebarOwner: { accountId: "other" } }]) {
    assert.equal(liveDetailTarget({ ...view, ...patch }), null);
  }
  for (const change of [{ auth: "key" }, { requiresSealedContent: true }, { requiresSealedContent: undefined },
    { accessRevision: undefined }, { accountId: "other" }]) {
    assert.equal(liveDetailTarget({ ...view, selectedDevice: { ...device, ...change } }), null);
  }
  for (const change of [{ online: false }, { enc: true }, { enc: undefined }, { previewOnly: true },
    { requiresSealedContent: true }, { firstMessageEnc: {} }, { accessRevision: "b".repeat(32) },
    { deviceId: "other" }, { accountId: "other" }, { accountId: undefined }]) {
    assert.equal(liveDetailTarget({ ...view, rooms: [{ ...room, ...change }] }), null);
  }
  assert.notEqual(liveDetailTarget({ ...view, rooms: [{ ...room, hostRevision: "1".repeat(16) }] }), target);
  assert.notEqual(liveDetailTarget({ ...view, rooms: [{ ...room, clearedAt: 10 }] }), target);
});

test("Android 16 Live Updates / Fluid Cloud produces 4-state English capsules, 3-node task cards, live thinking context, and API 36 native service", () => {
  const HAS_CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
  const assertEnglishChip = (payload) => {
    assert.ok(payload.chip, "Payload must include a capsule chip");
    assert.equal(HAS_CJK.test(payload.chip), false, `Chip must be strictly English: ${payload.chip}`);
    assert.equal(payload.chip.endsWith("."), false, `Chip must not have trailing dots: ${payload.chip}`);
  };
  const assertAllEnglish = (payload) => {
    for (const field of [payload.chip, payload.title, payload.detail]) {
      if (field) assert.equal(HAS_CJK.test(field), false, `Must contain zero CJK chars: ${field}`);
    }
  };

  assert.equal(sanitizeEnglishLiveText("\u6b63\u5728\u601d\u8003 bash \u5de5\u5177", "Thinking"), "bash");
  assert.equal(sanitizeEnglishLiveText("\u7eaf\u4e2d\u6587\u6807\u9898", "Worked"), "Worked");
  assert.equal(sanitizeCardText("  `npm test` **done** \n ", "Fallback"), "npm test done");
  assert.equal(extractLatestLiveSnippet("Line one\n- **Second line**"), "Second line");

  // Default enabled preference store
  const store = memStorage();
  assert.equal(readAndroidLiveUpdateEnabled(store), true);
  writeAndroidLiveUpdateEnabled(false, store);
  assert.equal(readAndroidLiveUpdateEnabled(store), false);

  // 1. Working (model busy, NOT thinking, NOT running a script)
  const working = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    activity: "Generating",
    runningToolName: "",
    liveThinkingActive: false,
    dialogsCount: 0,
    hasUiPrompt: false,
    // Even if room.lastEvent still holds a stale tool_execution_start, explicit runningToolName: "" wins!
    rooms: [{ id: "room-1", online: true, busy: true, lastEvent: { type: "tool_execution_start", toolName: "bash" } }],
  });
  assert.equal(working.payload.phase, "working");
  assert.equal(working.payload.chip, "Working");
  assert.equal(working.payload.title, "Working");
  assert.equal(working.payload.detail, "Generating response");
  assertAllEnglish(working.payload);

  const compactingWorking = deriveLiveUpdatePayload({
    authed: true,
    roomId: "",
    busy: true,
    activity: "Compacting context",
    runningToolName: "",
    dialogsCount: 0,
    hasUiPrompt: false,
    rooms: [],
  });
  assert.equal(compactingWorking.payload.phase, "working");
  assert.equal(compactingWorking.payload.chip, "Working");
  assert.equal(compactingWorking.payload.detail, "Compacting context");
  assertAllEnglish(compactingWorking.payload);

  // 2. Thinking (model actively reasoning inside thinking block) -> shows live thinking excerpt when no task list
  const thinkingLive = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    activity: "Thinking",
    runningToolName: "",
    liveThinkingActive: true,
    liveThinkingText: "Step 1: check insets\nStep 2: verify ColorOS 17 card slots",
    dialogsCount: 0,
    hasUiPrompt: false,
    rooms: [{ id: "room-1", online: true, busy: true }],
  });
  assert.equal(thinkingLive.payload.phase, "thinking");
  assert.equal(thinkingLive.payload.chip, "Thinking");
  assert.equal(thinkingLive.payload.title, "Thinking");
  assert.equal(thinkingLive.payload.detail, "Step 2: verify ColorOS 17 card slots");
  assertEnglishChip(thinkingLive.payload);

  // 3. Running (waiting for script / tool execution)
  const runningBash = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    runningToolName: "bash",
    runningToolCommand: "npm run build:android",
    liveThinkingActive: true,
    dialogsCount: 0,
    hasUiPrompt: false,
    rooms: [{ id: "room-1", online: true, busy: true }],
  });
  assert.equal(runningBash.payload.phase, "running");
  assert.equal(runningBash.payload.chip, "Running");
  assert.equal(runningBash.payload.detail, "bash · npm run build:android");
  assertAllEnglish(runningBash.payload);

  // Room-summary fallback when runningToolName is omitted
  const runningFromSummary = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    dialogsCount: 0,
    hasUiPrompt: false,
    rooms: [{ id: "room-1", online: true, busy: true, lastEvent: { type: "tool_start", toolName: "bash" } }],
  });
  assert.equal(runningFromSummary.payload.phase, "running");
  assert.equal(runningFromSummary.payload.chip, "Running");
  assert.equal(runningFromSummary.payload.detail, "Running bash");
  assertAllEnglish(runningFromSummary.payload);

  const runningChineseTool = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    dialogsCount: 0,
    hasUiPrompt: false,
    rooms: [{ id: "room-1", online: true, busy: true, lastEvent: { type: "tool_start", toolName: "\u4e2d\u6587\u5de5\u5177" } }],
  });
  assert.equal(runningChineseTool.payload.phase, "running");
  assert.equal(runningChineseTool.payload.chip, "Running");
  assert.equal(runningChineseTool.payload.detail, "Running script");
  assertAllEnglish(runningChineseTool.payload);

  // 4. 3-Node Task List Selection (Done / Active / Upcoming) + Task Overlay on expanded card
  const midTasks = selectThreeTaskNodes([
    { id: "1", content: "Read MainActivity.java", status: "completed" },
    { id: "2", content: "Fix IME bottom void", status: "completed" },
    { id: "3", content: "Update Fluid Cloud card", activeForm: "Updating Fluid Cloud card", status: "in_progress" },
    { id: "4", content: "Build debug APK", status: "pending" },
    { id: "5", content: "Verify on OnePlus", status: "pending" },
  ]);
  assert.ok(midTasks);
  assert.deepEqual(midTasks.lines, [
    "✓ Fix IME bottom void",
    "▸ Updating Fluid Cloud card",
    "○ Build debug APK",
  ]);
  assert.equal(midTasks.completed, 2);
  assert.equal(midTasks.total, 5);
  assert.equal(midTasks.allComplete, false);
  assert.ok(midTasks.progress > 40 && midTasks.progress < 60);

  const preview = selectThreeTaskNodes([
    { id: "159", content: "Saved", status: "completed" },
    { id: "160", content: "Syncing", status: "in_progress" },
  ], { total: 160, completed: 159 });
  assert.deepEqual([preview.completed, preview.total, preview.allComplete], [159, 160, false]);
  assert.ok(preview.lines.includes("▸ Syncing"));
  assert.ok(preview.progress >= 95 && preview.progress < 100);

  // Start of task list (0 completed -> active + next 2 pending)
  const startTasks = selectThreeTaskNodes([
    { id: "1", content: "Inspect logs", status: "in_progress" },
    { id: "2", content: "Patch service", status: "pending" },
    { id: "3", content: "Run tests", status: "pending" },
  ]);
  assert.deepEqual(startTasks?.lines, ["▸ Inspect logs", "○ Patch service", "○ Run tests"]);

  // All tasks completed
  const allDoneTasks = selectThreeTaskNodes([
    { id: "1", content: "Inspect logs", status: "completed" },
    { id: "2", content: "Patch service", status: "completed" },
    { id: "3", content: "Run tests", status: "completed" },
  ]);
  assert.equal(allDoneTasks?.progress, 100);
  assert.equal(allDoneTasks?.allComplete, true);
  assert.deepEqual(allDoneTasks?.lines, ["✓ Inspect logs", "✓ Patch service", "✓ Run tests"]);

  const withTasks = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    sessionTitle: "Say hello in one short sentence",
    modelProvider: "deepseek",
    modelId: "deepseek-v4.1-flash-1017",
    contextPercent: 0.24,
    runningToolName: "",
    liveThinkingActive: true,
    liveThinkingText: "Evaluating ColorOS 17 card slots",
    taskList: [
      { id: "1", content: "Fix IME bottom void", status: "completed" },
      { id: "2", content: "Update Fluid Cloud card", status: "in_progress" },
      { id: "3", content: "Verify on OnePlus", status: "pending" },
    ],
    dialogsCount: 0,
    hasUiPrompt: false,
    rooms: [{ id: "room-1", online: true, busy: true }],
  });
  assert.equal(withTasks.payload.phase, "thinking");
  assert.equal(withTasks.payload.chip, "Thinking");
  assert.equal(withTasks.payload.sessionTitle, "Say hello in one short sentence");
  assert.equal(withTasks.payload.modelProvider, "deepseek");
  assert.equal(withTasks.payload.modelId, "deepseek-v4.1-flash-1017");
  assert.equal(withTasks.payload.contextPercent, 24);
  assert.equal(withTasks.payload.activeTask, "▸ Update Fluid Cloud card");
  assert.equal(withTasks.payload.liveActivityText, "Evaluating ColorOS 17 card slots");
  assert.equal(withTasks.payload.title, "Thinking · 1/3");
  assert.deepEqual(withTasks.payload.taskLines, [
    "✓ Fix IME bottom void",
    "▸ Update Fluid Cloud card",
    "○ Verify on OnePlus",
  ]);
  assert.equal(withTasks.payload.taskCompleted, 1);
  assert.equal(withTasks.payload.taskTotal, 3);
  assert.equal(formatContextRing(0.24), "◔ 24%");
  assert.equal(formatContextRing(0.55), "◑ 55%");
  assert.equal(formatContextRing(0.8), "◕ 80%");
  assert.equal(formatContextRing(0.95), "● 95%");
  assert.equal(resolveProviderBrand("custom", "deepseek-v4.1-flash-1017"), "deepseek");
  assert.equal(resolveProviderBrand("anthropic", "claude-sonnet-4-5"), "anthropic");
  assert.equal(resolveProviderBrand("", "glm-5.3"), "zhipu");
  assert.equal(resolveProviderBrand("", "qwen4-max"), "qwen");
  assert.equal(compactThinkingLabel("medium"), "Med");
  assert.equal(compactThinkingLabel("xhigh"), "Max");

  // Waiting for confirmation outranks active states (legacy count-only fallback stays Confirm)
  const waiting = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    runningToolName: "bash",
    dialogsCount: 1,
    hasUiPrompt: false,
    rooms: [{ id: "room-1", online: true, busy: true }],
  });
  assert.equal(waiting.payload.phase, "waiting");
  assert.equal(waiting.payload.chip, "Confirm");
  assertAllEnglish(waiting.payload);

  // Explicit tool approval gate stays Confirm ("waiting")
  const approvalGate = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    dialogsCount: 1,
    hasUiPrompt: false,
    dialogs: [
      {
        dialogId: "dlg-gate",
        kind: "select",
        title: "Allow bash? rm -rf dist",
        options: ["Allow once", "Allow for this session", "Deny"],
      },
    ],
    rooms: [{ id: "room-1", online: true, busy: true }],
  });
  assert.equal(approvalGate.payload.phase, "waiting");
  assert.equal(approvalGate.payload.chip, "Confirm");

  // 4b. Asking: model asking user a question (ask_user select / input / multiselect / background room)
  const askingSelect = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    dialogsCount: 1,
    hasUiPrompt: false,
    dialogs: [
      {
        dialogId: "dlg-ask-1",
        kind: "select",
        title: "Which auth method do you prefer?",
        options: ["JWT Token", "Session Cookie"],
      },
    ],
    rooms: [{ id: "room-1", online: true, busy: true }],
  });
  assert.equal(askingSelect.payload.phase, "asking");
  assert.equal(askingSelect.payload.chip, "Asking");
  assert.equal(askingSelect.payload.title, "Question for you");
  assert.equal(askingSelect.payload.detail, "Which auth method do you prefer?");
  assert.equal(askingSelect.payload.liveActivityText, "Which auth method do you prefer?");
  assertEnglishChip(askingSelect.payload);

  const askingInput = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    dialogsCount: 1,
    hasUiPrompt: false,
    dialogs: [{ dialogId: "dlg-ask-2", kind: "input", title: "Enter target environment name" }],
    rooms: [{ id: "room-1", online: true, busy: true }],
  });
  assert.equal(askingInput.payload.phase, "asking");
  assert.equal(askingInput.payload.chip, "Asking");
  assert.equal(askingInput.payload.detail, "Enter target environment name");

  // Message-only question fallback (when title is blank)
  const askingMessageFallback = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    dialogsCount: 1,
    hasUiPrompt: false,
    dialogs: [{ dialogId: "dlg-ask-msg", kind: "editor", title: "", message: "Paste release notes summary" }],
    rooms: [{ id: "room-1", online: true, busy: true }],
  });
  assert.equal(askingMessageFallback.payload.phase, "asking");
  assert.equal(askingMessageFallback.payload.chip, "Asking");
  assert.equal(askingMessageFallback.payload.detail, "Paste release notes summary");

  const askingTool = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: true,
    runningToolName: "ask_user",
    runningToolCommand: "Choose release channel",
    dialogsCount: 0,
    hasUiPrompt: false,
    rooms: [{ id: "room-1", online: true, busy: true }],
  });
  assert.equal(askingTool.payload.phase, "asking");
  assert.equal(askingTool.payload.chip, "Asking");
  assert.equal(askingTool.payload.detail, "Choose release channel");

  const askingBgRoom = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-other",
    busy: false,
    dialogsCount: 0,
    hasUiPrompt: false,
    rooms: [
      { id: "room-other", online: true, busy: false },
      {
        id: "room-bg",
        online: true,
        busy: true,
        waiting: [{ dialogId: "dlg-bg", kind: "multiselect", title: "Select platforms to release" }],
      },
    ],
  });
  assert.equal(askingBgRoom.payload.phase, "asking");
  assert.equal(askingBgRoom.payload.chip, "Asking");
  assert.equal(askingBgRoom.payload.roomId, "room-bg");
  assert.equal(askingBgRoom.payload.detail, "Select platforms to release");

  // 5. Completed turn emits Worked once and deduplicates on replay
  const done = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: false,
    dialogsCount: 0,
    hasUiPrompt: false,
    rooms: [{ id: "room-1", online: true, busy: false }],
    turnEnd: { seq: 5, at: 1700000000000, roomId: "room-1", error: false },
  });
  assert.equal(done.payload.phase, "done");
  assert.equal(done.payload.chip, "Worked");
  assert.equal(done.payload.title, "Worked");
  assertAllEnglish(done.payload);

  const replayed = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: false,
    dialogsCount: 0,
    hasUiPrompt: false,
    rooms: [{ id: "room-1", online: true, busy: false }],
    turnEnd: { seq: 5, at: 1700000000000, roomId: "room-1", error: false },
    lastAnnouncedTurnKey: done.turnKey,
  });
  assert.equal(replayed.payload.phase, "idle");

  // Error turn
  const failed = deriveLiveUpdatePayload({
    authed: true,
    roomId: "room-1",
    busy: false,
    dialogsCount: 0,
    hasUiPrompt: false,
    rooms: [],
    turnEnd: { seq: 6, at: 1700000001000, roomId: "room-1", error: true },
  });
  assert.equal(failed.payload.phase, "error");
  assert.equal(failed.payload.chip, "Failed");
  assertAllEnglish(failed.payload);

  // Android 16 (API 36) manifest, gradle, service & Capacitor plugin wiring
  const varsGradle = fs.readFileSync(path.join(ROOT, "android", "variables.gradle"), "utf8");
  assert.match(varsGradle, /compileSdkVersion\s*=\s*36/);
  assert.match(varsGradle, /targetSdkVersion\s*=\s*36/);

  const manifest = fs.readFileSync(path.join(ROOT, "android", "app", "src", "main", "AndroidManifest.xml"), "utf8");
  assert.match(manifest, /android\.permission\.POST_PROMOTED_NOTIFICATIONS/);
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_DATA_SYNC/);
  assert.match(manifest, /android\.permission\.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS/);
  assert.match(manifest, /android:name="\.LiveUpdateService"/);

  const serviceJava = fs.readFileSync(
    path.join(ROOT, "android", "app", "src", "main", "java", "com", "piremote", "app", "LiveUpdateService.java"),
    "utf8",
  );
  assert.match(serviceJava, /setShortCriticalText/);
  assert.match(serviceJava, /android\.requestPromotedOngoing/);
  assert.match(serviceJava, /ProgressStyle/);
  assert.match(serviceJava, /setProgressIndeterminate\(true\)/);
  assert.match(serviceJava, /R\.drawable\.ic_stat_pi_word/);
  assert.match(serviceJava, /"Working"/);
  assert.match(serviceJava, /"Thinking"/);
  assert.match(serviceJava, /"Running"/);
  assert.match(serviceJava, /"Asking"/);
  assert.match(serviceJava, /"Question for you"/);
  assert.match(serviceJava, /"Reply needed"/);
  assert.match(serviceJava, /demoAskingRunnable/);
  assert.match(serviceJava, /"Worked"/);
  assert.match(serviceJava, /#8B5CF6/);
  assert.match(serviceJava, /EXTRA_SESSION_TITLE/);
  const logCalls = serviceJava.match(/Log\.[vdiew]\([^;]+;/g) ?? [];
  assert.doesNotMatch(logCalls.join("\n"), /sessionTitle|titleBase|modelId|taskCompleted|taskTotal|detailText|taskLines|liveActivityText|currentChipText/);
  assert.match(serviceJava, /EXTRA_MODEL_ID/);
  assert.match(serviceJava, /EXTRA_CONTEXT_PERCENT/);
  assert.match(serviceJava, /EXTRA_ACTIVE_TASK/);
  assert.match(serviceJava, /EXTRA_LIVE_ACTIVITY/);
  assert.match(serviceJava, /EXTRA_TASK_LINES/);
  assert.match(serviceJava, /ProviderBrandBitmap\.iconFor/);
  assert.equal(/tickRunnable/.test(serviceJava), false, "LiveUpdateService must not rapidly re-post notifications");
  assert.equal(HAS_CJK.test(serviceJava), false, "LiveUpdateService.java must contain zero Chinese characters");

  const turnParts = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "conversation", "PiTurnParts.tsx"),
    "utf8",
  );
  assert.equal(/\bgap-8\b/.test(turnParts), false, "Phone reply action icons must not use wide 32px gap-8");
  assert.match(turnParts, /phone\s*\?\s*"gap-1(?:\.5)?"\s*:\s*"gap-1"/, "Phone reply action icons must use tight gap-1 or gap-1.5");

  const transcriptContainer = fs.readFileSync(
    path.join(ROOT, "ui", "src", "pi", "containers", "TranscriptContainer.tsx"),
    "utf8",
  );
  assert.match(transcriptContainer, /foldLong=\{false\}/, "Assistant replies must never be hidden behind fold chevrons");

  const followUpComposer = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "composer", "PiFollowUpComposer.tsx"),
    "utf8",
  );
  assert.equal(/pi-composer-thinking/.test(followUpComposer), false, "Phone composer must not render a separate thinking pill");
  assert.match(followUpComposer, /<ProviderIcon\b/, "Phone composer must render official ProviderIcon");

  const providerIconTsx = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "composer", "ProviderIcon.tsx"),
    "utf8",
  );
  assert.match(providerIconTsx, /@lobehub\/icons-static-svg/, "ProviderIcon must use official SVG brand paths");
  assert.match(providerIconTsx, /#4D6BFE/, "DeepSeek official cobalt brand color");
  assert.match(providerIconTsx, /#D97757/, "Claude official terracotta brand color");

  const providerBitmapJava = fs.readFileSync(
    path.join(ROOT, "android", "app", "src", "main", "java", "com", "piremote", "app", "ProviderBrandBitmap.java"),
    "utf8",
  );
  assert.match(providerBitmapJava, /PathParser\.createPathFromPathData/, "Android brand badge must parse official SVG paths");
  assert.ok(SUPPORTED_PROVIDER_BRANDS.length >= 40, "Must support 40+ mainstream AI provider brands");
  for (const brand of SUPPORTED_PROVIDER_BRANDS) {
    assert.ok(
      providerIconTsx.includes(`case "${brand}":`),
      `ProviderIcon.tsx missing official SVG case for "${brand}"`,
    );
    assert.ok(
      providerBitmapJava.includes(`case "${brand}":`),
      `ProviderBrandBitmap.java missing official SVG case for "${brand}"`,
    );
  }

  // Two-stage brand resolution: creator wins over aggregator, gateway fallback works cleanly
  const brandCases = [
    ["openai", "gpt-5.4", "openai"],
    ["custom", "chatgpt-4o-latest", "openai"],
    ["custom", "o4-mini", "openai"],
    ["google", "gemini-2.5-pro", "google"],
    ["anthropic", "claude-opus-4-6", "anthropic"],
    ["stepfun", "step-3.5-flash", "stepfun"],
    ["kimi-coding", "kimi-k2.5", "moonshot"],
    ["minimax-cn", "MiniMax-M2.5", "minimax"],
    ["volcengine", "doubao-seed-1-6", "doubao"],
    ["xai", "grok-4", "xai"],
    ["mistral", "codestral-latest", "mistral"],
    ["baidu", "ernie-4.5-turbo", "baidu"],
    ["tencent", "hunyuan-t1", "hunyuan"],
    ["01-ai", "yi-lightning", "yi"],
    ["baichuan", "Baichuan4-Turbo", "baichuan"],
    ["iflytek", "spark-4.0-ultra", "spark"],
    ["xiaomi", "mimo-v2-flash", "xiaomi"],
    ["meituan", "longcat-flash-chat", "longcat"],
    ["internlm", "internlm3-8b-instruct", "internlm"],
    ["sensenova", "SenseNova-V6-Pro", "sensenova"],
    ["cohere", "command-a-03-2025", "cohere"],
    ["perplexity", "sonar-pro", "perplexity"],
    ["nvidia", "nemotron-ultra-253b", "nvidia"],
    ["microsoft", "phi-4-reasoning", "microsoft"],
    ["bedrock", "amazon.nova-pro-v1:0", "amazon"],
    // Aggregator -> underlying creator priority
    ["openrouter", "anthropic/claude-sonnet-4", "anthropic"],
    ["siliconflow", "deepseek-ai/DeepSeek-R1", "deepseek"],
    ["azure", "gpt-4.1", "openai"],
    ["bedrock", "us.anthropic.claude-3-7-sonnet", "anthropic"],
    ["groq", "llama-3.3-70b-versatile", "meta"],
    ["ollama", "qwen3:32b", "qwen"],
    // Gateway / runtime fallbacks (and groq != grok, ollama != llama)
    ["openrouter", "custom-router-model", "openrouter"],
    ["siliconflow", "custom-model", "siliconcloud"],
    ["groq", "custom-fast-model", "groq"],
    ["ollama", "my-local-model", "ollama"],
    ["github-copilot", "custom-copilot", "github"],
    ["azure", "my-deployment", "azure"],
    ["huggingface", "custom-hf", "huggingface"],
    ["together", "custom-together", "together"],
    ["fireworks", "custom-fw", "fireworks"],
    ["cloudflare", "custom-cf", "cloudflare"],
    ["cerebras", "custom-cb", "cerebras"],
    ["modelscope", "custom-ms", "modelscope"],
    ["vllm", "local-served", "vllm"],
    ["lm-studio", "local-gguf", "lmstudio"],
    ["deepinfra", "custom-di", "deepinfra"],
    ["vercel", "gateway-model", "vercel"],
  ];
  for (const [prov, mod, expected] of brandCases) {
    assert.equal(resolveProviderBrand(prov, mod), expected, `resolveProviderBrand(${prov}, ${mod})`);
  }

  const composerDockTsx = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "composer", "PiComposerDock.tsx"),
    "utf8",
  );
  assert.match(composerDockTsx, /Not loaded; will load when you send the first message/, "Phone composer dock must suppress lazy-load status note");

  const statusRowTsx = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "composer", "PiComposerStatusRow.tsx"),
    "utf8",
  );
  assert.match(statusRowTsx, /if \(phone && !isStatic && !hasVisibleContent\) return null/, "Empty phone status row must collapse to null");

  const modelMenuTsx = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "composer", "PiModelMenu.tsx"),
    "utf8",
  );
  assert.match(modelMenuTsx, /<ProviderIcon\b/, "Phone model sheet rows must display official provider icons");

  const wordXml = path.join(ROOT, "android", "app", "src", "main", "res", "drawable", "ic_stat_pi_word.xml");
  assert.equal(fs.existsSync(wordXml), true, "Missing static Pi wordmark drawable");

  const phoneAppTsx = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "PhoneApp.tsx"), "utf8");
  assert.match(phoneAppTsx, /!(?:isAndroidNative|isNativeApp)\(\)\s*\?\s*\(\s*<PiLiveCapsule/);

  const mainAct = fs.readFileSync(
    path.join(ROOT, "android", "app", "src", "main", "java", "com", "piremote", "app", "MainActivity.java"),
    "utf8",
  );
  assert.match(mainAct, /registerPlugin\(PiLiveUpdatePlugin\.class\)/);
  assert.match(mainAct, /registerPlugin\(PiFileSaverPlugin\.class\)/);

  const fileSaverJava = fs.readFileSync(
    path.join(ROOT, "android", "app", "src", "main", "java", "com", "piremote", "app", "PiFileSaverPlugin.java"),
    "utf8",
  );
  assert.match(fileSaverJava, /MediaStore\.Downloads\.EXTERNAL_CONTENT_URI/);
  assert.match(fileSaverJava, /sanitizeFilename/);

  const paneContainer = fs.readFileSync(
    path.join(ROOT, "ui", "src", "pi", "containers", "PaneContainer.tsx"),
    "utf8",
  );
  const downloader = fs.readFileSync(path.join(ROOT, "ui", "src", "platform", "download.ts"), "utf8");
  const action = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "useDownload.ts"), "utf8");
  assert.match(paneContainer, /useDownload\(preview\?\.input/);
  assert.match(action, /await saveDownload\(input\)/);
  assert.match(downloader, /if \(isAndroidNative\(\)\)[\s\S]*?await nativeSaveFile\(input\)/);
  assert.match(paneContainer, /file\.status === "loading"/);

  // QR scan choice sheet (camera vs album photo) + multi-pass quiet-zone decoder
  const squarePasses = planQrScanPasses(512, 512);
  assert.equal(squarePasses.length, 1);
  assert.equal(squarePasses[0].pad, 28);

  const phoneShotPasses = planQrScanPasses(1264, 2780);
  assert.equal(phoneShotPasses.length, 3, "Tall 2K phone screenshot must schedule full, downscaled, and center-crop passes");
  assert.ok(phoneShotPasses[2].sy > 0 && phoneShotPasses[2].sh < 2780);

  const qrModalSrc = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "shell", "PiQrScannerModal.tsx"),
    "utf8",
  );
  assert.match(qrModalSrc, /export function PiQrSourceSheet/);
  assert.match(qrModalSrc, /data-cw-id="pi-qr-source-camera"/);
  assert.match(qrModalSrc, /data-cw-id="pi-qr-source-album"/);
  assert.match(qrModalSrc, /data-cw-id="pi-qr-scanner-pick-photo"/);
  assert.match(qrModalSrc, /inversionAttempts:\s*"attemptBoth"/);

  const qrDecodeSrc = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "shell", "qrImageDecode.ts"),
    "utf8",
  );
  assert.match(qrDecodeSrc, /export async function decodeQrFromImageFile/);
  assert.match(qrDecodeSrc, /inversionAttempts/);
  assert.match(qrDecodeSrc, /#000000/);

  const loginContainerSrc = fs.readFileSync(
    path.join(ROOT, "ui", "src", "pi", "containers", "LoginContainer.tsx"),
    "utf8",
  );
  assert.match(loginContainerSrc, /<PiQrSourceSheet/);
  assert.match(loginContainerSrc, /data-cw-id="pi-qr-album-input"/);
  assert.match(loginContainerSrc, /decodeQrFromImageFile/);

  const piAppSrc = fs.readFileSync(
    path.join(ROOT, "ui", "src", "pi", "PersonalRelay.tsx"),
    "utf8",
  );
  assert.match(piAppSrc, /pi-qr-scanner-close/);
  assert.match(piAppSrc, /pi-qr-source-cancel/);
  assert.match(piAppSrc, /pi-model-sheet-back/);
  assert.match(piAppSrc, /\.sm-ops-back/);
  assert.match(piAppSrc, /data-pi-hub-qr-panel/);
});

test("Android native v2.3 optimizations: PiSpeech voice input, PiHaptics linear-motor ticks, adaptive canvas, and Fluid Cloud middle truncation", async () => {
  const manifest = fs.readFileSync(path.join(ROOT, "android", "app", "src", "main", "AndroidManifest.xml"), "utf8");
  assert.match(manifest, /android\.permission\.RECORD_AUDIO/);
  assert.match(manifest, /android\.permission\.VIBRATE/);
  assert.match(manifest, /android\.speech\.RecognitionService/);

  const mainAct = fs.readFileSync(
    path.join(ROOT, "android", "app", "src", "main", "java", "com", "piremote", "app", "MainActivity.java"),
    "utf8",
  );
  assert.match(mainAct, /registerPlugin\(PiSpeechPlugin\.class\)/);
  assert.match(mainAct, /registerPlugin\(PiHapticsPlugin\.class\)/);
  assert.match(mainAct, /applyAdaptiveCanvasBackground/);
  assert.match(mainAct, /#111111/);
  assert.match(mainAct, /#F5F6F8/);

  const speechJava = fs.readFileSync(
    path.join(ROOT, "android", "app", "src", "main", "java", "com", "piremote", "app", "PiSpeechPlugin.java"),
    "utf8",
  );
  assert.match(speechJava, /@CapacitorPlugin\([\s\S]*?name = "PiSpeech"/);
  assert.match(speechJava, /Manifest\.permission\.RECORD_AUDIO/);
  assert.match(speechJava, /SpeechRecognizer\.isRecognitionAvailable/);
  assert.doesNotMatch(speechJava, /\? "en-US" : rawLang\.trim\(\)/);
  assert.doesNotMatch(speechJava, /getString\("lang", "zh-CN"\)/);
  const resolveLangMatch = speechJava.match(
    /static String resolveLanguageTag\(@Nullable String rawLang\)\s*\{([\s\S]*?)\n    \}/,
  );
  assert.ok(resolveLangMatch, "PiSpeechPlugin.java must define resolveLanguageTag");
  const resolveLangBody = resolveLangMatch[1];
  assert.match(resolveLangBody, /String trimmed = rawLang\.trim\(\);/);
  assert.match(resolveLangBody, /if \(!trimmed\.isEmpty\(\)\)\s*\{\s*return trimmed;\s*\}/);
  assert.match(resolveLangBody, /return defaultLocaleTag\(\);/);

  const matchLocaleMatch = speechJava.match(
    /static String matchLocaleTag\(@Nullable Locale locale\)\s*\{([\s\S]*?)\n    \}/,
  );
  assert.ok(matchLocaleMatch, "PiSpeechPlugin.java must define matchLocaleTag");
  const matchLocaleBody = matchLocaleMatch[1];
  assert.match(matchLocaleBody, /lang\.toLowerCase\(Locale\.ROOT\)/);
  assert.match(matchLocaleBody, /c == '-' \|\| c == '_'/);
  assert.doesNotMatch(matchLocaleBody, /startsWith\(/, "matchLocaleTag must use exact primary subtag equality, not startsWith");
  for (const [code, tag] of [
    ["zh", "zh-CN"],
    ["ja", "ja-JP"],
    ["ko", "ko-KR"],
    ["es", "es-ES"],
    ["fr", "fr-FR"],
    ["en", "en-US"],
  ]) {
    assert.match(
      matchLocaleBody,
      new RegExp(`primary\\.equals\\("${code}"\\)\\)\\s*return\\s*"${tag}"`),
      `matchLocaleTag must map exact ${code} -> ${tag}`,
    );
  }
  assert.match(matchLocaleBody, /return null;\s*$/);

  const defaultLocaleMatch = speechJava.match(
    /static String defaultLocaleTag\(\)\s*\{([\s\S]*?)\n    \}/,
  );
  assert.ok(defaultLocaleMatch, "PiSpeechPlugin.java must define defaultLocaleTag");
  const defaultLocaleBody = defaultLocaleMatch[1];
  assert.match(defaultLocaleBody, /Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.N/);
  assert.match(defaultLocaleBody, /LocaleList\.getDefault\(\)/);
  assert.match(defaultLocaleBody, /matchLocaleTag\(list\.get\(i\)\)/);
  assert.match(defaultLocaleBody, /matchLocaleTag\(Locale\.getDefault\(\)\)/);
  assert.match(defaultLocaleBody, /return matched != null \? matched : "en-US";\s*$/);

  for (const [label, pattern] of [
    ["start", /public void start\(PluginCall call\)[\s\S]*?String lang = resolveLanguageTag\(call\.getString\("lang"\)\);/],
    ["onMicPermissionResult", /private void onMicPermissionResult\(PluginCall call\)[\s\S]*?String lang = resolveLanguageTag\(call\.getString\("lang"\)\);/],
    ["beginRecognition", /private void beginRecognition\(@Nullable String rawLang, PluginCall call\)[\s\S]*?String locale = resolveLanguageTag\(rawLang\);/],
  ]) {
    assert.match(speechJava, pattern, `${label} must route lang through resolveLanguageTag(...)`);
  }
  assert.match(speechJava, /private void releaseAudioHardwareForToken\(int expectedToken\)/);
  assert.match(speechJava, /if \(recordToken != expectedToken\) return;/);
  assert.match(speechJava, /releaseAudioHardwareForToken\(stopToken\)/);
  assert.match(speechJava, /releaseAudioHardwareForToken\(autoStopToken\)/);
  assert.match(speechJava, /isOnDeviceRecognitionAvailable/);
  assert.match(speechJava, /notifyListeners\("result"/);
  assert.match(speechJava, /notifyListeners\("level"/);
  assert.match(speechJava, /notifyListeners\("error"/);
  assert.match(speechJava, /notifyListeners\("end"/);
  assert.match(speechJava, /handleOnDestroy/);

  const hapticsJava = fs.readFileSync(
    path.join(ROOT, "android", "app", "src", "main", "java", "com", "piremote", "app", "PiHapticsPlugin.java"),
    "utf8",
  );
  assert.match(hapticsJava, /@CapacitorPlugin\(name = "PiHaptics"\)/);
  assert.match(hapticsJava, /VibrationEffect\.EFFECT_TICK/);
  assert.match(hapticsJava, /VibrationEffect\.EFFECT_CLICK/);
  assert.match(hapticsJava, /VibrationEffect\.EFFECT_HEAVY_CLICK/);
  assert.match(hapticsJava, /VibrationEffect\.EFFECT_DOUBLE_CLICK/);
  assert.match(hapticsJava, /HAPTIC_FEEDBACK_ENABLED/);
  assert.match(hapticsJava, /rawStyle\.trim\(\)\.toUpperCase\(Locale\.ROOT\)/);
  assert.match(hapticsJava, /rawType\.trim\(\)\.toUpperCase\(Locale\.ROOT\)/);

  const liveServiceJava = fs.readFileSync(
    path.join(ROOT, "android", "app", "src", "main", "java", "com", "piremote", "app", "LiveUpdateService.java"),
    "utf8",
  );
  assert.match(liveServiceJava, /ellipsizeMiddlePath/);
  // Unicode boundaries and suffixes are exercised by LiveUpdateTextTest on the JVM.
  assert.match(liveServiceJava, /compactModelId\(rawModel,/);
  assert.match(liveServiceJava, /raw\.trim\(\)\.toLowerCase\(Locale\.ROOT\)/);

  const brandJava = fs.readFileSync(
    path.join(ROOT, "android", "app", "src", "main", "java", "com", "piremote", "app", "ProviderBrandBitmap.java"),
    "utf8",
  );
  assert.match(brandJava, /border\.setShader\(new LinearGradient/);

  // Behavioral test 1: Android voice.ts bridges PiSpeech natively (SpeechRecognizer + native 16kHz WAV capture)
  const {
    isVoiceInputSupported,
    startVoiceRecognition,
    isWavRecordingSupported,
    startWavRecording,
    encodePcm16Wav,
  } = await import("../ui/src/platform/voice.ts");
  const { hapticSelection, hapticImpact, hapticSuccess } = await import("../ui/src/platform/haptics.ts");
  const origWindow = globalThis.window;
  const listeners = new Map();
  const hapticsLog = [];
  let startedLang = "";
  let stopCount = 0;
  let wavStartMaxMs = 0;
  let wavCancelled = false;
  const sampleWavBytes = encodePcm16Wav(new Float32Array([0, 0.25, -0.25, 0.5, -0.5, 0.1, -0.1, 0]), 16000);
  const sampleWavBase64 = Buffer.from(sampleWavBytes).toString("base64");

  globalThis.window = {
    androidBridge: {},
    Capacitor: {
      getPlatform: () => "android",
      isNativePlatform: () => true,
      Plugins: {
        PiSpeech: {
          addListener: async (event, cb) => {
            listeners.set(event, cb);
            return { remove: async () => { listeners.delete(event); } };
          },
          start: async (opts) => {
            startedLang = opts?.lang || "";
            return { ok: true };
          },
          stop: async () => {
            stopCount += 1;
            return { ok: true };
          },
          abort: async () => ({ ok: true }),
          startWavRecording: async (opts) => {
            wavStartMaxMs = opts?.maxDurationMs || 0;
            return { ok: true, sampleRate: 16000 };
          },
          stopWavRecording: async () => ({
            ok: true,
            base64: sampleWavBase64,
            durationMs: 1450,
            mimeType: "audio/wav",
          }),
          cancelWavRecording: async () => {
            wavCancelled = true;
            return { ok: true };
          },
        },
        PiHaptics: {
          selection: () => { hapticsLog.push("selection"); },
          impact: (opts) => { hapticsLog.push(`impact:${opts?.style}`); },
          notification: (opts) => { hapticsLog.push(`notif:${opts?.type}`); },
        },
      },
    },
  };

  try {
    assert.equal(isVoiceInputSupported(), true, "Android native PiSpeech must enable Voice Input");
    assert.equal(isWavRecordingSupported(), true, "Android native PiSpeech must enable 16kHz WAV capture");
    const interims = [];
    const finals = [];
    const levels = [];
    let ended = false;
    const session = startVoiceRecognition({
      lang: "zh",
      onInterim: (t) => interims.push(t),
      onFinal: (t) => finals.push(t),
      onLevel: (v) => levels.push(v),
      onEnd: () => { ended = true; },
    });
    assert.ok(session, "startVoiceRecognition must return a live VoiceSession on Android");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(startedLang, "zh-CN");
    listeners.get("level")?.({ level: 0.72 });
    listeners.get("result")?.({ text: "hello", isFinal: false });
    listeners.get("result")?.({ text: "hello world", isFinal: true });
    listeners.get("end")?.({});
    assert.deepEqual(levels, [0.72]);
    assert.equal(interims[0], "hello");
    assert.deepEqual(finals, ["hello world"]);
    assert.equal(ended, true);
    session.stop();
    assert.equal(stopCount, 1);

    // Behavioral test 1b: Android native AudioRecord 16kHz PCM WAV session streams levels & yields valid RIFF/WAVE Blob
    const wavLevels = [];
    const wavDurations = [];
    const wavSession = await startWavRecording({
      maxDurationMs: 45000,
      onLevel: (v) => wavLevels.push(v),
      onDurationMs: (ms) => wavDurations.push(ms),
    });
    assert.ok(wavSession, "startWavRecording must return native session on Android");
    assert.equal(wavStartMaxMs, 45000);
    listeners.get("wavLevel")?.({ level: 0.64, durationMs: 820 });
    assert.deepEqual(wavLevels, [0.64]);
    assert.deepEqual(wavDurations, [820]);
    const wavOut = await wavSession.stop();
    assert.ok(wavOut, "stop() must decode native Base64 WAV into Blob");
    assert.equal(wavOut.mimeType, "audio/wav");
    assert.equal(wavOut.durationMs, 1450);
    assert.equal(wavOut.blob.size, sampleWavBytes.byteLength);
    const wavHeader = Buffer.from(await wavOut.blob.arrayBuffer()).subarray(0, 4).toString("ascii");
    assert.equal(wavHeader, "RIFF");

    const cancelSession = await startWavRecording({ maxDurationMs: 30000 });
    assert.ok(cancelSession);
    cancelSession.cancel();
    assert.equal(wavCancelled, true);

    // Behavioral test 2: Android PiHaptics receives crisp hardware tick / click / double-click
    hapticSelection();
    hapticImpact("light");
    hapticImpact("medium");
    hapticSuccess();
    assert.deepEqual(hapticsLog, ["selection", "impact:LIGHT", "impact:MEDIUM", "notif:SUCCESS"]);
  } finally {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  }

  // Android native AudioRecord WAV capture plugin contract
  assert.match(speechJava, /public void startWavRecording\(/);
  assert.match(speechJava, /public void stopWavRecording\(/);
  assert.match(speechJava, /public void cancelWavRecording\(/);
  assert.match(speechJava, /AudioRecord/);
  assert.match(speechJava, /NoiseSuppressor/);
  assert.match(speechJava, /AcousticEchoCanceler/);
  assert.match(speechJava, /wrapPcm16AsWav/);
  assert.match(speechJava, /"wavLevel"/);
  assert.match(speechJava, /"wavAutoStop"/);
  assert.match(speechJava, /"wavRecorder"/);

  // Composer voice stale-closure fix + live level + Android Relay Cloud STT routing & hold HUD
  const composerSrc = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "composer", "PiFollowUpComposer.tsx"),
    "utf8",
  );
  assert.match(composerSrc, /const base = valueRef\.current/);
  assert.match(composerSrc, /onLevel:/);
  assert.match(composerSrc, /onError:/);
  assert.match(composerSrc, /--pi-voice-level/);

  const composerContainerSrc = fs.readFileSync(
    path.join(ROOT, "ui", "src", "pi", "containers", "ComposerContainer.tsx"),
    "utf8",
  );
  assert.match(composerContainerSrc, /isAndroidNative\(\)\s*&&\s*dictation\.mode\s*!==\s*"relay"\s*\?\s*undefined\s*:\s*dictation\.supported/);
  assert.match(composerContainerSrc, /data-cw-id="pi-voice-status-banner"/);
  assert.match(composerContainerSrc, /onContextMenu=\{/);

  const piAppSrc = fs.readFileSync(
    path.join(ROOT, "ui", "src", "pi", "PersonalRelay.tsx"),
    "utf8",
  );
  assert.match(piAppSrc, /\.settings-modal-close/);

  const holdConfirmSrc = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "shared", "PiHoldConfirmButton.tsx"),
    "utf8",
  );
  assert.match(holdConfirmSrc, /onContextMenu=\{/);
  assert.match(holdConfirmSrc, /\btouch-none\b/);
});

test("login binds a token to one normalized address, including protocol, port and path", async () => {
  const { changeRelayAddress, looksLikeViewerToken } = await import("../ui/src/relay/loginForm.ts");
  const initial = "wss://example.test/one/";
  for (const same of ["example.test/one", "https://EXAMPLE.TEST:443/one/", "wss://example.test/one/"]) {
    assert.equal(changeRelayAddress(initial, "typed", same).token, "typed");
  }
  for (const other of ["http://example.test/one", "example.test/two", "example.test:7002/one", "example.lan", ""]) {
    assert.equal(changeRelayAddress(initial, "typed", other).token, "");
  }
  assert.deepEqual(changeRelayAddress(initial, "first", "https://example.test/two/?token=second"), {
    address: "wss://example.test/two/", token: "second", error: "",
  });
  assert.equal(looksLikeViewerToken("test_saved_draft_1234"), true);
  assert.equal(looksLikeViewerToken("example.test/one/"), false);
  for (const bad of ["https://test:secret@example.test/", "broken link#t=secret", "unsupported://example.test/?token=secret"]) {
    const f = changeRelayAddress(initial, "typed", bad);
    assert.ok(f.error && !f.address && !f.token);
    assert.ok(!JSON.stringify(f).includes("secret"));
  }
  assert.ok("error" in parseRelayInput("pi-remote://connect?url=pi-remote%3A%2F%2Fconnect%3Furl%3Da"));
  const pair = changeRelayAddress(initial, "typed", "https://relay.test/#pair=K7Q4MX2P");
  assert.deepEqual(pair, { address: "wss://relay.test/", token: "", error: "", pairCode: "K7Q4MX2P" });
  const same = changeRelayAddress(pair.address, "typed", "https://relay.test/#pair=K7Q4-MX2P");
  assert.deepEqual(same, pair);
  const explicit = changeRelayAddress(pair.address, "typed", "https://relay.test/#pair=K7Q4MX2P&t=explicit");
  assert.deepEqual(explicit, { ...pair, token: "explicit" });
  assert.deepEqual(changeRelayAddress(pair.address, "", "https://another.test/"),
    { address: "https://another.test/", token: "", error: "" });
});

test("a pending socket, a second tab and a stale sign-out cannot misassociate or revive credentials", async () => {
  const { LoginSession, LOGIN_KEY, SIGN_OUT_KEY } = await import("../ui/src/relay/loginSession.ts");
  const store = memStorage();
  const a = "wss://a.test/", b = "wss://b.test/";
  const first = new LoginSession(store, a);
  first.begin(a, a);
  assert.equal(new LoginSession(store, a).viewer, "");
  first.accept(b, "wrong");
  assert.ok(!store.getItem(LOGIN_KEY).includes("wrong"));
  first.accept(a, "A");
  const oldTab = new LoginSession(store, a);
  oldTab.setAdmin("A-admin");
  const second = new LoginSession(store, a);
  second.begin(b, b);
  second.accept(b, "B");
  second.setAdmin("B-admin");
  oldTab.accept(a, "A");
  oldTab.setAdmin("outdated");
  oldTab.forget("A", true);
  const current = new LoginSession(store, a);
  assert.equal(current.viewer, "B");
  assert.equal(current.admin, "");
  assert.equal(second.admin, "B-admin");
  assert.ok(!store.getItem(LOGIN_KEY).includes("B-admin"));
  assert.equal(current.url, b);
  assert.equal(current.signedOutElsewhere(store.getItem(SIGN_OUT_KEY)), false);
  assert.equal(first.signedOutElsewhere(store.getItem(SIGN_OUT_KEY)), true);
  assert.equal(loadSavedServers(store).find(p => p.url === a).token, undefined);
  assert.equal(loadSavedServers(store).find(p => p.url === b).token, "B");
  current.begin(b, b);
  current.forget("typo", false);
  assert.equal(loadSavedServers(store).find(p => p.url === b).token, "B");
  const late = new LoginSession(store, a);
  late.begin(b, b);
  writeActiveRelayUrl(a, store);
  late.accept(b, "late");
  assert.equal(new LoginSession(store, a).viewer, "");
  assert.ok(!store.getItem(LOGIN_KEY).includes("late"));
});

test("legacy credentials migrate only with a matching custom profile, and a page join never adopts them", async () => {
  const { LoginSession } = await import("../ui/src/relay/loginSession.ts");
  const a = "wss://a.test/", b = "wss://b.test/";
  const store = memStorage();
  store.setItem("pi_remote_viewer_token", "legacy");
  store.setItem("pi_remote_admin_token", "legacy-admin");
  writeActiveRelayUrl(b, store);
  assert.equal(new LoginSession(store, a).viewer, "");
  saveServerProfile({ url: b, token: "legacy" }, store);
  const join = new LoginSession(store, a, { url: a, join: true });
  assert.equal(join.viewer, "");
  assert.equal(join.admin, "");
  assert.equal(join.url, a);
  assert.equal(join.legacyIdentityUrl, b);
  const previous = new LoginSession(store, a);
  assert.equal(previous.admin, "");
  previous.accept(b, previous.viewer);
  assert.equal(store.getItem("pi_remote_viewer_token"), null);
  assert.equal(store.getItem("pi_remote_admin_token"), null);
  assert.equal(new LoginSession(store, a).admin, "");
  writeActiveRelayUrl(a, store);
  assert.equal(new LoginSession(store, a).viewer, "");
});

test("read-only storage still permits an in-memory sign-in and logout without persisting a secret", async () => {
  const { LoginSession } = await import("../ui/src/relay/loginSession.ts");
  const fail = () => { throw new Error("storage unavailable"); };
  const store = { getItem: fail, setItem: fail, removeItem: fail };
  const url = "ws://localhost:7002/";
  const session = new LoginSession(store, url);
  session.begin("", url);
  session.accept(url, "only-here");
  session.setAdmin("only-here");
  session.forget("only-here", true);
  assert.equal(session.viewer, "");
  assert.equal(session.admin, "");
  assert.equal(new LoginSession(store, url).viewer, "");
});

test("a tab connected to its own origin never sends speech credentials to another tab's saved server", async t => {
  const { resolveSttHttpBase, fetchSttConfig } = await import("../ui/src/relay/stt.ts");
  const store = memStorage();
  writeActiveRelayUrl("wss://b.test/", store);
  const prev = globalThis.window;
  t.after(() => { if (prev === undefined) delete globalThis.window; else globalThis.window = prev; });
  globalThis.window = { localStorage: store, location: { origin: "https://a.test" } };
  assert.equal(resolveSttHttpBase(""), "https://a.test");
  assert.equal(resolveSttHttpBase("wss://a.test/desk/"), "https://a.test/desk");
  assert.equal(resolveSttHttpBase("not a server"), "");
  assert.equal(resolveSttHttpBase(), "https://b.test");
  let dest;
  await fetchSttConfig({ relayUrl: "", token: "for-A", fetchImpl: async (url, options) => {
    dest = url;
    assert.equal(options.headers.Authorization, "Bearer for-A");
    return new Response(JSON.stringify({ ok: true, providers: [] }));
  } });
  assert.equal(dest, "https://a.test/api/stt/config");
});

test("explicit sign-out survives a failed removal of the primary login record", async () => {
  const { LoginSession, LOGIN_KEY } = await import("../ui/src/relay/loginSession.ts");
  const store = memStorage();
  const url = "wss://desk.test/";
  const initial = new LoginSession(store, url);
  initial.begin("", url);
  initial.accept(url, "first");
  const block = fn => (key, value) => {
    if (key === LOGIN_KEY) throw new Error("read-only record");
    return fn(key, value);
  };
  store.removeItem = block(store.removeItem);
  store.setItem = block(store.setItem);
  initial.forget("first", true);
  assert.equal(new LoginSession(store, url).viewer, "");
});

test("Android hardening: FGS timeout, direct-fallback auto-dismiss, main-thread WindowMetrics, manifest backup, cutout bottom, speech sync, and WebView mask fallbacks", () => {
  const liveSvc = fs.readFileSync(path.join(ROOT, "android/app/src/main/java/com/piremote/app/LiveUpdateService.java"), "utf8");
  const livePlugin = fs.readFileSync(path.join(ROOT, "android/app/src/main/java/com/piremote/app/PiLiveUpdatePlugin.java"), "utf8");
  const metricsPlugin = fs.readFileSync(path.join(ROOT, "android/app/src/main/java/com/piremote/app/PiWindowMetricsPlugin.java"), "utf8");
  const mainActivity = fs.readFileSync(path.join(ROOT, "android/app/src/main/java/com/piremote/app/MainActivity.java"), "utf8");
  const speechPlugin = fs.readFileSync(path.join(ROOT, "android/app/src/main/java/com/piremote/app/PiSpeechPlugin.java"), "utf8");
  const manifest = fs.readFileSync(path.join(ROOT, "android/app/src/main/AndroidManifest.xml"), "utf8");
  const teamCss = fs.readFileSync(path.join(ROOT, "ui/src/pi/team/team.css"), "utf8");
  const mobileCss = fs.readFileSync(path.join(ROOT, "ui/src/pi/mobile/mobile.css"), "utf8");

  assert.match(liveSvc, /public void onTimeout\(int startId, int fgsType\)/);
  assert.match(liveSvc, /public static volatile boolean serviceRunning = false;/);
  assert.match(liveSvc, /boolean keepOngoing = !directFallback \|\| active;/);
  assert.match(liveSvc, /b\.setTimeoutAfter\(/);
  assert.match(liveSvc, /compat\.setTimeoutAfter\(/);
  assert.match(livePlugin, /if \(!LiveUpdateService\.serviceRunning\)\s*\{\s*LiveUpdateService\.cancelDirect\(ctx\);\s*return;\s*\}/);

  assert.match(metricsPlugin, /private volatile String lastEmittedJson = "";/);
  assert.match(metricsPlugin, /Looper\.myLooper\(\) == Looper\.getMainLooper\(\)/);
  assert.match(metricsPlugin, /mainHandler\.post\(\(\) ->/);

  assert.equal((mainActivity.match(/Math\.max\(sysBars\.bottom,\s*(?:Math\.max\()?cutout\.bottom/g) ?? []).length, 2);
  assert.match(mainActivity, /lp\.width != ViewGroup\.LayoutParams\.MATCH_PARENT \|\| lp\.height != ViewGroup\.LayoutParams\.MATCH_PARENT/);

  assert.doesNotMatch(speechPlugin, /recordMaxDurationMs/);
  assert.match(speechPlugin, /PackageManager\.FEATURE_MICROPHONE/);
  assert.match(speechPlugin, /new CountDownLatch\(1\)/);

  assert.match(manifest, /android:allowBackup="false"/);

  const teamFade = teamCss.match(/\.pt-chat-title::after\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(teamFade, /height:\s*44px;/);
  assert.match(teamFade, /top:\s*100%;/);
  assert.match(teamFade, /-webkit-mask-image:/);
  assert.match(teamFade, /mask-image:/);
  assert.doesNotMatch(teamFade, /rgb\(0 0 0 \//);

  const mobileFade = mobileCss.match(/\[data-pi-phone-body\]:first-child::after\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(mobileFade, /top:\s*0;/);
  assert.doesNotMatch(mobileFade, /rgb\(0 0 0 \//);
  assert.match(mobileCss, /min-height:\s*48px;\s*height:\s*auto;\s*padding:\s*0 12px;/);
});

test("Android release signing rejects unrelated signers, wrong variants, debug flags and version drift", async () => {
  const { expectedSigner, checkSigner, checkPackage } = await import("../scripts/sign-android.mjs");
  const signer = expectedSigner(false);
  const unrelated = "01".repeat(32);
  assert.throws(() => expectedSigner(false, unrelated), /Unknown signer/);
  assert.throws(() => expectedSigner(true, ""), /fingerprint/);
  assert.equal(expectedSigner(true, unrelated), unrelated);
  assert.equal(expectedSigner(false, signer.toUpperCase().match(/../g).join(":")), signer);
  const line = "Signer #1 certificate SHA-256 digest: " + signer;
  checkSigner(line, signer);
  assert.throws(() => checkSigner(line, unrelated), /mismatch/);
  assert.throws(() => checkSigner(line + "\n" + line.replace("#1","#2"),signer), /mismatch/);
  const meta = "package: name='com.piremote.app' versionCode='20503' versionName='2.5.3'";
  checkPackage(meta,"2.5.3",false);
  checkPackage(meta.replace(".app'",".app.parallel'"),"2.5.3",true);
  assert.throws(() => checkPackage(meta,"2.5.3",true));
  assert.throws(() => checkPackage(meta,"2.5.4",false));
  assert.throws(() => checkPackage(meta + "\napplication-debuggable","2.5.3",false));
});

test("live snippets skip incomplete trailing rows and never split a code point", () => {
  assert.equal(extractLatestLiveSnippet("one\r\n 2. **Working** \r\n  - X\n \n > "), "Working");
  assert.equal(extractLatestLiveSnippet("\n- Hi 🧭\n#\nx\n"), "Hi 🧭");
  assert.equal(extractLatestLiveSnippet("123. \n***\n- x\n"), "");
  assert.equal(extractLatestLiveSnippet("working\nOK🧭ABC", 4), "OK…");
  assert.equal(extractLatestLiveSnippet("🧭ABC", 1), "…");
  assert.equal(extractLatestLiveSnippet("🧭ABC", 0), "");
  assert.equal(extractLatestLiveSnippet("🧭ABC", 3), "🧭…");
  assert.equal(extractLatestLiveSnippet("👩‍💻 then test\n".repeat(10000) + "- finished\n x"), "finished");
});

test("activity text and chat titles preserve distinct layout and Unicode policies", async () => {
  const { cleanSessionTitleText, truncateCodePoints } = await import("../ui/src/relay/titleText.ts");
  for (const code of [...Array.from({ length: 32 }, (_, n) => n), 127]) {
    const raw = "X" + String.fromCharCode(code) + "Y";
    assert.equal(sanitizeCardText(raw, "fallback"), "X Y");
    assert.equal(cleanSessionTitleText(raw), [9, 10, 13].includes(code) ? "X Y" : "XY");
  }
  const text = "🧭 中文\u0080保留\u009F";
  assert.equal(cleanSessionTitleText(text), text);
  assert.equal(sanitizeCardText(text, "fallback"), text);
  assert.equal(sanitizeCardText("OK🧭ABC", "", 4), "OK…");
  assert.equal(sanitizeCardText("🧭ABC", "", 1), "…");
  assert.equal(truncateCodePoints("🧭".repeat(100_000), 80), "🧭".repeat(80));
});
