# Android signing and upgrades

## Keep the existing installation

Check the package and certificate of the APK installed on the device before replacing it. The GitHub debug APKs for v2.4.0 through v2.5.2 were signed with the first certificate below. The v2.5.3 APK has the second certificate. Both use `com.piremote.app`. The certificate alone cannot sign an update.

| Official APKs | SHA-256 certificate fingerprint |
| --- | --- |
| v2.4.0, v2.5.0, v2.5.1, v2.5.2 | `e356b8c342f9537a9f2d4792f3284d7429aabb10190d41799958ea807dfd2a10` |
| v2.5.3 | `4e722cb05e9e06d196ff283f82c436d9edf22e8f744f62d46323f888fda3e6c7` |

Use `apksigner verify --print-certs app.apk` to read the certificate digest. An APK download checksum identifies the file and cannot be used as a certificate pin.

- If you have the original signing key, use the `release` channel and a higher version code. The default pin is the first certificate. Set `ANDROID_CERT_SHA256` to the second only if deliberately supporting an existing v2.5.3 installation with its matching private key. Select one stable update path. A single APK cannot update both groups of installations.
- If the original key is gone, keep the old installation and select `parallel`. Generate a dedicated long-lived Android signing key using Android Studio, back up the keystore and passwords in protected storage, and record the SHA-256 certificate digest. This creates `com.piremote.app.parallel` with the label **Pi-Remote Parallel**. Keep that identity for future updates.
- A parallel install begins with empty app storage. Before retiring the old app, copy unsent drafts, check pending sends and export a password-protected viewer identity backup. Connect the new app, restore the backup and check encrypted history before removing anything. Team drafts live only in memory. The phone may ask which app should handle a join link.

## Build locally

Use JDK 21, Android SDK platform 36 and Build Tools 35.0.0. Set `PI_ANDROID_JAVA_HOME` to select a specific JDK. The builder checks Android Studio’s `sdk.dir` in `android/local.properties` first, then `ANDROID_HOME` or `ANDROID_SDK_ROOT`. Install dependencies from the repository root. The default `npm run build:android` is for local debugging.

```sh
npm ci
npm --prefix ui ci
npm run build:android -- --check
npm run build:android -- --release
node scripts/sign-android.mjs --check-unsigned
```

To try a debug build alongside the main app, run `npm run build:android -- --parallel`. This produces `dist/Pi-Remote-v<version>-android-parallel-debug.apk` with the label **Pi-Remote Parallel** and ID `com.piremote.app.parallel`. The parallel debug and parallel release variants share that ID. If a parallel build already exists with a different signer, keep it installed and use a separate test device or emulator for validation.

Regular builds use the committed Android and PWA artwork. After changing the icon design, run `node scripts/generate-app-icons.mjs --android-only` and review the resulting images. This command leaves the iOS catalog alone.

The `--check` command reads local prerequisites without changing project files or starting Gradle. The first build downloads the pinned Gradle distribution and build dependencies. The builder checks the package ID, version and build mode before replacing the APK in `dist/`. Local debug builds also verify the debug signature. The command repackages the APK from current inputs so incremental updates cannot leave unused space behind. It reuses the Gradle compilation cache.

Provide `ANDROID_HOME`, `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and, if different, `ANDROID_KEY_PASSWORD` through your local secret manager. Run `node scripts/sign-android.mjs` to align, sign and verify the APK. The script checks the package, version, release mode, signature and certificate digest before publishing a signed file to `dist/`. Do not install an APK whose name ends in `-unsigned.apk`.

For a side-by-side installation, set `ANDROID_CERT_SHA256` to the pinned fingerprint of the dedicated key and use both flags below.

```sh
npm run build:android -- --release --parallel
node scripts/sign-android.mjs --parallel
```

## GitHub Release configuration

For a real release, configure these GitHub Actions secrets outside the repository. Never include keystores or passwords in commits, workflow logs or chat messages.

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | Base64 encoding of the private binary keystore |
| `ANDROID_KEYSTORE_PASSWORD` | Store password |
| `ANDROID_KEY_ALIAS` | Alias in that store |
| `ANDROID_KEY_PASSWORD` | Optional separate key password |

Use the repository variables `ANDROID_RELEASE_CHANNEL` (`release` or `parallel`) and `ANDROID_CERT_SHA256` (mandatory for parallel builds). Keep both stable. With missing credentials or a mismatched certificate, a publish run fails before creating a GitHub Release. A manual dry run builds and checks unsigned Android metadata without using signing secrets or publishing the APK.

For each update, test installation over the previous signed build. Check a saved server, a draft, encrypted history and a voice permission prompt. Test a parallel build alongside the old app and confirm both open independently.
