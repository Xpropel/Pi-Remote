#!/usr/bin/env node
/**
 * Native local Android APK builder for Pi-Remote (ZERO Docker!).
 *
 * Pipeline:
 *   1. Generate PWA + Android launcher/notification icons
 *   2. Build UI (`cd ui && npx tsc -b && npm run build`)
 *   3. Sync web bundle & plugins into `android/` (`npx cap sync android`)
 *   4. Auto-locate JDK 21 (or 17) & Android SDK root
 *   5. Run Gradle (`assembleDebug` by default, or `assembleRelease` with `--release`)
 *   6. Label unsigned release builds explicitly. Sign and pin-check them in
 *      a separate step with scripts/sign-android.mjs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const UI_DIR = path.join(ROOT, "ui");
const ANDROID_DIR = path.join(ROOT, "android");
const DIST_DIR = path.join(ROOT, "dist");

function runOrFail(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

function findJavaHome() {
  if (process.env.PI_ANDROID_JAVA_HOME && fs.existsSync(process.env.PI_ANDROID_JAVA_HOME)) {
    return process.env.PI_ANDROID_JAVA_HOME;
  }
  const candidates = [
    "/Library/Java/JavaVirtualMachines/jdk-21.jdk/Contents/Home",
    "/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home",
    "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home",
    "/Library/Java/JavaVirtualMachines/jdk-17.jdk/Contents/Home",
    "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home",
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "bin", "java"))) return dir;
  }
  if (process.platform === "darwin") {
    for (const ver of ["21", "17"]) {
      const r = spawnSync("/usr/libexec/java_home", ["-v", ver], { encoding: "utf8" });
      if (r.status === 0 && r.stdout.trim() && fs.existsSync(r.stdout.trim())) {
        return r.stdout.trim();
      }
    }
  }
  return process.env.JAVA_HOME || "";
}

function findAndroidSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    "/opt/homebrew/share/android-commandlinetools",
    "/usr/local/share/android-commandlinetools",
    path.join(os.homedir(), "Library", "Android", "sdk"),
    path.join(os.homedir(), "Android", "Sdk"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "platforms"))) return dir;
  }
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return "";
}

function findBuildTool(sdkRoot, toolName) {
  const btDir = path.join(sdkRoot, "build-tools");
  if (!fs.existsSync(btDir)) return "";
  const versions = fs.readdirSync(btDir).sort().reverse();
  for (const v of versions) {
    const p = path.join(btDir, v, toolName);
    if (fs.existsSync(p)) return p;
  }
  return "";
}

function syncAndroidGradleVersion(version) {
  const gradlePath = path.join(ANDROID_DIR, "app", "build.gradle");
  if (!fs.existsSync(gradlePath)) return;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version || "").trim());
  if (!match) return;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const versionCode = major * 10000 + minor * 100 + patch;
  const versionName = `${major}.${minor}.${patch}`;
  const raw = fs.readFileSync(gradlePath, "utf8");
  const updated = raw
    .replace(/(versionCode\s+)\d+/, `$1${versionCode}`)
    .replace(/(versionName\s+")[^"]+(")/, `$1${versionName}$2`);
  if (updated !== raw) {
    fs.writeFileSync(gradlePath, updated, "utf8");
    console.log(`Synced android/app/build.gradle -> versionName="${versionName}", versionCode=${versionCode}`);
  }
}

function main() {
  const isRelease = process.argv.includes("--release");
  const skipUi = process.argv.includes("--skip-ui");
  const parallel = process.argv.includes("--parallel");
  const variant = isRelease ? (parallel ? "parallel" : "release") : (parallel ? "parallel-debug" : "debug");

  if (!fs.existsSync(ANDROID_DIR)) {
    throw new Error("android/ project not found. Run `(cd ui && npx cap add android)` first.");
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const version = pkg.version || "0.0.0";
  syncAndroidGradleVersion(version);

  console.log("[1/5] Generating PWA & Android icons...");
  runOrFail(process.execPath, [path.join(ROOT, "scripts", "generate-app-icons.mjs")], { cwd: ROOT });

  if (!skipUi) {
    console.log("[2/5] Typechecking & building Web UI...");
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    runOrFail(npmBin, ["run", "build"], { cwd: UI_DIR });
  } else {
    console.log("[2/5] Skipping UI build (--skip-ui)");
  }

  console.log("[3/5] Syncing web bundle & Capacitor plugins into android/...");
  const npxBin = process.platform === "win32" ? "npx.cmd" : "npx";
  runOrFail(npxBin, ["cap", "sync", "android"], { cwd: UI_DIR });

  const javaHome = findJavaHome();
  const sdkRoot = findAndroidSdk();
  if (!sdkRoot) {
    throw new Error(
      "Android SDK not found. Set ANDROID_HOME or install `brew install --cask android-commandlinetools`.",
    );
  }
  console.log(`[4/5] Building Android ${variant} APK (JAVA_HOME=${javaHome || "default"}, ANDROID_HOME=${sdkRoot})...`);

  const env = {
    ...process.env,
    ANDROID_HOME: sdkRoot,
    ANDROID_SDK_ROOT: sdkRoot,
    ...(javaHome ? { JAVA_HOME: javaHome, PATH: `${path.join(javaHome, "bin")}${path.delimiter}${process.env.PATH || ""}` } : {}),
  };

  const gradlew = process.platform === "win32" ? path.join(ANDROID_DIR, "gradlew.bat") : path.join(ANDROID_DIR, "gradlew");
  const gradleTask = isRelease ? "assembleRelease" : "assembleDebug";
  runOrFail(gradlew, [gradleTask, "--no-daemon", `-PpiRemoteParallel=${parallel}`], { cwd: ANDROID_DIR, env });

  const apkRel = isRelease
    ? path.join("app", "build", "outputs", "apk", "release", "app-release-unsigned.apk")
    : path.join("app", "build", "outputs", "apk", "debug", "app-debug.apk");
  const builtApk = path.join(ANDROID_DIR, apkRel);
  if (!fs.existsSync(builtApk)) {
    throw new Error(`Expected APK not found at ${builtApk}`);
  }

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const outName = `Pi-Remote-v${version}-android-${variant}${isRelease ? "-unsigned" : ""}.apk`;
  const outApk = path.join(DIST_DIR, outName);
  fs.copyFileSync(builtApk, outApk);
  const sizeMb = (fs.statSync(outApk).size / (1024 * 1024)).toFixed(2);

  console.log(`[5/5] Verifying APK (${outName}, ${sizeMb} MB)...`);
  const apksigner = findBuildTool(sdkRoot, process.platform === "win32" ? "apksigner.bat" : "apksigner");
  if (!isRelease && apksigner) {
    runOrFail(apksigner, ["verify", "--print-certs", outApk], { env });
  }
  const aapt2 = findBuildTool(sdkRoot, process.platform === "win32" ? "aapt2.exe" : "aapt2");
  if (aapt2) {
    const info = spawnSync(aapt2, ["dump", "badging", outApk], { encoding: "utf8", env });
    if (info.status === 0) {
      const lines = info.stdout.split("\n").filter((l) => /^(package:|sdkVersion:|targetSdkVersion:|application-label:)/.test(l));
      for (const l of lines) console.log("  " + l);
    }
  }

  console.log(`\nAndroid APK ready: ${outApk} (${sizeMb} MB)`);
  if (isRelease) console.log(`Unsigned. Sign with node scripts/sign-android.mjs${parallel ? " --parallel" : ""}`);
  else console.log(`Install via USB:   adb install -r "${outApk}"`);
}

main();
