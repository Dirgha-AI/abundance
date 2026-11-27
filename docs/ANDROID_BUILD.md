# Android build

Status: **`./gradlew assembleDebug` succeeds and produces an installable debug APK.**
The app has never been run on a device or emulator, and it is not production
ready. Most of what follows is what the build does *and does not* do.

| | |
|---|---|
| Module | `android/app` (`bank.abundance.android`) |
| Toolchain | Gradle 8.2, AGP 8.2.0, Kotlin 1.9.22, Compose compiler 1.5.8 |
| SDK | `compileSdk 34`, `targetSdk 34`, `minSdk 24` |
| Verified on | Ubuntu 24.04, JDK 21.0.13, Android SDK platform 34 + build-tools 34.0.0 |

## Build

The wrapper is committed, so a checkout needs only a JDK and an Android SDK.

```bash
cd android
echo "sdk.dir=$ANDROID_SDK_ROOT" > local.properties     # or set ANDROID_HOME
./gradlew assembleDebug
```

Output: `android/app/build/outputs/apk/debug/app-debug.apk`.

The last verified run (2026-11-27):

```
$ ./gradlew clean assembleDebug
BUILD SUCCESSFUL in 53s
34 actionable tasks: 32 executed, 2 up-to-date

$ ls -lh app/build/outputs/apk/debug/app-debug.apk
-rw-r--r-- 1 root root 15M Nov 27 10:42 app-debug.apk
$ md5sum app/build/outputs/apk/debug/app-debug.apk
aacc9bc9b7ec015fcb6345ef072ef384  app-debug.apk
```

`./gradlew assembleRelease` also succeeds (R8 enabled, lintVital passed):
`app/build/outputs/apk/release/app-release.apk`, 6.7 MB.

A clean build re-resolves dependencies and takes under a minute on 2 cores
once the Gradle cache is warm. Build with `--no-daemon` on a shared or
memory-constrained machine so no Gradle daemon is left behind.

`local.properties` is machine-specific and git-ignored.

## What the build fixes, and why it failed before

The app previously did not compile at all. These were the causes:

1. `settings.gradle` sets `FAIL_ON_PROJECT_REPOS` while the root `build.gradle`
   also declared `allprojects { repositories }`; the repositories now live only
   in `settings.gradle`.
2. There was no `gradle.properties`, so `android.useAndroidX=true` was unset.
3. `androidx.biometric:biometric-ktx` has only ever published alphas. The app now
   depends on the stable `androidx.biometric:biometric:1.1.0`; the `-ktx`
   extension functions it offered are not used.
4. The manifest used `@theme/…` instead of `@style/…`, its activity theme
   descended from `Theme.Material3` without the `com.google.android.material`
   dependency, and the `mipmap`/`drawable` icons it referenced did not exist.
   The manifest now points at real styles and at an adaptive icon
   (`mipmap-anydpi-v26`) with a plain vector fallback (`mipmap-anydpi`) for
   API 24-25, plus a monochrome `drawable/ic_notification` glyph.
5. Compose compiler 1.5.8 requires Kotlin 1.9.22; the build pinned 1.9.20.

The 61 Kotlin errors were API drift against the declared libraries, every one of
them fixed against the real API rather than by removing the call:
`KeyGenerator.init` (not `initialize`), Ktor's `OkHttpConfig.preconfigured`
instead of the non-existent `okHttpClientProvider`, Ktor's `HttpSend` plugin
instead of `addResponseInterceptor`, `IntegrityTokenRequest` (which lives in
`…play.core.integrity`, not `…integrity.model`) plus `response.token()`, and
`androidx.biometric.BiometricPrompt` instead of the platform class of the same
name.

Two runtime dead ends are gone as well: `MainActivity` declared
`package bank.abundance.android.ui` while the manifest named `.MainActivity`
(a `ClassNotFoundException` at launch), and the launcher activity now resolves
to `bank.abundance.android.MainActivity` — confirmed with
`aapt2 dump badging app-debug.apk`.

## Security controls: what they actually do

| Control | State |
|---|---|
| TLS certificate pinning (`network/CertificatePinning.kt`) | OkHttp `CertificatePinner` is wired into the Ktor client, plus a `HttpSend` hook that rejects any non-HTTPS URL. **The pins are still placeholders**, so `createSecureClient()` throws rather than sending unpinned traffic — it fails closed, it does not silently downgrade. |
| Cleartext | Blocked three ways: `network_security_config.xml` (`base-config` + both pinned domains), the manifest (`usesCleartextTraffic="false"`), and the request interceptor. |
| Biometric approval (`security/BiometricAuthenticator.kt`) | `BiometricPrompt` with `BIOMETRIC_STRONG` only; device PIN/pattern is not accepted. It gates the app-level action, it is **not** cryptographically bound to a key (no `CryptoObject`). |
| StrongBox (`security/StrongBoxKeyStore.kt`) | Keys are requested `setIsStrongBoxBacked(true)` behind `Build.VERSION.SDK_INT >= 28`, falling back to the TEE-backed keystore (first with `setUnlockedDeviceRequired(true)`, then unconstrained) with each fallback logged. `assembleRelease` passes, so the API-level guard is correct. Keys are **not** bound to per-use biometric authentication: they are the at-rest encryption key, and the biometric gate is applied by `BiometricAuthenticator` before signing. |
| Play Integrity (`security/PlayIntegrityChecker.kt`) | Builds an `IntegrityTokenRequest` with a session nonce and returns `response.token()`. It is the client half only — the token means nothing until the backend verifies it with the Play Integrity API. |
| `FLAG_SECURE` (`ui/SecureScreenActivity.kt`) | Abstract base class that sets `FLAG_SECURE`. It is deliberately absent from the manifest: the platform cannot instantiate an abstract activity, so declaring it was a latent crash. No concrete sensitive screen extends it yet. |

## What still does not work

- **Push / FCM is dead by design in this build.** `app/google-services.json` is a
  template whose `project_number`, `mobilesdk_app_id` and `api_key` are
  `REPLACE_WITH_*` placeholders. `app/build.gradle` detects that and skips the
  `com.google.gms.google-services` plugin, printing a warning during
  configuration. The result cannot obtain a play-services registration, so
  `AbundanceMessagingService.onMessageReceived` will never fire. Drop a real
  `google-services.json` from the Firebase console into `android/app/` to enable
  it. `registerTokenWithBackend()` is still a stub that sends nothing.
- **Play Integrity returns no usable verdict until the app is linked to a Play
  Console project and installed from Play.** On a sideloaded debug build the
  request fails with a Play Integrity error; that error is surfaced to the
  caller. Without a Cloud project number the request also needs the classic
  request path to be enabled for the app.
- **TLS pinning is placeholders.** Until real SPKI pins are set in
  `CertificatePinning.PINS`, the client refuses to be created. The app itself
  makes no network calls yet, so nothing crashes at launch.
- **Release signing is the debug key.** `buildTypes.release` uses
  `signingConfigs.debug`, so `assembleRelease` produces an artifact signed with a
  well-known key. It compiles (`./gradlew assembleRelease` succeeds with R8
  enabled), but it must not be distributed.
- **No test, no instrumentation run.** Nothing here was executed on a device or
  emulator: no Compose UI test, no instrumented biometric, keystore or integrity
  test. Compilation is not behavioural proof.
