---
status: accepted
---

# Android nightly APK updates use the system installer

The fork's Android nightly keeps the Expo debug signing key and updates in place by downloading the
next preview APK inside the app and handing it to the Android system installer.

## Context

The Android preview APK is side-loaded from the rolling `android-preview` GitHub release. It cannot
use Google Play in-app updates because it is a different package from the store app and is not
installed by Play. A normal Android app also cannot install a package silently without root,
device-owner, profile-owner, or a privileged installer.

The Expo prebuild template signs release builds with its bundled debug keystore. That keystore is
stable across prebuilds, so consecutive nightlies share a signing identity and can replace each
other without uninstalling. The key is public and therefore not a production trust anchor.

## Decision

- Keep `com.t3tools.t3code.preview` and the Expo template debug keystore for nightly preview builds.
- Publish a `latest.json` manifest beside the APK with the version code, version name, SHA-256, and
  asset name.
- Download the APK into the app's private cache and verify it before installation.
- Install through `REQUEST_INSTALL_PACKAGES` and a `FileProvider` content URI. The user grants
  "Install unknown apps" once and confirms each system installation prompt.
- Never implement silent installation or request root, device-owner, or privileged permissions.

## Consequences

- Consecutive nightlies preserve app data because the package name and signing key stay the same.
- Changing to a private release keystore requires uninstalling the debug-signed app and losing local
  data, so that migration needs its own decision.
- The debug key is public; update integrity relies on GitHub HTTPS, the published SHA-256, and the
  user's system installer confirmation. This is accepted for the fork's personal-use nightly.
- Android always requires a user confirmation for each install. The app can download and verify in
  the background, but it cannot promise a zero-touch update.
