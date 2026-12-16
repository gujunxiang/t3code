import * as Application from "expo-application";
import Constants from "expo-constants";
import { getMessages, msg } from "gt-react-native";
import { AppState, Platform } from "react-native";

import {
  apkUpdateCheckFailure,
  apkUpdateDownloadFileName,
  checkApkUpdate as checkApkUpdateAgainstVersion,
  isApkUpdateCheckFailure,
  isWifiNetwork,
  parseApkUpdateConfig,
  shouldRecheckApkUpdateAfterInstallError,
  shouldCheckForApkUpdate,
  type ApkUpdateConfig,
  type ApkUpdateManifest,
} from "./apk-update-manifest";

export {
  APK_UPDATE_DAILY_CHECK_INTERVAL_MS,
  apkUpdateDownloadFileName,
  isWifiNetwork,
  releaseAssetUrl,
  shouldRecheckApkUpdateAfterInstallError,
  shouldCheckForApkUpdate,
  validateApkUpdateManifest,
} from "./apk-update-manifest";
export type {
  ApkUpdateCheckFailureReason,
  ApkUpdateCheckResult,
  ApkUpdateConfig,
  ApkUpdateManifest,
} from "./apk-update-manifest";

export interface ApkUpdateCheckOptions {
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly currentVersionCode?: number;
}

export type ApkUpdateState =
  | { readonly status: "idle" }
  | { readonly status: "checking" }
  | { readonly status: "current" }
  | { readonly status: "available"; readonly manifest: ApkUpdateManifest }
  | {
      readonly status: "downloading";
      readonly manifest: ApkUpdateManifest;
      readonly progress: number | null;
    }
  | {
      readonly status: "ready";
      readonly manifest: ApkUpdateManifest;
      readonly fileUri: string;
    }
  | {
      readonly status: "installing";
      readonly manifest: ApkUpdateManifest;
      readonly fileUri: string;
    }
  | {
      readonly status: "error";
      readonly message: string;
      readonly manifest?: ApkUpdateManifest;
    };

interface NativeApkUpdater {
  readonly canRequestPackageInstalls: () => Promise<boolean>;
  readonly installApk: (
    fileUri: string,
    expectedVersionCode: number,
    expectedSha256: string,
  ) => Promise<"silent" | "confirmation">;
  readonly openInstallPermissionSettings: () => Promise<void>;
}

type ApkUpdateOperation = "check" | "download" | "install";

const APK_UPDATE_DIRECTORY = "t3-apk-updates";
const LAST_UPDATE_CHECK_FILE_NAME = "t3-apk-update-last-check";
const MAX_ANDROID_VERSION_CODE = 2_100_000_000;

let apkUpdateState: ApkUpdateState = { status: "idle" };
let apkUpdateOperation: ApkUpdateOperation | null = null;
let lastUpdateCheckAt: number | null | undefined;
let activeDownload: AbortController | null = null;
const apkUpdateStateListeners = new Set<() => void>();

export function readApkUpdateConfig(): ApkUpdateConfig | null {
  return parseApkUpdateConfig(Constants.expoConfig?.extra?.apkUpdates);
}

export function readInstalledApkVersionCode(): number {
  const rawVersionCode = Application.nativeBuildVersion;
  const versionCode =
    rawVersionCode === null || rawVersionCode === undefined ? Number.NaN : Number(rawVersionCode);
  if (
    !Number.isSafeInteger(versionCode) ||
    versionCode < 1 ||
    versionCode > MAX_ANDROID_VERSION_CODE
  ) {
    throw apkUpdateCheckFailure(
      "installed-version",
      "The installed app version code is unavailable.",
    );
  }
  return versionCode;
}

export async function checkApkUpdate(
  config: ApkUpdateConfig,
  options: ApkUpdateCheckOptions = {},
): Promise<
  | { readonly status: "available"; readonly manifest: ApkUpdateManifest }
  | { readonly status: "current" }
> {
  return checkApkUpdateAgainstVersion(config, {
    fetch: options.fetch,
    currentVersionCode: options.currentVersionCode ?? readInstalledApkVersionCode(),
  });
}

export function getApkUpdateState(): ApkUpdateState {
  return apkUpdateState;
}

export function subscribeApkUpdateState(listener: () => void): () => void {
  apkUpdateStateListeners.add(listener);
  return () => {
    apkUpdateStateListeners.delete(listener);
  };
}

function setApkUpdateState(state: ApkUpdateState): void {
  apkUpdateState = state;
  for (const listener of Array.from(apkUpdateStateListeners)) listener();
}

async function nativeApkUpdater(): Promise<NativeApkUpdater> {
  const { requireNativeModule } = await import("expo");
  return requireNativeModule<NativeApkUpdater>("T3ApkUpdater");
}

export async function canRequestApkInstallPermission(): Promise<boolean> {
  return (await nativeApkUpdater()).canRequestPackageInstalls();
}

export async function openApkInstallPermissionSettings(): Promise<void> {
  await (await nativeApkUpdater()).openInstallPermissionSettings();
}

async function readLastUpdateCheckAt(): Promise<number | null> {
  if (lastUpdateCheckAt !== undefined) return lastUpdateCheckAt;
  try {
    const { File, Paths } = await import("expo-file-system");
    const file = new File(Paths.document, LAST_UPDATE_CHECK_FILE_NAME);
    if (!file.exists) {
      lastUpdateCheckAt = null;
      return null;
    }
    const value = Number(file.textSync().trim());
    lastUpdateCheckAt = Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    lastUpdateCheckAt = null;
  }
  return lastUpdateCheckAt;
}

async function writeLastUpdateCheckAt(checkedAt: number): Promise<void> {
  lastUpdateCheckAt = checkedAt;
  try {
    const { File, Paths } = await import("expo-file-system");
    new File(Paths.document, LAST_UPDATE_CHECK_FILE_NAME).writeSync(String(checkedAt));
  } catch {
    // The in-memory timestamp still prevents repeated checks in this session.
  }
}

async function isOnWifi(): Promise<boolean> {
  try {
    const Network = await import("expo-network");
    return isWifiNetwork(await Network.getNetworkStateAsync());
  } catch {
    return false;
  }
}

async function deleteApkUpdateFile(fileUri: string): Promise<void> {
  try {
    const { File } = await import("expo-file-system");
    const file = new File(fileUri);
    if (file.exists) file.delete();
  } catch {
    // Cache cleanup must not hide the update failure.
  }
}

async function requestUpdateNotificationPermission(): Promise<void> {
  try {
    const Notifications = await import("expo-notifications");
    const existing = await Notifications.getPermissionsAsync();
    if (!existing.granted && existing.canAskAgain) {
      await Notifications.requestPermissionsAsync();
    }
  } catch {
    // The system installer remains usable without the completion notification.
  }
}

async function clearApkUpdateCache(): Promise<void> {
  try {
    const { Directory, Paths } = await import("expo-file-system");
    const directory = new Directory(Paths.cache, APK_UPDATE_DIRECTORY);
    if (directory.exists) directory.delete();
  } catch {
    // A stale cache entry is harmless; the next download recreates the directory.
  }
}

async function downloadApkUpdateFile(
  manifest: ApkUpdateManifest,
  signal: AbortSignal,
  onProgress: (progress: number | null) => void,
): Promise<string> {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.cache, APK_UPDATE_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  for (const entry of directory.list()) {
    try {
      entry.delete();
    } catch {
      // The download below uses a fresh versioned filename.
    }
  }

  const destination = new File(directory, apkUpdateDownloadFileName(manifest.versionCode));
  if (destination.exists) destination.delete();
  try {
    const downloaded = await File.downloadFileAsync(manifest.downloadUrl, destination, {
      idempotent: true,
      signal,
      onProgress: ({ bytesWritten, totalBytes }) => {
        onProgress(
          totalBytes > 0
            ? Math.min(100, Math.max(0, Math.round((bytesWritten / totalBytes) * 100)))
            : null,
        );
      },
    });
    if (!downloaded.exists || (downloaded.size ?? 0) <= 0) {
      throw new Error("The downloaded APK is empty.");
    }
    return downloaded.uri;
  } catch (cause) {
    try {
      if (destination.exists) destination.delete();
    } catch {
      // Best-effort cleanup before reporting the download failure.
    }
    throw cause;
  }
}

async function checkErrorMessage(error: unknown): Promise<string> {
  const m = await getMessages();
  if (isApkUpdateCheckFailure(error)) {
    switch (error.reason) {
      case "manifest-missing":
        return m(
          msg("This release does not have update metadata yet. Install the latest APK manually."),
        );
      case "invalid-manifest":
        return m(msg("The update information in this release is invalid."));
      case "installed-version":
        return m(msg("Could not read the installed app version."));
      case "network":
        return m(msg("Could not check for updates."));
    }
  }
  return m(msg("Could not check for updates."));
}

async function downloadErrorMessage(error: unknown): Promise<string> {
  const m = await getMessages();
  if (error instanceof Error && error.name === "AbortError") {
    return m(msg("Download canceled."));
  }
  return m(msg("Could not download the update. Check the connection and try again."));
}

function nativeErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

async function installErrorMessage(error: unknown): Promise<string> {
  const m = await getMessages();
  switch (nativeErrorCode(error)) {
    case "ERR_APK_VERSION":
      return m(msg("The downloaded update is not newer than the installed app."));
    case "ERR_APK_PACKAGE":
      return m(msg("The downloaded update is for a different app."));
    case "ERR_APK_SIGNATURE":
      return m(msg("The downloaded update is signed with a different key."));
    case "ERR_APK_HASH":
      return m(msg("The downloaded update failed verification. Download it again."));
    case "ERR_APK_PERMISSION":
      return m(msg("Allow app installs in Android settings, then try again."));
    case "ERR_APK_INSTALL_FAILED":
      return m(msg("Android could not install the update."));
    default:
      return m(msg("Could not open the Android installer."));
  }
}

function manifestForRetry(state: ApkUpdateState): ApkUpdateManifest | null {
  switch (state.status) {
    case "available":
      return state.manifest;
    case "error":
      return state.manifest ?? null;
    default:
      return null;
  }
}

async function performDownload(manifest: ApkUpdateManifest): Promise<void> {
  const controller = new AbortController();
  activeDownload = controller;
  setApkUpdateState({ status: "downloading", manifest, progress: 0 });
  try {
    const fileUri = await downloadApkUpdateFile(manifest, controller.signal, (progress) => {
      setApkUpdateState({ status: "downloading", manifest, progress });
    });
    setApkUpdateState({ status: "ready", manifest, fileUri });
  } catch (error) {
    await clearApkUpdateCache();
    setApkUpdateState({ status: "error", message: await downloadErrorMessage(error), manifest });
  } finally {
    if (activeDownload === controller) activeDownload = null;
  }
}

export interface RunApkUpdateCheckOptions extends ApkUpdateCheckOptions {
  readonly auto?: boolean;
  readonly config?: ApkUpdateConfig | null;
}

export async function runApkUpdateCheck(options: RunApkUpdateCheckOptions = {}): Promise<void> {
  const config = options.config ?? (Platform.OS === "android" ? readApkUpdateConfig() : null);
  if (
    config === null ||
    apkUpdateOperation !== null ||
    apkUpdateState.status === "downloading" ||
    apkUpdateState.status === "ready" ||
    apkUpdateState.status === "installing"
  ) {
    return;
  }

  apkUpdateOperation = "check";
  setApkUpdateState({ status: "checking" });
  try {
    const result = await checkApkUpdate(config, {
      fetch: options.fetch,
      currentVersionCode: options.currentVersionCode,
    });
    await writeLastUpdateCheckAt(Date.now());
    if (result.status === "current") {
      setApkUpdateState({ status: "current" });
      return;
    }

    setApkUpdateState({ status: "available", manifest: result.manifest });
    if (options.auto && (await isOnWifi())) {
      apkUpdateOperation = "download";
      await performDownload(result.manifest);
    }
  } catch (error) {
    setApkUpdateState({ status: "error", message: await checkErrorMessage(error) });
  } finally {
    apkUpdateOperation = null;
  }
}

export async function downloadAvailableApkUpdate(): Promise<void> {
  if (apkUpdateOperation !== null) return;
  const manifest = manifestForRetry(apkUpdateState);
  if (manifest === null) return;

  apkUpdateOperation = "download";
  try {
    await performDownload(manifest);
  } finally {
    apkUpdateOperation = null;
  }
}

export async function installReadyApkUpdate(): Promise<void> {
  if (apkUpdateOperation !== null || apkUpdateState.status !== "ready") return;
  const { manifest, fileUri } = apkUpdateState;

  apkUpdateOperation = "install";
  setApkUpdateState({ status: "installing", manifest, fileUri });
  try {
    await requestUpdateNotificationPermission();
    const installMode = await (
      await nativeApkUpdater()
    ).installApk(fileUri, manifest.versionCode, manifest.sha256);
    // Confirmation leaves the system installer open; a silent install replaces this process, so
    // keep the installing state until Android restarts the app.
    if (installMode === "confirmation") {
      setApkUpdateState({ status: "ready", manifest, fileUri });
    }
  } catch (error) {
    const message = await installErrorMessage(error);
    if (shouldRecheckApkUpdateAfterInstallError(nativeErrorCode(error))) {
      await clearApkUpdateCache();
      setApkUpdateState({ status: "error", message });
    } else {
      await deleteApkUpdateFile(fileUri);
      setApkUpdateState({ status: "error", message, manifest });
    }
  } finally {
    apkUpdateOperation = null;
  }
}

/**
 * App-lifetime Android update checks: one at launch, then on foreground returns,
 * with at most one automatic check per day.
 */
export function installApkUpdateChecks(): () => void {
  if (Platform.OS !== "android" || readApkUpdateConfig() === null) return () => undefined;

  let disposed = false;
  let checkingForUpdate = false;
  let startupCacheCleared: Promise<void> | null = null;

  const checkIfDue = () => {
    if (disposed || checkingForUpdate) return;
    checkingForUpdate = true;
    void (async () => {
      try {
        startupCacheCleared ??= clearApkUpdateCache();
        await startupCacheCleared;
        if (disposed) return;
        const now = Date.now();
        const lastCheckedAt = await readLastUpdateCheckAt();
        if (!shouldCheckForApkUpdate(lastCheckedAt, now)) return;
        await runApkUpdateCheck({ auto: true });
      } finally {
        checkingForUpdate = false;
      }
    })().catch(() => {
      checkingForUpdate = false;
    });
  };

  checkIfDue();
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") checkIfDue();
  });
  return () => {
    disposed = true;
    subscription.remove();
    activeDownload?.abort();
    activeDownload = null;
  };
}
