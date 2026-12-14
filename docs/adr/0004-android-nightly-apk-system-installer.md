---
status: accepted
---

# Android nightly APK updates self-install on Android 12+

The fork's Android nightly keeps the Expo debug signing key and updates in place by downloading the
next preview APK inside the app. On Android 12+ it installs through the system's self-update path
without a separate confirmation; older Android versions keep the system installer confirmation,
and Android 12+ opens that confirmation when the system reports it is required.

## Context

The Android preview APK is side-loaded from the rolling `android-preview` GitHub release. It cannot
use Google Play in-app updates because it is a different package from the store app and is not
installed by Play.

Android 12 (API 31) added `SessionParams.setRequireUserAction(USER_ACTION_NOT_REQUIRED)` and the
normal `UPDATE_PACKAGES_WITHOUT_USER_ACTION` permission. An app installing an update of itself can
commit without user action when the platform's target-SDK condition is met and the system does not
otherwise require confirmation. Older Android versions always require the system installer
confirmation, and Android can still answer with `STATUS_PENDING_USER_ACTION` when update ownership,
silent-update throttling, or an OEM policy requires it.

The Expo prebuild template signs release builds with its bundled debug keystore. That keystore is
stable across prebuilds, so consecutive nightlies share a signing identity and can replace each
other without uninstalling. The key is public and therefore not a production trust anchor.

## Decision

- Keep `com.t3tools.t3code.preview` and the Expo template debug keystore for nightly preview builds.
- Publish a `latest.json` manifest beside the APK with the version code, version name, SHA-256, and
  asset name.
- Download the APK into the app's private cache and verify it before installation.
- On Android 12+, install with `PackageInstaller` using `MODE_FULL_INSTALL`,
  `USER_ACTION_NOT_REQUIRED`, and `UPDATE_PACKAGES_WITHOUT_USER_ACTION`. If the system reports
  `STATUS_PENDING_USER_ACTION`, open the confirmation intent it returns.
- On Android 11 and below, hand the APK to the system installer through `REQUEST_INSTALL_PACKAGES`
  and a `FileProvider` content URI. The user grants "Install unknown apps" once and confirms the
  system installation prompt.
- Never request root, device-owner, profile-owner, or privileged installer permissions.

## Consequences

- Consecutive nightlies preserve app data because the package name and signing key stay the same.
- Changing to a private release keystore requires uninstalling the debug-signed app and losing local
  data, so that migration needs its own decision.
- The debug key is public; update integrity relies on GitHub HTTPS, the published SHA-256, Android's
  package and signature verification, and system installer policy. This is accepted for the fork's
  personal-use nightly.
- The first update that adds `UPDATE_PACKAGES_WITHOUT_USER_ACTION` still runs through the installed
  build's old flow and shows one system confirmation. After that, Android 12+ installs after the
  single "Install update" tap; Android 11 and below keep the confirmation prompt.
