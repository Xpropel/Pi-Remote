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
  assert.match(capCfg, /ios:\s*\{[\s\S]*path:\s*"\.\.\/ios"[\s\S]*contentInset:\s*"never"[\s\S]*backgroundColor:\s*"#000000"/);

  const appDelegate = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "AppDelegate.swift"), "utf8");
  assert.match(appDelegate, /PiBridgeViewController\(\)/);
  assert.match(appDelegate, /ApplicationDelegateProxy\.shared\.application\(app, open: url/);
  assert.match(appDelegate, /makeKeyAndVisible\(\)/);
  assert.match(appDelegate, /func openURLOptions\(from contextOptions: UIScene\.OpenURLOptions\)/);
  assert.match(appDelegate, /options\[\.sourceApplication\] = sourceApplication/);
  assert.match(appDelegate, /\.openInPlace: contextOptions\.openInPlace/);
  assert.match(appDelegate, /for context in connectionOptions\.urlContexts/);
  assert.match(appDelegate, /for activity in connectionOptions\.userActivities/);
  assert.doesNotMatch(appDelegate, /connectionOptions\.urlContexts\.first/);
  assert.doesNotMatch(appDelegate, /else if let activity = connectionOptions\.userActivities\.first/);
  const willConnectMatch = appDelegate.match(/willConnectTo[\s\S]*?(?=\n    func sceneWillResignActive)/);
  assert.ok(willConnectMatch);
  const willConnectLaunch = willConnectMatch[0].split("#if DEBUG")[0];
  assert.doesNotMatch(willConnectLaunch, /DispatchQueue\.main\.async/, "cold-launch URL/activity forwarding must run synchronously after makeKeyAndVisible");
  assert.match(willConnectLaunch, /openURLOptions\(from: context\.options\)/);
  const openUrlCtxMatch = appDelegate.match(/func scene\(_ scene: UIScene, openURLContexts[\s\S]*?\n    \}/);
  assert.ok(openUrlCtxMatch);
  assert.match(openUrlCtxMatch[0], /openURLOptions\(from: context\.options\)/);
  assert.doesNotMatch(openUrlCtxMatch[0], /options: \[:\]/);

  const bridgeVc = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiBridgeViewController.swift"), "utf8");
  assert.match(bridgeVc, /class PiBridgeViewController:\s*CAPBridgeViewController/);
  assert.match(bridgeVc, /registerPluginInstance\(PiLiveUpdatePlugin\(\)\)/);

  const infoPlist = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "Info.plist"), "utf8");
  assert.match(infoPlist, /<key>CFBundleDevelopmentRegion<\/key>\s*<string>en<\/string>/);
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
  const pluginDeinitMatch = plugin.match(/deinit \{[\s\S]*?\n    \}/);
  assert.ok(pluginDeinitMatch, "PiLiveUpdatePlugin must define deinit");
  assert.match(pluginDeinitMatch[0], /Thread\.isMainThread/);
  assert.match(pluginDeinitMatch[0], /DispatchQueue\.main\.async\(execute: cleanup\)/);
  assert.match(pluginDeinitMatch[0], /UIApplication\.shared\.endBackgroundTask\(taskId\)/);
  assert.doesNotMatch(pluginDeinitMatch[0], /self\.endBackgroundKeepAlive\(\)/);
  assert.doesNotMatch(pluginDeinitMatch[0], /let cleanup = \{[\s\S]*?self\./);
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
  assert.match(widget, /truncationMode\(\.middle\)/);
  assert.match(widget, /alignment:\s*\.firstTextBaseline/);
  assert.match(widget, /lineWidth:\s*0\.5/);
  assert.match(widget, /cornerRadius:\s*11/);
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
  assert.match(extPlist, /<key>CFBundleDevelopmentRegion<\/key>\s*<string>en<\/string>/);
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
  assert.match(bridgeVc, /class PiSpeechPlugin:\s*CAPPlugin,\s*CAPBridgedPlugin/);
  assert.match(bridgeVc, /SFSpeechRecognizer/);
  assert.match(bridgeVc, /Locale\(identifier: Self\.resolveSpeechLocaleIdentifier\(lang\)\)/);
  assert.match(bridgeVc, /AVAudioEngine/);
  assert.equal(HAS_CJK.test(bridgeVc), false, "PiBridgeViewController.swift must contain zero CJK characters");

  const appPlist = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "Info.plist"), "utf8");
  assert.match(appPlist, /NSSpeechRecognitionUsageDescription/);

  const voiceBridgeTs = fs.readFileSync(path.join(ROOT, "ui", "src", "platform", "voice.ts"), "utf8");
  assert.match(voiceBridgeTs, /getIosNativeSpeechPlugin/);
  assert.match(voiceBridgeTs, /PiSpeech/);

  // iOS file downloads delegate to native UIActivityViewController share/save sheet (WKWebView ignores <a download>)
  assert.match(androidBridgeTs, /export async function nativeShareFile\(/);
  assert.match(androidBridgeTs, /export async function nativePickAndScanQrPhoto\(/);
  const paneContainerTsx = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "PaneContainer.tsx"), "utf8");
  const downloader = fs.readFileSync(path.join(ROOT, "ui", "src", "platform", "download.ts"), "utf8");
  assert.match(paneContainerTsx, /useDownload\(preview\?\.input/);
  assert.match(downloader, /if \(isIosNative\(\)\)[\s\S]*?await nativeShareFile\(input\)/);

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
  assert.match(notifPage, /Dynamic Island \/ Live Activities/);
  assert.match(notifPage, /Test Dynamic Island/);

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
      chip: "Working —✓",
      title: "Working · 1/3",
      detail: "✓ Check relay\n▸ Update Dynamic Island card\n○ Verify on device",
      taskLines: ["✓ Check relay", "▸ Update Dynamic Island card", "○ Verify on device"],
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
    assert.deepEqual(snap.taskLines, ["✓ Check relay", "▸ Update Dynamic Island card", "○ Verify on device"]);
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

test("iOS native optimizations: Taptic selectionStart priming, edge swipe-back, keyboard inset reset, Fast model badge, and Settings preload", async () => {
  const { hapticSelection } = await import("../ui/src/platform/haptics.ts");

  // 1. Behavioral test: iOS Capacitor Haptics requires selectionStart() before selectionChanged()
  const calls = [];
  const origWindow = globalThis.window;
  globalThis.window = {
    Capacitor: {
      Plugins: {
        Haptics: {
          selectionStart: () => {
            calls.push("start");
          },
          selectionChanged: () => {
            calls.push("changed");
          },
        },
      },
    },
  };
  try {
    hapticSelection();
    await new Promise((r) => setTimeout(r, 10));
    hapticSelection();
    assert.deepEqual(calls, ["start", "changed", "changed"]);
  } finally {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  }

  // 2. PiBridgeViewController: native left-edge swipe-back, keyboardDidHide inset reset, and Design System v3 adaptive canvas
  const bridgeVc = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiBridgeViewController.swift"), "utf8");
  assert.match(bridgeVc, /UIScreenEdgePanGestureRecognizer/);
  assert.match(bridgeVc, /edge\.edges\s*=\s*\.left/);
  assert.match(bridgeVc, /pi:ios-edge-back/);
  assert.match(bridgeVc, /UIResponder\.keyboardDidHideNotification/);
  assert.match(bridgeVc, /adaptiveCanvasColor/);
  assert.match(bridgeVc, /alwaysBounceVertical\s*=\s*false/);
  assert.equal(/[\u4e00-\u9fff]/.test(bridgeVc), false, "PiBridgeViewController.swift must remain pure ASCII");

  const appDelegate = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "AppDelegate.swift"), "utf8");
  assert.match(appDelegate, /PiBridgeViewController\.adaptiveCanvasColor/);

  // 3. JS bridge wires pi:ios-edge-back & nested mobile subpage peel-back (ModelSheet + MobileSettings)
  const androidBridge = fs.readFileSync(path.join(ROOT, "ui", "src", "platform", "android.ts"), "utf8");
  assert.match(androidBridge, /window\.addEventListener\("pi:ios-edge-back"/);
  const piApp = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "PersonalRelay.tsx"), "utf8");
  assert.match(piApp, /data-cw-id="pi-model-sheet-back"/);
  assert.match(piApp, /\[data-pi-settings-mobile\]:not\(\[data-pi-settings-page="index"\]\) \.sm-back/);

  // 4. SettingsRoute uses valid 5-tier z-index token and PhoneApp preloads MobileSettingsPage
  const settingsRoute = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "SettingsRoute.tsx"), "utf8");
  assert.match(settingsRoute, /z-\(--cw-pi-z-sheet\)/);
  assert.equal(settingsRoute.includes("--cw-pi-z-overlay"), false, "SettingsRoute must not reference undefined --cw-pi-z-overlay");
  const phoneApp = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "PhoneApp.tsx"), "utf8");
  assert.match(phoneApp, /preloadSettingsPage\("phone"\)/);

  // 5. Phone ModelSheetList resets subpage state on pick & ThinkingSegments honors prefers-reduced-motion
  const modelMenu = fs.readFileSync(path.join(ROOT, "ui", "src", "components", "pi", "composer", "PiModelMenu.tsx"), "utf8");
  assert.match(modelMenu, /data-cw-id="pi-model-sheet-back"/);
  assert.match(modelMenu, /motion-reduce:transition-none/);

  // 6. Live Activity syncs Web Fast model variant with amber bolt indicator & Asking phase (violet questionmark badge)
  const liveAttr = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiLiveActivityAttributes.swift"), "utf8");
  const livePlugin = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiLiveUpdatePlugin.swift"), "utf8");
  const liveWidget = fs.readFileSync(
    path.join(ROOT, "ios", "App", "PiLiveActivityExtension", "PiLiveActivityWidget.swift"),
    "utf8",
  );
  assert.match(liveAttr, /public var isFastModel: Bool/);
  assert.match(liveAttr, /case "asking": return "Asking"/);
  assert.match(livePlugin, /case "asking": return "asking"/);
  assert.match(livePlugin, /case "asking": return "Asking"/);
  assert.match(liveWidget, /state\.isFastModel/);
  assert.match(liveWidget, /bolt\.fill/);
  assert.match(liveWidget, /case "asking":/);
  assert.match(liveWidget, /questionmark\.circle\.fill/);
});

test("iOS native Cloud STT 16kHz PCM WAV recorder integrates cleanly with voice.ts and PiSpeechPlugin", async () => {
  const {
    base64ToUint8Array,
    encodePcm16Wav,
    isWavRecordingSupported,
    startWavRecording,
  } = await import("../ui/src/platform/voice.ts");

  // 1. Generate a valid 16kHz RIFF/WAVE sample and verify base64 round-trip decoding
  const pcm = new Float32Array(320); // 20ms at 16kHz
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.sin((i / 16000) * 440 * Math.PI * 2) * 0.25;
  const wavBytes = encodePcm16Wav(pcm, 16000);
  const wavBase64 = Buffer.from(wavBytes).toString("base64");
  const decoded = base64ToUint8Array(wavBase64);
  assert.equal(decoded.byteLength, wavBytes.byteLength);
  assert.equal(String.fromCharCode(decoded[0], decoded[1], decoded[2], decoded[3]), "RIFF");
  assert.equal(String.fromCharCode(decoded[8], decoded[9], decoded[10], decoded[11]), "WAVE");

  // 2. Behavioral test: on native iOS, startWavRecording delegates directly to Capacitor.Plugins.PiSpeech
  const listeners = new Map();
  let startedOpts = null;
  let cancelled = false;
  const origWindow = globalThis.window;
  globalThis.window = {
    location: { protocol: "capacitor:", host: "localhost", origin: "capacitor://localhost" },
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "ios",
      Plugins: {
        PiSpeech: {
          isAvailable: async () => ({ available: true, wavRecorder: true }),
          start: async () => ({ ok: true }),
          startWavRecording: async (opts) => {
            startedOpts = opts;
            return { ok: true };
          },
          stopWavRecording: async () => ({
            ok: true,
            base64: wavBase64,
            durationMs: 1450,
            mimeType: "audio/wav",
          }),
          cancelWavRecording: async () => {
            cancelled = true;
            return { ok: true };
          },
          addListener: async (event, cb) => {
            listeners.set(event, cb);
            return {
              remove: async () => {
                listeners.delete(event);
              },
            };
          },
        },
      },
    },
  };
  try {
    assert.equal(isWavRecordingSupported(), true);
    const levels = [];
    const durations = [];
    const session = await startWavRecording({
      maxDurationMs: 45_000,
      onLevel: (lvl) => levels.push(lvl),
      onDurationMs: (ms) => durations.push(ms),
    });
    assert.ok(session, "expected native iOS WAV recording session");
    assert.deepEqual(startedOpts, { maxDurationMs: 45_000 });
    listeners.get("wavLevel")?.({ level: 0.62, durationMs: 800 });
    assert.deepEqual(levels, [0.62]);
    assert.deepEqual(durations, [800]);

    const output = await session.stop();
    assert.ok(output, "expected WAV output blob on stop");
    assert.equal(output.mimeType, "audio/wav");
    assert.equal(output.durationMs, 1450);
    assert.equal(output.blob.size, wavBytes.byteLength);
    assert.equal(listeners.size, 0, "all native listeners must be cleaned up on stop");

    // Verify cancel path cleans up natively too
    const session2 = await startWavRecording();
    assert.ok(session2);
    session2.cancel();
    assert.equal(cancelled, true);
  } finally {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  }

  // 3. Static contract assertions on PiBridgeViewController.swift & ComposerContainer.tsx
  const bridgeVc = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiBridgeViewController.swift"), "utf8");
  assert.match(bridgeVc, /CAPPluginMethod\(name:\s*"isAvailable"/);
  assert.match(bridgeVc, /CAPPluginMethod\(name:\s*"startWavRecording"/);
  assert.match(bridgeVc, /CAPPluginMethod\(name:\s*"stopWavRecording"/);
  assert.match(bridgeVc, /CAPPluginMethod\(name:\s*"cancelWavRecording"/);
  assert.match(bridgeVc, /AVAudioRecorder/);
  assert.match(bridgeVc, /kAudioFormatLinearPCM/);
  assert.match(bridgeVc, /AVSampleRateKey:\s*16000\.0/);
  assert.match(bridgeVc, /AVAudioSession\.interruptionNotification/);
  assert.match(bridgeVc, /"wavLevel"/);
  assert.match(bridgeVc, /"wavAutoStop"/);
  assert.match(bridgeVc, /static func resolveSpeechLocaleIdentifier\(/);
  assert.match(bridgeVc, /Locale\.preferredLanguages/);
  assert.match(bridgeVc, /let explicit = raw\?\.trimmingCharacters\(in: \.whitespacesAndNewlines\) \?\? ""/);
  assert.match(bridgeVc, /if !explicit\.isEmpty \{\s*return explicit\s*\}/);
  assert.match(bridgeVc, /for candidate in preferredLanguages/);
  assert.match(bridgeVc, /split\(whereSeparator: \{ \$0 == "-" \|\| \$0 == "_" \}\)\.first/);
  assert.doesNotMatch(bridgeVc, /preferredLanguages\.first/);
  assert.doesNotMatch(bridgeVc, /system\.hasPrefix\(/);
  for (const [code, tag] of [
    ["zh", "zh-CN"],
    ["ja", "ja-JP"],
    ["ko", "ko-KR"],
    ["es", "es-ES"],
    ["fr", "fr-FR"],
    ["en", "en-US"],
  ]) {
    assert.match(
      bridgeVc,
      new RegExp(`case "${code}": return "${tag}"`),
      `resolveSpeechLocaleIdentifier must map exact ${code} -> ${tag}`,
    );
  }
  assert.match(bridgeVc, /return "en-US"/);
  const speechDeinitMatch = bridgeVc.match(/deinit \{\s*let timer = wavMeterTimer[\s\S]*?\n    \}/);
  assert.ok(speechDeinitMatch, "PiSpeechPlugin must guard wavMeterTimer invalidation in deinit");
  assert.match(speechDeinitMatch[0], /Thread\.isMainThread/);
  assert.match(speechDeinitMatch[0], /DispatchQueue\.main\.async/);
  assert.doesNotMatch(speechDeinitMatch[0], /DispatchQueue\.main\.async \{[\s\S]*?self\./);
  assert.match(bridgeVc, /Locale\(identifier: Self\.resolveSpeechLocaleIdentifier\(lang\)\)/);
  assert.equal(/lang\.isEmpty \? "en-US" : lang/.test(bridgeVc), false, "empty lang must follow system preferredLanguages before en-US fallback");
  assert.match(bridgeVc, /request\.append\(buffer\)/, "audio tap captures request directly to avoid cross-thread self.recognitionRequest race");
  assert.equal(/[\u4e00-\u9fff]/.test(bridgeVc), false, "PiBridgeViewController.swift must remain pure ASCII");

  const appPlist = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "Info.plist"), "utf8");
  const extPlist = fs.readFileSync(path.join(ROOT, "ios", "App", "PiLiveActivityExtension", "Info.plist"), "utf8");
  for (const [name, plist] of [["App", appPlist], ["PiLiveActivityExtension", extPlist]]) {
    assert.match(plist, /<key>CFBundleDevelopmentRegion<\/key>\s*<string>en<\/string>/, `${name} Info.plist development region must stay en`);
    assert.match(plist, /<key>CFBundleLocalizations<\/key>/, `${name} Info.plist must declare CFBundleLocalizations`);
    for (const loc of ["en", "zh-Hans", "ja", "ko", "es", "fr"]) {
      assert.match(plist, new RegExp(`<string>${loc}</string>`), `${name} Info.plist missing localization ${loc}`);
    }
  }

  const composer = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "ComposerContainer.tsx"), "utf8");
  assert.match(composer, /data-stt-mode=\{dictation\.mode\}/);
  assert.match(composer, /hapticImpact\("light"\)/);
  assert.match(composer, /hapticWarning\(\)/);
});

test("iOS ChatGPT-style mobile chrome: smoky obsidian/pearl adaptive canvas, floating dock, and frosted drawer", () => {
  const bridgeVc = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiBridgeViewController.swift"), "utf8");
  assert.match(bridgeVc, /red:\s*0\.0,\s*green:\s*0\.0,\s*blue:\s*0\.0/);
  assert.match(bridgeVc, /242\.0 \/ 255\.0/);
  assert.equal(/[\u3400-\u9fff\uf900-\ufaff]/.test(bridgeVc), false, "PiBridgeViewController.swift must contain zero CJK characters");

  const listHome = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "mobile", "MobileListHome.tsx"), "utf8");
  assert.match(listHome, /pm-home-nav/);
  assert.match(listHome, /pm-home-dock/);
  assert.match(listHome, /pm-new-pill/);
  assert.match(listHome, /pm-dock-capsule/);
  assert.match(listHome, /IconCompose/);
  assert.match(listHome, /IconHome/);
  assert.match(listHome, /IconGrid/);

  const drawer = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "mobile", "MobileDrawerNav.tsx"), "utf8");
  assert.match(drawer, /IconCompose/);

  const mobileCss = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "mobile", "mobile.css"), "utf8");
  assert.match(mobileCss, /--pm-ambient-bg:\s*#111111;/);
  assert.match(mobileCss, /--pm-ambient-bg:\s*#f5f6f8;/);
  assert.match(mobileCss, /--pm-azure:\s*#00a6f0;/);
  assert.match(mobileCss, /-webkit-tap-highlight-color:\s*transparent;/);

  const piApp = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "PiApp.tsx"), "utf8");
  assert.match(piApp, /document\.documentElement\.dataset\.piPlatform = "ios"/);

  const indexCss = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "styles", "index.css"), "utf8");
  assert.match(indexCss, /@import "\.\/ios-chatgpt\.css";/);

  const iosCss = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "styles", "ios-chatgpt.css"), "utf8");
  assert.match(iosCss, /:root\[data-pi-platform="ios"\]\[data-pi-theme="dark"\]/);
  assert.match(iosCss, /:root\[data-pi-platform="ios"\]\[data-pi-theme="light"\]/);
  assert.match(iosCss, /\[data-slot="pi-follow-up-composer"\]\[data-layered="false"\]/);
  assert.match(iosCss, /\[data-pi-settings-mobile\] \.sm-card/);
  assert.match(iosCss, /\[data-pi-sheet-card\]/);
  assert.match(iosCss, /\[data-pi-login-card\]/);
  assert.match(iosCss, /prefers-reduced-motion: reduce/);
});

test("mobile composer shows truncated model name, TranscriptContainer surfaces live auto-retry & cold-start launch states", async () => {
  const { markSessionLaunching, clearSessionLaunching } = await import("../ui/src/pi/model/sessionLaunch.ts");
  assert.equal(typeof markSessionLaunching, "function");
  assert.equal(typeof clearSessionLaunching, "function");

  const composer = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "composer", "PiFollowUpComposer.tsx"),
    "utf8",
  );
  assert.match(composer, /data-slot="pi-composer-model-label"/);
  assert.match(composer, /w-\[132px\]/);
  assert.match(composer, /w-\[164px\]/);
  assert.match(composer, /max-w-\[240px\]/);
  assert.match(composer, /truncate/);

  const streamLines = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "conversation", "PiStreamLines.tsx"),
    "utf8",
  );
  assert.match(streamLines, /export function PiRunningLine[\s\S]*?<Shimmer on=\{!isStatic\}>\{label\}<\/Shimmer>/);

  const transcript = fs.readFileSync(
    path.join(ROOT, "ui", "src", "pi", "containers", "TranscriptContainer.tsx"),
    "utf8",
  );
  assert.match(transcript, /runningLabel=\{runningLabel\}/);
  assert.match(transcript, /runningTone=\{runningTone\}/);
  assert.match(transcript, /runningDetail=\{runningDetail\}/);
  assert.match(transcript, /lazySendPhaseText\(activeLazySend\.phase\)/);
  assert.match(transcript, /relay\.autoRetry/);
  assert.match(transcript, /Retrying \(\$\{activeRetry\.attempt\}\/\$\{activeRetry\.maxAttempts\}\)…/);
  assert.match(transcript, /relay\.activity/);
  assert.match(transcript, /useSessionLaunching\(roomId\)/);

  assert.match(streamLines, /data-pi-part="retry-line"/);
  assert.match(streamLines, /data-pi-part="retry-cancel"/);
  assert.equal(/pi-retry-spin|pi-retry-bar/.test(streamLines), false, "retry row stays calm without flashy spin/bar animations");
  assert.match(transcript, /onCancelRunning=/);
  assert.match(transcript, /relay\.abort\(\)/);

  const streamCss = fs.readFileSync(
    path.join(ROOT, "ui", "src", "components", "pi", "conversation", "stream.css"),
    "utf8",
  );
  assert.equal(/pi-retry-spin|pi-retry-sweep/.test(streamCss), false);

  const useRelay = fs.readFileSync(path.join(ROOT, "ui", "src", "relay", "useRelay.ts"), "utf8");
  assert.match(useRelay, /case "auto_retry_start":[\s\S]{0,400}setAutoRetry\(autoRetryStateOf\(event\)\)/);
  assert.equal(/auto_retry_start[\s\S]{0,400}setNotice\(/.test(useRelay), false, "no top retry notices");
  assert.equal(/auto_retry_end[\s\S]{0,200}setNotice\(/.test(useRelay), false, "no top retry outcome notices");
  assert.match(useRelay, /autoRetryActivityText/);

  const newSess = fs.readFileSync(
    path.join(ROOT, "ui", "src", "pi", "containers", "NewSessionContainer.tsx"),
    "utf8",
  );
  assert.match(newSess, /markSessionLaunching\(id\)/);
  assert.match(newSess, /clearSessionLaunching\(id\)/);

  const phoneApp = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "PhoneApp.tsx"), "utf8");
  assert.equal(/top:\s*`calc\(var\(--cw-pi-safe-top/.test(phoneApp), false, "no floating top notice banner on mobile");
  assert.match(phoneApp, /data-pi-notice-placement="inline-dock"/);
  assert.match(phoneApp, /data-pi-notice-placement="bottom"/);

  const hub = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "DeviceHubContainer.tsx"), "utf8");
  const phoneHub = hub.slice(hub.indexOf('if (variant === "phone")'), hub.indexOf('return (\n    <div className="pi-hub-surface'));
  assert.equal(phoneHub.includes("notice={"), false, "no top notice prop on phone DeviceHub");
  assert.match(phoneHub, /data-pi-notice-placement="inline-dock"/);

  const iosCss = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "styles", "ios-chatgpt.css"), "utf8");
  assert.match(iosCss, /\[data-pi-notice\]\[data-variant="phone"\]/);
});

test("iPadOS & iPad mini upgrade: PiWindowMetricsPlugin, UIKeyCommand HUD, scoped compact CSS, and Info.plist multitasking", () => {
  // Info.plist must never lock iPad into fullscreen-only mode
  const plist = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "Info.plist"), "utf8");
  assert.equal(/UIRequiresFullScreen[\s\S]{0,60}<true\/>/.test(plist), false, "UIRequiresFullScreen must not be true");
  assert.match(plist, /CFBundleIcons~ipad/);
  assert.match(plist, /AppIcon76x76/);
  assert.match(plist, /AppIcon83\.5x83\.5/);
  assert.match(plist, /NSSupportsLiveActivities/);
  assert.match(plist, /UISupportedInterfaceOrientations~ipad[\s\S]{0,120}UIInterfaceOrientationLandscapeLeft/, "iPad prefers Landscape first");
  assert.equal(/UIApplicationSupportsMultipleScenes[\s\S]{0,60}<true\/>/.test(plist), false, "Multiple Scenes deferred to M4");
  assert.match(plist, /<key>UIApplicationSceneManifest<\/key>/, "iOS 27 SDK requires UIApplicationSceneManifest");
  assert.match(plist, /<key>UISceneDelegateClassName<\/key>\s*<string>\$\(PRODUCT_MODULE_NAME\)\.SceneDelegate<\/string>/);

  const appDelegateScene = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "AppDelegate.swift"), "utf8");
  assert.match(appDelegateScene, /class SceneDelegate:\s*UIResponder,\s*UIWindowSceneDelegate/);
  assert.match(appDelegateScene, /configurationForConnecting/);

  const pbx = fs.readFileSync(path.join(ROOT, "ios", "App", "App.xcodeproj", "project.pbxproj"), "utf8");
  assert.match(pbx, /PiWindowMetricsPlugin\.swift in Sources/);
  assert.match(pbx, /TARGETED_DEVICE_FAMILY = "1,2"/);
  assert.equal(/IPHONEOS_DEPLOYMENT_TARGET = 14\.0;/.test(pbx), false, "Xcode 27.3 rejects deployment target below 15.0");
  assert.match(pbx, /IPHONEOS_DEPLOYMENT_TARGET = 15\.0;/);

  const metricsSwift = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiWindowMetricsPlugin.swift"), "utf8");
  assert.equal(/[\u3400-\u9fff\uf900-\ufaff]/.test(metricsSwift), false, "PiWindowMetricsPlugin.swift must be pure ASCII");
  const metricsSwiftCode = metricsSwift.replace(/\/\/[^\n]*/g, "");
  assert.equal(/UIScreen\.main\.bounds/.test(metricsSwiftCode), false, "must use view.bounds, never UIScreen.main.bounds");
  assert.match(metricsSwift, /public let jsName = "PiWindowMetrics"/);
  assert.match(metricsSwift, /notifyListeners\("windowMetricsChange"/);
  assert.match(metricsSwift, /view\.convert\(keyboardScreenFrame, from: nil\)/);
  assert.match(metricsSwift, /view\.bounds\.intersection\(kbInView\)/);
  assert.match(metricsSwift, /GCKeyboardDidConnect/);
  assert.match(metricsSwift, /"slide-over"/);
  assert.match(metricsSwift, /"stage-manager"/);

  const bridgeVc = fs.readFileSync(path.join(ROOT, "ios", "App", "App", "PiBridgeViewController.swift"), "utf8");
  assert.equal(/[\u3400-\u9fff\uf900-\ufaff]/.test(bridgeVc), false, "PiBridgeViewController.swift must be pure ASCII");
  assert.match(bridgeVc, /registerPluginInstance\(metrics\)/);
  assert.match(bridgeVc, /currentFormFactorIsCompact\(for: view\)/);
  assert.match(bridgeVc, /override open var keyCommands: \[UIKeyCommand\]\?/);
  assert.match(bridgeVc, /pi:native-shortcut/);
  assert.match(bridgeVc, /keyboardWillChangeFrameNotification/);

  // Phone-only rules in ios-chatgpt.css must be scoped strictly to compact form factor
  const iosCss = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "styles", "ios-chatgpt.css"), "utf8");
  assert.match(iosCss, /\[data-pi-platform="ios"\]\[data-pi-form-factor="compact"\] \[data-slot="pi-follow-up-composer"\]\[data-layered="false"\]/);
  assert.match(iosCss, /\[data-pi-platform="ios"\]\[data-pi-form-factor="compact"\] \[data-pi-settings-mobile\] \.sm-card/);

  const tabletCss = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "tablet", "tablet-ios.css"), "utf8");
  assert.match(tabletCss, /\[data-pi-form-factor\^="tablet"\]/);
  assert.match(tabletCss, /\[data-pi-form-factor="dual-pane"\]/);
  assert.match(tabletCss, /\[data-pi-form-factor="tablet-compact"\]/);
  assert.match(tabletCss, /\[data-pi-form-factor="tablet-workstation"\]/);
  assert.match(tabletCss, /\[data-pi-part="pane-tabs"\]/);
  assert.match(tabletCss, /--pi-kb-inset/);
  assert.match(tabletCss, /any-pointer: fine/);

  const desktopApp = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "containers", "DesktopApp.tsx"), "utf8");
  assert.match(desktopApp, /sidebarOverlayOnly/);
  assert.match(desktopApp, /IPAD_PANE_DISMISSED_KEY/);
  assert.match(desktopApp, /iosLandscapePane/);

  const indexCss = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "styles", "index.css"), "utf8");
  assert.match(indexCss, /@import "\.\.\/tablet\/tablet-ios\.css";/);

  const piApp = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "PiApp.tsx"), "utf8");
  assert.match(piApp, /useFormFactor\(\)/);
  const connected = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "PersonalRelay.tsx"), "utf8");
  assert.match(connected, /pi:native-shortcut/);
});
