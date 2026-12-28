// Read-only checks shared by the Android builder and its --check mode.
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { spawnSync } from "node:child_process"

const JAVA = 21
// Gradle 8.11.1 runs on Java up to 23. Java 24 needs Gradle 8.14.
// https://docs.gradle.org/current/userguide/compatibility.html#java_runtime
const MAX_JAVA = 23
const BUILD_TOOLS = "35.0.0"
const executable = process.platform === "win32" ? ".exe" : ""

/** @param {string} file */
function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

/** @param {string} home */
function javaVersion(home) {
  const bin = path.join(home, "bin")
  const compiler = path.join(bin, "javac" + executable)
  if (!isFile(compiler) || !isFile(path.join(bin, "java" + executable))) return 0
  const info = spawnSync(compiler, ["-version"], { encoding: "utf8", windowsHide: true })
  if (info.status !== 0) return 0
  return Number(/\bjavac\s+(\d+)\b/i.exec(info.stdout + "\n" + info.stderr)?.[1] ?? 0)
}

/** @param {NodeJS.ProcessEnv} env */
function javaHomes(env) {
  if (env.PI_ANDROID_JAVA_HOME) return [env.PI_ANDROID_JAVA_HOME]
  /** @type {Set<string>} */
  const homes = new Set()
  if (env.JAVA_HOME) homes.add(env.JAVA_HOME)
  if (process.platform === "darwin") {
    const info = spawnSync("/usr/libexec/java_home", ["-v", String(JAVA)], { encoding: "utf8" })
    if (!info.status && info.stdout?.trim()) homes.add(info.stdout.trim())
    homes.add("/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home")
    homes.add("/Applications/Android Studio.app/Contents/jbr/Contents/Home")
  }
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue
    const javac = path.join(dir, "javac" + executable)
    if (isFile(javac)) homes.add(path.dirname(path.dirname(fs.realpathSync(javac))))
  }
  if (env.ProgramFiles) homes.add(path.join(env.ProgramFiles, "Android", "Android Studio", "jbr"))
  return [...homes]
}

/** Android Studio writes escaped paths on Windows. Only read sdk.dir.
 * @param {string} file
 */
function localSdk(file) {
  if (!isFile(file)) return undefined
  const value = /^\s*sdk\.dir\s*=\s*(.+)$/m.exec(fs.readFileSync(file, "utf8"))?.[1].trim()
  return value?.replace(/\\([\\:= ])/g, "$1")
}

/** @param {string} sdk */
export function installedBuildTools(sdk) {
  const parent = path.join(sdk, "build-tools")
  if (!fs.existsSync(parent)) return null
  const versions = fs.readdirSync(parent)
    .filter(name => /^\d+\.\d+\.\d+$/.test(name) && name.localeCompare(BUILD_TOOLS, "en", { numeric: true }) >= 0)
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
  for (const version of versions) {
    const folder = path.join(parent, version)
    const aapt = path.join(folder, "aapt2" + executable)
    const signer = path.join(folder, "lib", "apksigner.jar")
    if (isFile(aapt) && isFile(signer)) return { version, aapt, signer }
  }
  return null
}

/**
 * @param {string} root
 * @param {{env?: NodeJS.ProcessEnv, home?: string, skipUi?: boolean, probe?: (dir:string) => number}} [options]
 */
export function inspectAndroid(root, { env = process.env, home = os.homedir(), skipUi = false, probe = javaVersion } = {}) {
  const android = path.join(root, "android")
  const required = fs.readFileSync(path.join(android, "variables.gradle"), "utf8")
  const platform = /^\s*compileSdkVersion\s*=\s*(\d+)\s*$/m.exec(required)?.[1]
  if (!platform) throw new Error("Cannot read compileSdkVersion in android/variables.gradle.")
  const problems = []
  let javaHome = "", java = 0
  for (const dir of javaHomes(env)) {
    const feature = probe(dir)
    if (feature >= JAVA && feature <= MAX_JAVA) { javaHome = path.resolve(dir); java = feature; break }
    java = Math.max(java, feature)
  }
  if (!javaHome) problems.push(`Install JDK ${JAVA} and set PI_ANDROID_JAVA_HOME or JAVA_HOME to its root directory. This Gradle build supports JDK ${JAVA} to ${MAX_JAVA}.` +
    (java ? ` Found javac ${java}.` : " A JDK with javac is required."))

  // Match Gradle's sdk.dir precedence. Do not verify against a different SDK.
  const configured = localSdk(path.join(android, "local.properties")) || env.ANDROID_HOME || env.ANDROID_SDK_ROOT
  const candidates = [
    ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, "Android", "Sdk")] : []),
    path.join(home, "Library", "Android", "sdk"), path.join(home, "Android", "Sdk"),
    "/opt/homebrew/share/android-commandlinetools", "/usr/local/share/android-commandlinetools",
  ]
  const hasPlatform = (/** @type {string} */ dir) => isFile(path.join(dir, "platforms", "android-" + platform, "android.jar"))
  const sdkRoot = configured || candidates.find(hasPlatform) || ""
  const tools = sdkRoot ? installedBuildTools(sdkRoot) : null
  if (!sdkRoot || !hasPlatform(sdkRoot) || !tools) {
    problems.push(`Set ANDROID_HOME to the SDK root and check android/local.properties. Install missing packages with sdkmanager "platforms;android-${platform}" "build-tools;${BUILD_TOOLS}".`)
  }
  const modules = path.join(root, "ui", "node_modules")
  const cap = path.join(modules, "@capacitor", "cli", "bin", "capacitor")
  if (!isFile(cap) || !isFile(path.join(modules, "@capacitor", "android", "capacitor", "build.gradle")) ||
      (!skipUi && (!isFile(path.join(modules, "vite", "bin", "vite.js")) || !isFile(path.join(modules, "typescript", "bin", "tsc"))))) {
    problems.push("Install UI dependencies with npm --prefix ui ci.")
  }
  if (skipUi && !isFile(path.join(root, "web", "index.html"))) {
    problems.push("Missing web/index.html. Build the UI first or omit --skip-ui.")
  }
  // Use the checked-in artwork as a build input. Re-encoding the same
  // pixels with another Node/zlib version dirties the checkout.
  const icons = [
    ...["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"].flatMap(density =>
      ["ic_launcher", "ic_launcher_round", "ic_launcher_foreground"].map(name => `mipmap-${density}/${name}.png`)),
    "values/ic_launcher_background.xml", "drawable/ic_stat_pi.xml",
    "drawable/ic_stat_pi_word.xml", "drawable/ic_splash_pi.xml", "drawable/ic_splash_frame.xml",
  ].map(icon => "android/app/src/main/res/" + icon)
  if (!skipUi) icons.push("ui/public/icon-192.png", "ui/public/icon-512.png")
  const missing = icons.find(icon => !isFile(path.join(root, icon)))
  if (missing) problems.push(`Missing ${missing}. Restore the files or run node scripts/generate-app-icons.mjs --android-only.`)

  const wrapper = process.platform === "win32" ? "gradlew.bat" : "gradlew"
  if (!isFile(path.join(android, wrapper)) || !isFile(path.join(android, "gradle", "wrapper", "gradle-wrapper.jar")) ||
      !isFile(path.join(android, "gradle", "wrapper", "gradle-wrapper.properties"))) {
    problems.push("Restore the Gradle wrapper files in android/ from the project checkout.")
  }
  return { javaHome, java, sdkRoot, platform, tools, cap, wrapper, problems }
}

/** @param {string} metadata @param {string} version @param {boolean} parallel @param {boolean} debug */
export function checkBuiltPackage(metadata, version, parallel, debug) {
  const fields = metadata.match(/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m)
  const [major, minor, patch] = version.split(/[.-]/).map(Number)
  const app = parallel ? "com.piremote.app.parallel" : "com.piremote.app"
  if (!fields || fields[1] !== app || fields[3] !== [major, minor, patch].join(".") ||
      Number(fields[2]) !== major * 10000 + minor * 100 + patch ||
      /^application-debuggable/m.test(metadata) !== debug) {
    throw new Error("Package ID, build mode or version does not match the intended Android build.")
  }
}
