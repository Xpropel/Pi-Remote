#!/usr/bin/env node
/**
 * Native macOS iOS `.ipa` builder for Pi-Remote (Capacitor v7 + SwiftPM, ZERO Docker, ZERO CocoaPods!).
 *
 * Pipeline:
 *   1. Sync `MARKETING_VERSION` & `CURRENT_PROJECT_VERSION` in `ios/App/App.xcodeproj/project.pbxproj`
 *      from root `package.json`
 *   2. Generate PWA + Android + iOS AppIcon (1024x1024 RGB) & Splash imageset
 *   3. Build Web UI (`cd ui && npm run build`) unless `--skip-ui`
 *   4. Sync web bundle & SwiftPM plugins into `ios/` (`cd ui && npx cap sync ios`)
 *   5. Compile arm64 iOS app bundle with `xcodebuild` (`CODE_SIGNING_ALLOWED=NO` by default so no
 *      paid Apple Developer account is required; pass `--simulator` for iOS Simulator build)
 *   6. Package clean unsigned `.ipa` (`Payload/App.app`) to `dist/Pi-Remote-v<version>-ios-unsigned.ipa`
 *   7. Verify arm64 Mach-O binary (`lipo -info`), `Info.plist` metadata (`plutil`), and bundled web assets
 *
 * The resulting unsigned `.ipa` can be installed on any iPhone via SideStore, AltStore, Sideloadly,
 * ESign / Feather (with user's own certificate), TrollStore, or opened in Xcode (`ios/App/App.xcodeproj`)
 * to deploy directly with a free Apple ID.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const UI_DIR = path.join(ROOT, "ui");
const IOS_DIR = path.join(ROOT, "ios");
const IOS_APP_DIR = path.join(IOS_DIR, "App");
const DIST_DIR = path.join(ROOT, "dist");

function runOrFail(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

function runCapture(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}\n${res.stderr || res.stdout}`);
  }
  return (res.stdout || "").trim();
}

function syncIosXcodeVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version || "").trim());
  if (!match) return { marketing: "2.2.0", buildNum: 20200 };
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const buildNum = major * 10000 + minor * 100 + patch;
  const marketing = `${major}.${minor}.${patch}`;

  const pbxprojPath = path.join(IOS_APP_DIR, "App.xcodeproj", "project.pbxproj");
  if (fs.existsSync(pbxprojPath)) {
    const raw = fs.readFileSync(pbxprojPath, "utf8");
    const updated = raw
      .replace(/(MARKETING_VERSION\s*=\s*)[^;]+;/g, `$1${marketing};`)
      .replace(/(CURRENT_PROJECT_VERSION\s*=\s*)[^;]+;/g, `$1${buildNum};`);
    if (updated !== raw) {
      fs.writeFileSync(pbxprojPath, updated, "utf8");
      console.log(`Synced ios/App/App.xcodeproj/project.pbxproj -> MARKETING_VERSION=${marketing}, CURRENT_PROJECT_VERSION=${buildNum}`);
    }
  }

  // Keep PiLiveActivityExtension Info.plist version strictly matched to host App.app
  const extPlistPath = path.join(IOS_APP_DIR, "PiLiveActivityExtension", "Info.plist");
  if (fs.existsSync(extPlistPath)) {
    const rawExt = fs.readFileSync(extPlistPath, "utf8");
    const updatedExt = rawExt
      .replace(/(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]+(<\/string>)/, `$1${marketing}$2`)
      .replace(/(<key>CFBundleVersion<\/key>\s*<string>)[^<]+(<\/string>)/, `$1${buildNum}$2`);
    if (updatedExt !== rawExt) {
      fs.writeFileSync(extPlistPath, updatedExt, "utf8");
    }
  }

  return { marketing, buildNum };
}

function main() {
  if (process.platform !== "darwin") {
    throw new Error("Building the iOS app requires macOS with Xcode installed.");
  }
  if (!fs.existsSync(path.join(IOS_APP_DIR, "App.xcodeproj"))) {
    throw new Error("ios/App/App.xcodeproj not found.");
  }

  const isDebug = process.argv.includes("--debug");
  const isSimulator = process.argv.includes("--simulator");
  const skipUi = process.argv.includes("--skip-ui");
  const configuration = isDebug ? "Debug" : "Release";
  const sdk = isSimulator ? "iphonesimulator" : "iphoneos";

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const version = pkg.version || "0.0.0";
  syncIosXcodeVersion(version);

  console.log("[1/6] Generating PWA, Android & iOS icons/splash...");
  runOrFail(process.execPath, [path.join(ROOT, "scripts", "generate-app-icons.mjs")], { cwd: ROOT });

  if (!skipUi) {
    console.log("[2/6] Typechecking & building Web UI...");
    runOrFail("npm", ["run", "build"], { cwd: UI_DIR });
  } else {
    console.log("[2/6] Skipping UI build (--skip-ui)");
  }

  console.log("[3/6] Syncing web bundle & SwiftPM plugins into ios/...");
  runOrFail("npx", ["cap", "sync", "ios"], { cwd: UI_DIR });

  // On iOS, the WebView must overlay the status bar edge-to-edge so Light/Dark
  // surfaces extend seamlessly behind the Dynamic Island and env(safe-area-inset-top)
  // positions top chrome cleanly (avoiding Capacitor StatusBar's solid black strip).
  const iosCapConfigPath = path.join(IOS_APP_DIR, "App", "capacitor.config.json");
  if (fs.existsSync(iosCapConfigPath)) {
    const capJson = JSON.parse(fs.readFileSync(iosCapConfigPath, "utf8"));
    capJson.plugins = capJson.plugins || {};
    capJson.plugins.StatusBar = { ...(capJson.plugins.StatusBar || {}), overlaysWebView: true };
    fs.writeFileSync(iosCapConfigPath, `${JSON.stringify(capJson, null, "\t")}\n`, "utf8");
  }

  const derivedData = path.join(IOS_DIR, "DerivedData");
  const symroot = path.join(derivedData, "Build", "Products");
  const objroot = path.join(derivedData, "Build", "Intermediates");
  console.log(`[4/6] Building iOS ${configuration} (${sdk}, unsigned arm64) with Xcode...`);
  const xcodeArgs = [
    "-project",
    path.join(IOS_APP_DIR, "App.xcodeproj"),
    "-target",
    "App",
    "-configuration",
    configuration,
    "-sdk",
    sdk,
    `SYMROOT=${symroot}`,
    `OBJROOT=${objroot}`,
    ...(isSimulator
      ? process.arch === "arm64"
        ? ["ARCHS=arm64", "ONLY_ACTIVE_ARCH=YES"]
        : []
      : ["ARCHS=arm64", "ONLY_ACTIVE_ARCH=NO"]),
    "CODE_SIGNING_ALLOWED=NO",
    "CODE_SIGNING_REQUIRED=NO",
    "CODE_SIGN_IDENTITY=",
    "DEVELOPMENT_TEAM=",
    "build",
  ];
  runOrFail("xcodebuild", xcodeArgs, { cwd: IOS_APP_DIR });

  const builtApp = path.join(symroot, `${configuration}-${sdk}`, "App.app");
  if (!fs.existsSync(builtApp)) {
    throw new Error(`Expected built .app bundle not found at ${builtApp}`);
  }

  // Copy pre-rendered iOS RGB app icons & obsidian splash PNGs into the app bundle root
  const iosResDir = path.join(IOS_APP_DIR, "App", "Resources");
  if (fs.existsSync(iosResDir)) {
    for (const entry of fs.readdirSync(iosResDir)) {
      if (entry.endsWith(".png")) {
        fs.copyFileSync(path.join(iosResDir, entry), path.join(builtApp, entry));
      }
    }
  }

  const extBin = path.join(builtApp, "PlugIns", "PiLiveActivityExtension.appex", "PiLiveActivityExtension");
  if (!fs.existsSync(extBin)) {
    throw new Error(`Expected embedded Live Activity extension binary not found at ${extBin}`);
  }

  if (isSimulator) {
    // Ad-hoc sign frameworks, WidgetKit Live Activity extension, and host App.app
    // so iOS Simulator's SpringBoard & chronod load Dynamic Island Live Activities cleanly.
    const fwDir = path.join(builtApp, "Frameworks");
    if (fs.existsSync(fwDir)) {
      for (const entry of fs.readdirSync(fwDir)) {
        const fwPath = path.join(fwDir, entry);
        runOrFail("codesign", ["--force", "--sign", "-", fwPath]);
      }
    }
    const appexDir = path.join(builtApp, "PlugIns", "PiLiveActivityExtension.appex");
    if (fs.existsSync(appexDir)) {
      runOrFail("codesign", ["--force", "--sign", "-", appexDir]);
    }
    runOrFail("codesign", ["--force", "--sign", "-", builtApp]);
    console.log(`\niOS Simulator .app ready: ${builtApp}`);
    return;
  }

  console.log("[5/6] Packaging unsigned .ipa (Payload/App.app)...");
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const suffix = isDebug ? "debug-unsigned" : "unsigned";
  const outName = `Pi-Remote-v${version}-ios-${suffix}.ipa`;
  const outIpa = path.join(DIST_DIR, outName);
  fs.rmSync(outIpa, { force: true });

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-ipa-"));
  try {
    const payloadDir = path.join(stageDir, "Payload");
    fs.mkdirSync(payloadDir, { recursive: true });
    // Use ditto so symlinks, frameworks, and executable bits inside App.app are preserved faithfully
    runOrFail("ditto", [builtApp, path.join(payloadDir, "App.app")]);
    runOrFail("zip", ["-qry", outIpa, "Payload"], { cwd: stageDir });
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  const sizeMb = (fs.statSync(outIpa).size / (1024 * 1024)).toFixed(2);
  console.log(`[6/6] Verifying IPA (${outName}, ${sizeMb} MB)...`);

  const binPath = path.join(builtApp, "App");
  const archInfo = runCapture("lipo", ["-info", binPath]);
  if (!/\barm64\b/.test(archInfo)) {
    throw new Error(`Expected arm64 iOS executable, got: ${archInfo}`);
  }
  console.log(`  Binary:    ${archInfo}`);
  if (extBin) {
    const extArch = runCapture("lipo", ["-info", extBin]);
    if (!/\barm64\b/.test(extArch)) {
      throw new Error(`Expected arm64 Live Activity extension, got: ${extArch}`);
    }
    console.log(`  Extension: ${extArch}`);
  }

  const plistJson = JSON.parse(runCapture("plutil", ["-convert", "json", "-o", "-", path.join(builtApp, "Info.plist")]));
  console.log(
    `  Bundle:    id=${plistJson.CFBundleIdentifier} name="${plistJson.CFBundleDisplayName}" version=${plistJson.CFBundleShortVersionString} (${plistJson.CFBundleVersion}) minOS=${plistJson.MinimumOSVersion} liveActivities=${Boolean(plistJson.NSSupportsLiveActivities)}`,
  );
  if (plistJson.CFBundleIdentifier !== "com.piremote.app") {
    throw new Error(`Unexpected CFBundleIdentifier: ${plistJson.CFBundleIdentifier}`);
  }
  if (!fs.existsSync(path.join(builtApp, "public", "index.html"))) {
    throw new Error("Bundled web assets missing: App.app/public/index.html");
  }
  if (!plistJson.NSAppTransportSecurity?.NSAllowsArbitraryLoads) {
    throw new Error("ATS NSAllowsArbitraryLoads missing from built Info.plist");
  }
  if (!plistJson.NSCameraUsageDescription) {
    throw new Error("NSCameraUsageDescription missing from built Info.plist");
  }

  console.log(`\niOS unsigned IPA ready: ${outIpa} (${sizeMb} MB)`);
  console.log(`Sideload with: SideStore / AltStore / Sideloadly / Feather / ESign / TrollStore`);
  console.log(`Or open in Xcode: open "${path.join(IOS_APP_DIR, "App.xcodeproj")}"`);
}

main();
