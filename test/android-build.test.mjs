import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { checkBuiltPackage, inspectAndroid, installedBuildTools } from "../scripts/android-toolchain.mjs"

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-android-build-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = (name, body = "") => {
    const target = path.join(root, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, body)
    return target
  }
  const sdk = path.join(root, "Android SDK")
  const home = path.join(root, "home")
  const jdk = path.join(root, "JDK 21")
  const env = { ANDROID_HOME: sdk, PI_ANDROID_JAVA_HOME: jdk }
  const resources = "android/app/src/main/res"
  fs.cpSync(new URL("../" + resources + "/", import.meta.url), path.join(root, resources), { recursive: true })
  for (const name of ["icon-192.png", "icon-512.png"]) file("ui/public/" + name)
  file("android/variables.gradle", "ext {\n  compileSdkVersion = 36\n}\n")
  file("android/app/build.gradle", "android { versionCode 5678 }")
  file("android/gradle/wrapper/gradle-wrapper.properties")
  file("android/gradle/wrapper/gradle-wrapper.jar")
  file("android/" + (process.platform === "win32" ? "gradlew.bat" : "gradlew"))
  file("Android SDK/platforms/android-36/android.jar")
  const tools = (version, complete = true) => {
    const prefix = "Android SDK/build-tools/" + version
    file(prefix + (process.platform === "win32" ? "/aapt2.exe" : "/aapt2"))
    if (complete) file(prefix + "/lib/apksigner.jar")
  }
  tools("35.0.0")
  for (const input of ["@capacitor/cli/bin/capacitor", "@capacitor/android/capacitor/build.gradle", "vite/bin/vite.js", "typescript/bin/tsc"]) {
    file("ui/node_modules/" + input)
  }
  const inspect = (options = {}) => inspectAndroid(root, { env, home, probe: dir => dir === jdk ? 21 : 0, ...options })
  return { root, sdk, jdk, file, tools, inspect, env }
}

test("Android build recognizes a full toolchain and reports an incompatible compiler before building", t => {
  const { root, inspect, jdk, sdk, file } = fixture(t)
  assert.deepEqual(inspect().problems, [])
  assert.equal(inspect().javaHome, jdk)
  assert.equal(inspect().sdkRoot, sdk)
  assert.match(inspect({ probe: () => 17 }).problems.join("\n"), /JDK 21.*javac 17/)
  assert.match(inspect({ skipUi: true }).problems.join("\n"), /web\/index.html/)
  file("web/index.html")
  assert.deepEqual(inspect({ skipUi: true }).problems, [])
  fs.unlinkSync(path.join(root, "ui", "node_modules", "@capacitor", "cli", "bin", "capacitor"))
  assert.match(inspect().problems.join("\n"), /npm --prefix ui ci/)
})

test("preflight checks committed launcher and web artwork without rewriting it", t => {
  const { root, inspect, file } = fixture(t)
  const launcher = path.join(root, "android/app/src/main/res/mipmap-hdpi/ic_launcher_foreground.png")
  const pwa = path.join(root, "ui/public/icon-192.png")
  const before = fs.readFileSync(launcher)
  assert.deepEqual(inspect().problems, [])
  assert.deepEqual(fs.readFileSync(launcher), before)
  fs.unlinkSync(launcher)
  assert.match(inspect().problems.join("\n"), /ic_launcher_foreground\.png.*generate-app-icons\.mjs --android-only/)
  assert.equal(fs.existsSync(launcher), false)
  fs.writeFileSync(launcher, before)
  fs.unlinkSync(pwa)
  assert.match(inspect().problems.join("\n"), /icon-192\.png/)
  file("web/index.html")
  assert.deepEqual(inspect({ skipUi: true }).problems, [])
})

test("Android splash centers the original badge with transparent margins outside the vector", t => {
  const { root, inspect } = fixture(t)
  const res = path.join(root, "android/app/src/main/res")
  const xml = name => fs.readFileSync(path.join(res, name + ".xml"), "utf8")
  const frame = xml("drawable/ic_splash_frame")
  const icon = xml("drawable/ic_splash_pi")
  const legacy = xml("drawable/splash")
  const dp = (source, name) => Number(new RegExp(`android:${name}="(\\d+)dp"`).exec(source)?.[1])
  assert.match(xml("values/styles"), /windowSplashScreenAnimatedIcon">@drawable\/ic_splash_frame</)
  assert.match(frame, /android:drawable="@drawable\/ic_splash_pi"/)
  for (const [axis, start, end, offset] of [["width", "Left", "Right", "X"], ["height", "Top", "Bottom", "Y"]]) {
    const badge = dp(icon, axis)
    const margin = dp(frame, "inset" + start)
    assert.equal(badge, 192)
    assert.equal(dp(frame, "inset" + end), margin)
    assert.equal(badge + 2 * margin, 288)
    assert.match(icon, new RegExp(`android:translate${offset}="-${margin}"`))
    assert.equal(dp(legacy, axis) / 240, badge / 288)
  }
  fs.unlinkSync(path.join(res, "drawable/ic_splash_frame.xml"))
  assert.match(inspect().problems.join("\n"), /ic_splash_frame\.xml.*generate-app-icons/)
})

test("preflight bypasses an unsupported Gradle JVM unless explicitly selected", t => {
  const { jdk, sdk, inspect, file } = fixture(t)
  const preferred = path.join(jdk, "bin")
  file("JDK 21/bin/" + (process.platform === "win32" ? "javac.exe" : "javac"))
  const env = { ANDROID_HOME: sdk, JAVA_HOME: "recent", PATH: preferred }
  const probe = dir => dir === "recent" ? 25 : dir === fs.realpathSync(jdk) ? 21 : 0
  assert.equal(inspect({ env, probe }).javaHome, fs.realpathSync(jdk))
  assert.equal(inspect({ probe: () => 23 }).java, 23)
  for (const version of [24, 25]) {
    assert.match(inspect({ probe: () => version }).problems.join("\n"), /JDK 21.*Gradle.*javac 2[45]/)
  }
})

test("Android Studio local SDK pins, numeric versions and partial tool directories are handled consistently", t => {
  const { sdk, tools, inspect, file } = fixture(t)
  tools("36.0.0-rc1")
  tools("35.0.12")
  tools("35.0.9")
  tools("36.0.0", false)
  assert.equal(installedBuildTools(sdk).version, "35.0.12")
  const env = { ANDROID_HOME: "unused", PI_ANDROID_JAVA_HOME: inspect().javaHome }
  const value = sdk.replace(/([\\: ])/g, "\\$1")
  file("android/local.properties", "# generated by Android Studio\nsdk.dir=" + value + "\n")
  assert.equal(inspect({ env }).sdkRoot, sdk)
  file("android/local.properties", "sdk.dir=" + value + "-missing\n")
  assert.match(inspect().problems.join("\n"), /platforms;android-36.*build-tools;35.0.0/)
})

test("checking missing Android prerequisites does not modify the version, icons, web files or output", t => {
  const { root, sdk, file } = fixture(t)
  for (const name of ["build-android.mjs", "android-toolchain.mjs"]) {
    file("scripts/" + name, fs.readFileSync(new URL("../scripts/" + name, import.meta.url)))
  }
  file("package.json", JSON.stringify({ version: "3.0.1", private: true }))
  file("dist/previous.apk", "previous")
  const snapshot = () => fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name))
    .sort().map(name => [name, fs.readFileSync(name, "utf8")])
  const before = snapshot()
  for (const args of [["--check"], ["--skip-ui"], ["--release"], ["--relase"]]) {
    const result = spawnSync(process.execPath, ["scripts/build-android.mjs", ...args], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, PI_ANDROID_JAVA_HOME: path.join(root, "missing JDK"), ANDROID_HOME: sdk + "-missing" },
    })
    assert.equal(result.status, 1)
    if (args[0] !== "--relase") {
      assert.match(result.stderr, /JDK 21/)
      assert.match(result.stderr, /platforms;android-36/)
    }
    assert.doesNotMatch(result.stdout, /Generating PWA/)
    assert.deepEqual(snapshot(), before)
  }
})

test("debug and parallel APK inspection matches the requested version and mode", () => {
  const pkg = "package: name='com.piremote.app.parallel' versionCode='30000' versionName='3.0.0'"
  checkBuiltPackage(pkg, "3.0.0", true, false)
  checkBuiltPackage(pkg + "\napplication-debuggable", "3.0.0", true, true)
  assert.throws(() => checkBuiltPackage(pkg, "3.0.0", true, true))
  assert.throws(() => checkBuiltPackage(pkg, "3.0.0", false, false))
  assert.throws(() => checkBuiltPackage(pkg, "3.0.1", true, false))
})
