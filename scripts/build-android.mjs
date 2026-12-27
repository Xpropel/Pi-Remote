#!/usr/bin/env node
// Check local prerequisites before generating icons, syncing Capacitor or
// touching the version file. Signing a release is always a separate step.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { inspectAndroid, checkBuiltPackage } from "./android-toolchain.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const UI_DIR = path.join(ROOT, "ui");
const ANDROID_DIR = path.join(ROOT, "android");
const DIST_DIR = path.join(ROOT, "dist");

/** @param {string} cmd @param {string[]} args @param {import("node:child_process").SpawnSyncOptions} [opts] */
function runOrFail(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

// Windows batch launchers require cmd.exe. Use only fixed command names
// and build flags, and keep workspace paths in cwd instead of the command.
/** @param {string} cmd @param {string[]} args @param {string} cwd @param {NodeJS.ProcessEnv} env */
function launch(cmd, args, cwd, env) {
  if (process.platform === "win32") {
    runOrFail("cmd.exe", ["/d", "/c", cmd, ...args], { cwd, env });
  } else runOrFail(cmd, args, { cwd, env });
}

/** @param {string} version */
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
  const { values } = parseArgs({ options: {
    check: { type: "boolean" }, release: { type: "boolean" },
    "skip-ui": { type: "boolean" }, parallel: { type: "boolean" },
  } });
  const isRelease = !!values.release;
  const skipUi = !!values["skip-ui"];
  const parallel = !!values.parallel;
  const variant = isRelease ? (parallel ? "parallel" : "release") : (parallel ? "parallel-debug" : "debug");

  if (!fs.existsSync(ANDROID_DIR)) {
    throw new Error("android/ project not found. Run `(cd ui && npx cap add android)` first.");
  }

  const { javaHome, sdkRoot, java, platform, tools, cap, wrapper, problems } = inspectAndroid(ROOT, { skipUi });
  if (problems.length || !tools) throw new Error(problems.map(problem => "- " + problem).join("\n"));
  console.log(`Android build inputs ready. JDK ${java}, SDK ${platform}, Build Tools ${tools.version}.`);
  if (values.check) return;

  const env = {
    ...process.env, ANDROID_HOME: sdkRoot, ANDROID_SDK_ROOT: sdkRoot, JAVA_HOME: javaHome,
    PATH: `${path.join(javaHome, "bin")}${path.delimiter}${process.env.PATH || ""}`,
  };
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const version = pkg.version || "0.0.0";
  syncAndroidGradleVersion(version);

  console.log("[1/5] Generating PWA & Android icons...");
  runOrFail(process.execPath, [path.join(ROOT, "scripts", "generate-app-icons.mjs"), "--android-only"], { cwd: ROOT });

  if (!skipUi) {
    console.log("[2/5] Typechecking & building Web UI...");
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    launch(npmBin, ["run", "build"], UI_DIR, env);
  } else {
    console.log("[2/5] Skipping UI build (--skip-ui)");
  }

  console.log("[3/5] Syncing web bundle & Capacitor plugins into android/...");
  runOrFail(process.execPath, [cap, "sync", "android"], { cwd: UI_DIR, env });

  console.log(`[4/5] Building Android ${variant} APK...`);
  const gradlew = process.platform === "win32" ? wrapper : path.join(ANDROID_DIR, wrapper);
  const buildType = isRelease ? "Release" : "Debug";
  // Incremental APK updates can leave large gaps when DEX or assets change.
  // Rebuild just the final container, retaining expensive compilation caches.
  launch(gradlew, [`:app:package${buildType}`, "--rerun", `:app:assemble${buildType}`,
    "--no-daemon", `-PpiRemoteParallel=${parallel}`], ANDROID_DIR, env);

  const apkRel = isRelease
    ? path.join("app", "build", "outputs", "apk", "release", "app-release-unsigned.apk")
    : path.join("app", "build", "outputs", "apk", "debug", "app-debug.apk");
  const builtApk = path.join(ANDROID_DIR, apkRel);
  if (!fs.existsSync(builtApk)) {
    throw new Error(`Expected APK not found at ${builtApk}`);
  }

  const outName = `Pi-Remote-v${version}-android-${variant}${isRelease ? "-unsigned" : ""}.apk`;
  const outApk = path.join(DIST_DIR, outName);
  const sizeMb = (fs.statSync(builtApk).size / (1024 * 1024)).toFixed(2);

  console.log(`[5/5] Verifying APK (${outName}, ${sizeMb} MB)...`);
  if (!isRelease) {
    runOrFail(path.join(javaHome, "bin", process.platform === "win32" ? "java.exe" : "java"),
      ["-jar", tools.signer, "verify", builtApk], { env });
  }
  const info = spawnSync(tools.aapt, ["dump", "badging", builtApk], { encoding: "utf8", env, maxBuffer: 8 * 1024 * 1024 });
  if (info.status !== 0) throw new Error("Cannot inspect the APK with aapt2. Check Android SDK Build Tools.");
  checkBuiltPackage(info.stdout, version, parallel, !isRelease);
  const lines = info.stdout.split("\n").filter(line => /^(package:|sdkVersion:|targetSdkVersion:|application-label:)/.test(line));
  for (const line of lines) console.log("  " + line);

  // Keep the previous artifact intact on failed verification or copy.
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const stage = fs.mkdtempSync(path.join(DIST_DIR, ".android-"));
  try {
    const file = path.join(stage, outName);
    fs.copyFileSync(builtApk, file);
    fs.renameSync(file, outApk);
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }

  console.log(`\nAndroid APK ready: ${outApk} (${sizeMb} MB)`);
  if (isRelease) console.log(`Unsigned. Sign with node scripts/sign-android.mjs${parallel ? " --parallel" : ""}`);
  else console.log(`Install via USB:   adb install -r "${outApk}"`);
}

try { main(); }
catch (error) {
  console.error("Android build stopped.\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
