# Cross-platform nightly auto-update

Status: ready-for-agent

## Problem

The fork publishes macOS nightlies that update through `electron-updater`, but the other two
nightly clients still require manual work:

- Windows releases contain the NSIS installer, but the release drops electron-builder's update
  manifests. The installed app therefore cannot find a feed, and "Check for Updates" fails before
  it can download anything.
- The Android preview APK can check the rolling `android-preview` release, but its download button
  only opens GitHub in a browser. The user has to download the APK, find it, and install it.

The Windows updater cache is an implementation detail and must not become a user-facing download
location. Android cannot install a package silently without root or device-owner privileges, so its
target is an in-app download followed by the system installer.

## Goals

- Windows nightlies download through `electron-updater`, then show the existing "Update ready"
  prompt with a Restart action. Restart runs the NSIS installer silently and relaunches the app.
- Android nightlies check a small release manifest, download the APK inside the app, and hand it to
  the Android system installer. Same-package, same-signature updates keep local data.
- Keep the first install of the fixed build as the only manual step when the installed build cannot
  understand the new feed.

## Decisions

### Windows

- Keep the Windows build unsigned. SmartScreen remains a system-level prompt; the app does not add a
  certificate or new signing secret.
- Build the Windows nightly on the existing `nightly` channel. `release-desktop.yml` renames the
  channel manifest to `nightly-win-x64.yml` for artifact upload; the nightly publish job renames it
  back to `nightly.yml` because the fork only builds Windows x64.
- Publish the NSIS blockmap with the manifest so electron-updater can use differential downloads.
- Do not expose the updater cache path. The app downloads into electron-updater's cache and invokes
  the installer itself.
- After a download completes from the desktop menu, show the "Update ready" dialog automatically.
  The user clicks Restart; the app performs the existing backend/SSH cleanup, calls
  `quitAndInstall({ isSilent: true, isForceRunAfter: true })`, and relaunches.
- Do not force-quit when the download completes. A running agent must not be interrupted by a
  background update.

### Android

- Keep the preview variant and package name `com.t3tools.t3code.preview`. The fork APK uses the
  debug keystore shipped by the Expo prebuild template; that key is stable across nightly builds.
- Keep the rolling `android-preview` release. Publish a `latest.json` beside the APK with
  `versionCode`, `versionName`, `sha256`, and the APK asset name.
- The app checks `latest.json` on foreground at most once per day. It downloads only on Wi-Fi or
  when the user explicitly requests the download.
- Store the APK in the app's private cache, verify the downloaded version, and hand it to the system
  installer through `REQUEST_INSTALL_PACKAGES` and a `FileProvider` content URI.
- The first install on a device requires enabling "Install unknown apps". Every install still shows
  the Android system confirmation; the app never claims silent installation.
- After installation the system kills the process. The app shows a completion notification and the
  user reopens it; do not fight Android's background-activity restrictions.
- Show update availability in Settings -> About with a badge. Do not show a launch-blocking dialog.

## Non-goals

- Google Play in-app updates or Play-distributed builds.
- Silent Android installation through root, device owner, or a privileged installer.
- Changing Windows or Android signing identities.
- Changing macOS, Linux, iOS, or the Expo OTA update path.

## Rollout

1. Publish a Windows nightly with `nightly.yml` and verify `.N -> .N+1` on a real Windows install.
2. Ship the Android manifest and in-app installer. The first build with the new code is installed
   manually once; later nightlies update in place.
