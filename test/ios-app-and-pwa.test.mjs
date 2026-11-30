/**
 * Unit & packaging integrity tests for Pi-Remote iOS App (Capacitor v7 + SwiftPM),
 * iOS WKWebView runtime detection, Info.plist permissions/ATS/URL scheme,
 * opaque RGB AppIcons + full-bleed portrait Splash, and iOS Safari PWA metadata.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isAndroidNative,
  isIosNative,
  isNativeApp,
  resolveRelayDisplayHost,
  resolveRelayWsUrl,
  writeActiveRelayUrl,
} from "../ui/src/relay/relayEndpoint.ts";
import {
  clearLiveCapsule,
  getLiveCapsuleSnapshot,
  publishLiveCapsule,
  subscribeLiveCapsule,
} from "../ui/src/platform/liveActivity.ts";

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

function withFakeWindow(fakeWin, fn) {
  const prevWindow = globalThis.window;
  globalThis.window = fakeWin;
  try {
    return fn();
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
}

test("isNativeApp & isIosNative detect Capacitor iOS WKWebView via bridge, Capacitor API, and capacitor:// scheme", () => {
  // Desktop Safari/Chrome browser -> false
  withFakeWindow({ location: { protocol: "https:", host: "relay.example.com" } }, () => {
    assert.equal(isNativeApp(), false);
    assert.equal(isIosNative(), false);
    assert.equal(isAndroidNative(), false);
  });

  // iOS WKWebView with Capacitor 7 window.webkit.messageHandlers.bridge
  withFakeWindow(
    {
      location: { protocol: "capacitor:", host: "localhost" },
      webkit: { messageHandlers: { bridge: { postMessage() {} } } },
    },
    () => {
      assert.equal(isNativeApp(), true);
      assert.equal(isIosNative(), true);
      assert.equal(isAndroidNative(), false);
    },
  );

  // Capacitor runtime getPlatform() === "ios"
  withFakeWindow(
    {
      location: { protocol: "capacitor:", host: "localhost" },
      Capacitor: { isNativePlatform: () => true, getPlatform: () => "ios" },
    },
    () => {
      assert.equal(isNativeApp(), true);
      assert.equal(isIosNative(), true);
      assert.equal(isAndroidNative(), false);
    },
  );

  // Android Capacitor runtime must not report iOS
  withFakeWindow(
    {
      location: { protocol: "http:", host: "localhost" },
      Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    },
    () => {
      assert.equal(isNativeApp(), true);
      assert.equal(isIosNative(), false);
      assert.equal(isAndroidNative(), true);
    },
  );
});

test("resolveRelayWsUrl & resolveRelayDisplayHost handle iOS capacitor://localhost origin safely", () => {
  const store = memStorage();
  // Unconfigured iOS app never auto-dials capacitor://localhost
  assert.equal(
    resolveRelayWsUrl("", { host: "localhost", protocol: "capacitor:" }, store, true),
    "",
  );
  assert.equal(
    resolveRelayDisplayHost("", { host: "localhost", protocol: "capacitor:" }, store, true),
    "",
  );

  // Configured server resolves cleanly to ws:// or wss://
  writeActiveRelayUrl("192.168.1.42:7002", store);
  assert.equal(
    resolveRelayWsUrl("", { host: "localhost", protocol: "capacitor:" }, store, true),
    "ws://192.168.1.42:7002/",
  );
  assert.equal(
    resolveRelayDisplayHost("", { host: "localhost", protocol: "capacitor:" }, store, true),
    "192.168.1.42:7002",
  );
});

test("Capacitor iOS config, SwiftPM package, AppDelegate, and Info.plist meet iOS 14+ & sideload requirements", () => {
  const capCfg = fs.readFileSync(path.join(ROOT, "ui", "capacitor.config.ts"), "utf8");
  assert.match(capCfg, /iosScheme:\s*"capacitor"/);
  assert.match(capCfg, /ios:\s*\{[\s\S]*path:\s*"\.\.\/ios"[\s\S]*contentInset:\s*"never"[\s\S]*backgroundColor:\s*"#141416"/);

  const appDelegate = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "AppDelegate.swift"), "utf8");
  assert.match(appDelegate, /PiBridgeViewController\(\)/);
  assert.match(appDelegate, /ApplicationDelegateProxy\.shared\.application\(app, open: url/);
  assert.match(appDelegate, /makeKeyAndVisible\(\)/);

  const bridgeVc = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiBridgeViewController.swift"), "utf8");
  assert.match(bridgeVc, /class PiBridgeViewController:\s*CAPBridgeViewController/);
  assert.match(bridgeVc, /registerPluginInstance\(PiLiveUpdatePlugin\(\)\)/);

  const infoPlist = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "Info.plist"), "utf8");
  assert.match(infoPlist, /<key>CFBundleDisplayName<\/key>\s*<string>Pi-Remote<\/string>/);
  assert.match(infoPlist, /<key>NSAllowsArbitraryLoads<\/key>\s*<true\/>/);
  // Apple iOS 10+ ATS ignores NSAllowsArbitraryLoads if NSAllowsLocalNetworking is also set,
  // which would block public IP ws://x.x.x.x:7002 relays with NSURLErrorDomain -1022.
  assert.equal(/NSAllowsLocalNetworking/.test(infoPlist), false, "Must not set NSAllowsLocalNetworking alongside NSAllowsArbitraryLoads");
  assert.match(infoPlist, /<key>NSCameraUsageDescription<\/key>/);
  assert.match(infoPlist, /<key>NSLocalNetworkUsageDescription<\/key>/);
  assert.match(infoPlist, /<key>NSMicrophoneUsageDescription<\/key>/);
  assert.match(infoPlist, /<key>NSSupportsLiveActivities<\/key>\s*<true\/>/);
  assert.match(infoPlist, /<key>NSSupportsLiveActivitiesFrequentUpdates<\/key>\s*<true\/>/);
  assert.match(infoPlist, /<string>pi-remote<\/string>/);
  assert.match(infoPlist, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
  assert.match(infoPlist, /<key>UILaunchScreen<\/key>[\s\S]*<key>UIImageName<\/key>\s*<string>Splash<\/string>/);
  assert.match(infoPlist, /<key>CFBundleIcons<\/key>[\s\S]*<string>AppIcon60x60<\/string>/);
  assert.doesNotMatch(infoPlist, /<key>UIMainStoryboardFile<\/key>/, "App uses programmatic UIWindow (no storyboard)");
  assert.doesNotMatch(infoPlist, /<key>CFBundleIconName<\/key>/, "Uses raw CFBundleIconFiles without Assets.car");

  // SwiftPM manifest includes Capacitor + all 6 native plugins (no CocoaPods)
  const spmPkg = fs.readFileSync(path.join(ROOT, "ios", "App", "CapApp-SPM", "Package.swift"), "utf8");
  for (const dep of [
    "CapacitorApp",
    "CapacitorClipboard",
    "CapacitorHaptics",
    "CapacitorKeyboard",
    "CapacitorLocalNotifications",
    "CapacitorStatusBar",
  ]) {
    assert.ok(spmPkg.includes(dep), `CapApp-SPM/Package.swift must include ${dep}`);
  }
  assert.equal(fs.existsSync(path.join(ROOT, "ios", "App", "Podfile")), false, "Must use SwiftPM, not CocoaPods");
});

test("iOS AppIcons and full-bleed portrait Splash PNGs are pure opaque RGB with expected dimensions", () => {
  const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const expected = [
    ["ios/App/App/Resources/AppIcon60x60@2x.png", 120, 120],
    ["ios/App/App/Resources/AppIcon60x60@3x.png", 180, 180],
    ["ios/App/App/Resources/AppIcon76x76@2x~ipad.png", 152, 152],
    ["ios/App/App/Resources/AppIcon83.5x83.5@2x~ipad.png", 167, 167],
    ["ios/App/App/Resources/AppIcon1024x1024.png", 1024, 1024],
    ["ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png", 1024, 1024],
    ["ios/App/App/Resources/Splash.png", 440, 956],
    ["ios/App/App/Resources/Splash@2x.png", 880, 1912],
    ["ios/App/App/Resources/Splash@3x.png", 1320, 2868],
  ];
  for (const [rel, expW, expH] of expected) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    assert.ok(buf.subarray(0, 8).equals(PNG_SIG), `${rel} must have valid PNG signature`);
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const colorType = buf[25];
    assert.equal(width, expW, `${rel} width`);
    assert.equal(height, expH, `${rel} height`);
    assert.equal(colorType, 2, `${rel} must be opaque RGB (colorType=2, no alpha channel)`);
  }
});

test("iOS Safari PWA meta tags and build:ios script are configured properly", () => {
  const html = fs.readFileSync(path.join(ROOT, "ui", "index.html"), "utf8");
  assert.match(html, /name="apple-mobile-web-app-capable"\s+content="yes"/);
  assert.match(html, /name="apple-mobile-web-app-title"\s+content="Pi-Remote"/);
  assert.match(html, /name="apple-mobile-web-app-status-bar-style"\s+content="black-translucent"/);
  assert.match(html, /rel="apple-touch-icon"/);
  assert.match(html, /viewport-fit=cover/);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.scripts["build:ios"], "node scripts/build-ios.mjs");
  const buildScript = fs.readFileSync(path.join(ROOT, "scripts", "build-ios.mjs"), "utf8");
  assert.match(buildScript, /CODE_SIGNING_ALLOWED=NO/);
  assert.match(buildScript, /ARCHS=arm64/);

  // Login form must accept bare IP:port (e.g. 192.168.1.10:7002) without HTML5 type="url" blocking submit
  const loginCard = fs.readFileSync(path.join(ROOT, "ui", "src", "components", "pi", "shell", "PiLoginCard.tsx"), "utf8");
  assert.match(loginCard, /noValidate/);
  assert.match(loginCard, /data-cw-id="pi-login-server-input"[\s\S]*?type="text"[\s\S]*?inputMode="url"/);

  // Relay /healthz must emit CORS header so capacitor://localhost (iOS) & http://localhost (Android) can read it
  const viewerJs = fs.readFileSync(path.join(ROOT, "relay", "viewer.js"), "utf8");
  assert.match(viewerJs, /pathname === "\/healthz"[\s\S]*?"Access-Control-Allow-Origin": "\*"/);
});

test("iOS Dynamic Island ActivityKit plugin, WidgetKit extension, keyboard resume, and 3-task live capsule work end-to-end", () => {
  const HAS_CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

  const attrs = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiLiveActivityAttributes.swift"), "utf8");
  assert.match(attrs, /struct PiLiveActivityAttributes:\s*ActivityAttributes/);
  assert.match(attrs, /struct ContentState:\s*Codable,\s*Hashable/);
  assert.match(attrs, /public var taskLines:\s*\[String\]/);
  assert.match(attrs, /public var progress:\s*Int/);
  assert.match(attrs, /public var taskCompleted:\s*Int/);
  assert.match(attrs, /public var taskTotal:\s*Int/);
  assert.equal(/dotFrame/.test(attrs), false, "Attributes must not carry legacy periodic dotFrame");
  assert.equal(HAS_CJK.test(attrs), false, "PiLiveActivityAttributes.swift must contain zero CJK characters");

  const plugin = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiLiveUpdatePlugin.swift"), "utf8");
  assert.match(plugin, /jsName = "PiLiveUpdate"/);
  assert.match(plugin, /ActivityAuthorizationInfo\(\)\.areActivitiesEnabled/);
  assert.match(plugin, /case "working": return "working"/);
  assert.match(plugin, /"Worked"/);
  assert.match(plugin, /"Running"/);
  assert.match(plugin, /"Thinking"/);
  assert.match(plugin, /"Working"/);
  assert.match(plugin, /taskLines/);
  assert.match(plugin, /beginBackgroundTask\(withName:\s*"PiRemoteLiveActivity"\)/);
  assert.match(plugin, /func runDemo\(/);
  assert.match(plugin, /func openPromotionSettings\(/);
  assert.equal(/tickTimer/.test(plugin), false, "PiLiveUpdatePlugin must not periodically re-post Live Activity updates");
  assert.equal(HAS_CJK.test(plugin), false, "PiLiveUpdatePlugin.swift must contain zero CJK characters");

  const widget = fs.readFileSync(
    path.join(ROOT, "ios", "App", "PiLiveActivityExtension", "PiLiveActivityWidget.swift"),
    "utf8",
  );
  assert.match(widget, /ActivityConfiguration\(for:\s*PiLiveActivityAttributes\.self\)/);
  assert.match(widget, /DynamicIsland\s*\{/);
  assert.match(widget, /PiProviderBrandBadge/);
  assert.match(widget, /PiModelTelemetryLine/);
  assert.match(widget, /PiTaskRowsView/);
  assert.match(widget, /PiMilestoneProgressTrack/);
  assert.match(widget, /Text\("Pi"\)/);
  assert.match(widget, /compactLeading:/);
  assert.match(widget, /compactTrailing:/);
  assert.match(widget, /minimal:/);
  assert.match(widget, /@main\s+struct PiLiveActivityWidgetBundle:\s*WidgetBundle/);
  assert.equal(HAS_CJK.test(widget), false, "PiLiveActivityWidget.swift must contain zero CJK characters");

  // Native SwiftUI official AI provider brand icons (all 43 brands, 1:1 with Android ProviderBrandBitmap.java)
  const brandBadge = fs.readFileSync(
    path.join(ROOT, "ios", "App", "PiLiveActivityExtension", "PiProviderBrandBadge.swift"),
    "utf8",
  );
  for (const brand of [
    "deepseek",
    "anthropic",
    "openai",
    "google",
    "qwen",
    "zhipu",
    "moonshot",
    "minimax",
    "stepfun",
    "doubao",
    "xai",
    "mistral",
    "meta",
    "baidu",
    "hunyuan",
    "yi",
    "baichuan",
    "spark",
    "xiaomi",
    "longcat",
    "internlm",
    "sensenova",
    "cohere",
    "perplexity",
    "nvidia",
    "microsoft",
    "amazon",
    "openrouter",
    "siliconcloud",
    "groq",
    "ollama",
    "github",
    "azure",
    "huggingface",
    "together",
    "fireworks",
    "cloudflare",
    "cerebras",
    "modelscope",
    "vllm",
    "lmstudio",
    "deepinfra",
    "vercel",
  ]) {
    assert.match(brandBadge, new RegExp(`case ${brand}\\b`), `PiProviderBrandBadge must include ${brand}`);
  }
  assert.match(brandBadge, /creatorRules/);
  assert.match(brandBadge, /hostRules/);
  assert.equal(HAS_CJK.test(brandBadge), false, "PiProviderBrandBadge.swift must contain zero CJK characters");

  // 4-slot telemetry fields synced between ActivityKit attributes & Capacitor plugin
  assert.match(attrs, /public var sessionTitle:\s*String/);
  assert.match(attrs, /public var modelProvider:\s*String/);
  assert.match(attrs, /public var modelId:\s*String/);
  assert.match(attrs, /public var contextPercent:\s*Int/);
  assert.match(attrs, /public var activeTask:\s*String/);
  assert.match(attrs, /public var liveActivityText:\s*String/);
  assert.match(plugin, /call\.getString\("sessionTitle"\)/);
  assert.match(plugin, /call\.getString\("modelProvider"\)/);
  assert.match(plugin, /call\.getString\("modelId"\)/);
  assert.match(plugin, /call\.getInt\("contextPercent"\)/);

  const extPlist = fs.readFileSync(path.join(ROOT, "ios", "App", "PiLiveActivityExtension", "Info.plist"), "utf8");
  assert.match(extPlist, /<string>com\.apple\.widgetkit-extension<\/string>/);
  assert.match(extPlist, /<string>com\.piremote\.app\.LiveActivity<\/string>/);
  assert.match(extPlist, /<string>XPC!<\/string>/);

  // Native Xcode app-extension target & Embed Foundation Extensions phase (required for ExtensionKit/chronod)
  const pbx = fs.readFileSync(path.join(ROOT, "ios", "App", "App.xcodeproj", "project.pbxproj"), "utf8");
  assert.match(pbx, /productType = "com\.apple\.product-type\.app-extension";/);
  assert.match(pbx, /PRODUCT_BUNDLE_IDENTIFIER = com\.piremote\.app\.LiveActivity;/);
  assert.match(pbx, /name = "Embed Foundation Extensions";/);
  assert.match(pbx, /dstSubfolderSpec = 13;/);

  // iOS edge-to-edge status bar overlay & Dynamic Island terminal phase hold
  const buildIosMjs = fs.readFileSync(path.join(ROOT, "scripts", "build-ios.mjs"), "utf8");
  assert.match(buildIosMjs, /overlaysWebView:\s*true/);
  const androidBridgeTs = fs.readFileSync(path.join(ROOT, "ui", "src", "platform", "android.ts"), "utf8");
  assert.match(androidBridgeTs, /isIosNative\(\)\)\s*\{\s*await StatusBar\.setOverlaysWebView\(\{\s*overlay:\s*true\s*\}\)/);
  assert.match(plugin, /func scheduleDismissEnd\(after seconds: TimeInterval\)/);
  assert.match(plugin, /endAllLiveActivitiesImmediately\(\)/);

  // Keyboard dismissal on background & two-phase WKWebView viewport resync on resume (mirrors Android MainActivity)
  const appDelegate = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "AppDelegate.swift"), "utf8");
  assert.match(appDelegate, /dismissKeyboardForBackground\(\)/);
  assert.match(appDelegate, /scheduleWebViewViewportResync\(\)/);

  const bridgeVc = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiBridgeViewController.swift"), "utf8");
  assert.match(bridgeVc, /func dismissKeyboardForBackground\(\)/);
  assert.match(bridgeVc, /func scheduleWebViewViewportResync\(\)/);
  assert.match(bridgeVc, /contentInsetAdjustmentBehavior = \.never/);
  assert.match(bridgeVc, /class PiFileSharePlugin:\s*CAPPlugin,\s*CAPBridgedPlugin/);
  assert.match(bridgeVc, /UIActivityViewController/);
  assert.match(bridgeVc, /class PiQrPhotoPlugin:\s*CAPPlugin,\s*CAPBridgedPlugin/);
  assert.match(bridgeVc, /PHPickerViewController/);
  assert.match(bridgeVc, /VNDetectBarcodesRequest/);
  assert.match(bridgeVc, /CIColorInvert/);
  assert.equal(HAS_CJK.test(bridgeVc), false, "PiBridgeViewController.swift must contain zero CJK characters");

  // iOS file downloads delegate to native UIActivityViewController share/save sheet (WKWebView ignores <a download>)
  assert.match(androidBridgeTs, /export async function nativeShareFile\(/);
  assert.match(androidBridgeTs, /export async function nativePickAndScanQrPhoto\(/);
  const paneContainerTsx = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "PaneContainer.tsx"), "utf8");
  assert.match(paneContainerTsx, /if \(isIosNative\(\)\)[\s\S]*?nativeShareFile\(/);

  // First-connect QR scan opens bottom choice Sheet (camera vs album) without requesting camera permission for album
  const loginContainerTsx = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "LoginContainer.tsx"), "utf8");
  assert.match(loginContainerTsx, /<PiQrSourceSheet/);
  assert.match(loginContainerTsx, /nativePickAndScanQrPhoto\(/);
  const qrModalTsx = fs.readFileSync(path.join(ROOT, "ui", "src", "components", "pi", "shell", "PiQrScannerModal.tsx"), "utf8");
  assert.match(qrModalTsx, /export function PiQrSourceSheet/);
  assert.match(qrModalTsx, /data-cw-id="pi-qr-source-camera"/);
  assert.match(qrModalTsx, /data-cw-id="pi-qr-source-album"/);
  assert.match(qrModalTsx, /inversionAttempts:\s*"attemptBoth"/);

  // Native iOS app uses real system Dynamic Island when backgrounded and must not
  // overlay a duplicate in-app floating capsule while the user is inside the app
  const phoneAppTsx = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "PhoneApp.tsx"), "utf8");
  assert.match(phoneAppTsx, /!isNativeApp\(\)\s*\?\s*\(\s*<PiLiveCapsule/);

  // NotificationsPage exposes iOS Dynamic Island UI & interactive preview
  const notifPage = fs.readFileSync(
    path.join(ROOT, "ui", "src", "pi", "settings", "mobile", "pages", "NotificationsPage.tsx"),
    "utf8",
  );
  assert.match(notifPage, /PiLiveIslandPreview/);
  assert.match(notifPage, /灵动岛 \/ 实时活动/);
  assert.match(notifPage, /测试灵动岛/);

  // Reactive in-app live capsule store preserves 3-node task lines, progress, and readable Unicode card text
  // while keeping compact chip strictly ASCII English
  let events = 0;
  const unsub = subscribeLiveCapsule(() => {
    events += 1;
  });
  try {
    clearLiveCapsule();
    assert.equal(getLiveCapsuleSnapshot().phase, "idle");

    publishLiveCapsule({
      phase: "working",
      chip: "Working 中文",
      title: "Working · 1/3",
      detail: "✓ 检查中继\n▸ 更新灵动岛卡片\n○ 真机验证",
      taskLines: ["✓ 检查中继", "▸ 更新灵动岛卡片", "○ 真机验证"],
      progress: 45,
      taskCompleted: 1,
      taskTotal: 3,
      roomId: "room_1",
      startedAt: 1700000000000,
    });
    const snap = getLiveCapsuleSnapshot();
    assert.equal(snap.phase, "working");
    assert.equal(snap.chip, "Working");
    assert.equal(snap.title, "Working · 1/3");
    assert.deepEqual(snap.taskLines, ["✓ 检查中继", "▸ 更新灵动岛卡片", "○ 真机验证"]);
    assert.equal(snap.progress, 45);
    assert.equal(snap.taskCompleted, 1);
    assert.equal(snap.taskTotal, 3);
    assert.equal(snap.roomId, "room_1");
    assert.ok(events >= 1);

    clearLiveCapsule();
    assert.equal(getLiveCapsuleSnapshot().phase, "idle");
  } finally {
    unsub();
  }
});
