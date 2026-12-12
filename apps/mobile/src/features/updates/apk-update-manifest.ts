import * as Schema from "effect/Schema";

export interface ApkUpdateConfig {
  readonly repository: string;
  readonly releaseTag: string;
  readonly assetName: string;
}

export interface ApkUpdateManifest {
  readonly versionCode: number;
  readonly versionName: string;
  readonly sha256: string;
  readonly apkAssetName: string;
  readonly downloadUrl: string;
}

export type ApkUpdateCheckResult =
  | { readonly status: "available"; readonly manifest: ApkUpdateManifest }
  | { readonly status: "current" };

export interface ApkUpdateManifestCheckOptions {
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly currentVersionCode: number;
}

export type ApkUpdateCheckFailureReason =
  | "manifest-missing"
  | "invalid-manifest"
  | "network"
  | "installed-version";

export interface ApkUpdateCheckFailure {
  readonly _tag: "ApkUpdateCheckFailure";
  readonly reason: ApkUpdateCheckFailureReason;
  readonly message: string;
}

export function apkUpdateCheckFailure(
  reason: ApkUpdateCheckFailureReason,
  message: string,
): ApkUpdateCheckFailure {
  return { _tag: "ApkUpdateCheckFailure", reason, message };
}

export function isApkUpdateCheckFailure(value: unknown): value is ApkUpdateCheckFailure {
  return (
    typeof value === "object" &&
    value !== null &&
    "_tag" in value &&
    value._tag === "ApkUpdateCheckFailure"
  );
}

const UPDATE_MANIFEST_ASSET_NAME = "latest.json";
const UPDATE_CHECK_TIMEOUT_MS = 20_000;
const MAX_ANDROID_VERSION_CODE = 2_100_000_000;
export const APK_UPDATE_DAILY_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RELEASE_TAG_PATTERN = /^[A-Za-z0-9._-]+$/;
const APK_ASSET_NAME_PATTERN = /^[A-Za-z0-9._-]+\.apk$/;
const SHA_256_PATTERN = /^[0-9a-f]{64}$/i;
const APK_EXTENSION = ".apk";

const ApkUpdateManifestSchema = Schema.Struct({
  versionCode: Schema.Int,
  versionName: Schema.NonEmptyString,
  sha256: Schema.String,
  apkAssetName: Schema.NonEmptyString,
  downloadUrl: Schema.String,
});
const decodeApkUpdateManifest = Schema.decodeUnknownSync(ApkUpdateManifestSchema);

export function parseApkUpdateConfig(value: unknown): ApkUpdateConfig | null {
  if (typeof value !== "object" || value === null) return null;
  const { repository, releaseTag, assetName } = value as Record<string, unknown>;
  if (
    typeof repository !== "string" ||
    !REPOSITORY_PATTERN.test(repository) ||
    typeof releaseTag !== "string" ||
    releaseTag.length > 100 ||
    !RELEASE_TAG_PATTERN.test(releaseTag) ||
    typeof assetName !== "string" ||
    assetName.length > 255 ||
    !APK_ASSET_NAME_PATTERN.test(assetName)
  ) {
    return null;
  }
  return { repository, releaseTag, assetName };
}

export function releaseAssetUrl(config: ApkUpdateConfig, assetName: string): string {
  return `https://github.com/${config.repository}/releases/download/${config.releaseTag}/${assetName}`;
}

export function releaseManifestUrl(config: ApkUpdateConfig, cacheBust: number): string {
  return `${releaseAssetUrl(config, UPDATE_MANIFEST_ASSET_NAME)}?t=${cacheBust}`;
}

function isExpectedApkAssetName(assetName: string, configuredAssetName: string): boolean {
  if (assetName === configuredAssetName) return true;
  const versionedPrefix = `${configuredAssetName.slice(0, -APK_EXTENSION.length)}-`;
  return assetName.startsWith(versionedPrefix);
}

export function validateApkUpdateManifest(
  value: unknown,
  config: ApkUpdateConfig,
): ApkUpdateManifest {
  let manifest: ApkUpdateManifest;
  try {
    manifest = decodeApkUpdateManifest(value);
  } catch {
    throw apkUpdateCheckFailure("invalid-manifest", "The update manifest is invalid.");
  }

  if (
    !Number.isSafeInteger(manifest.versionCode) ||
    manifest.versionCode < 1 ||
    manifest.versionCode > MAX_ANDROID_VERSION_CODE ||
    !SHA_256_PATTERN.test(manifest.sha256) ||
    !APK_ASSET_NAME_PATTERN.test(manifest.apkAssetName) ||
    !isExpectedApkAssetName(manifest.apkAssetName, config.assetName) ||
    manifest.downloadUrl !== releaseAssetUrl(config, manifest.apkAssetName)
  ) {
    throw apkUpdateCheckFailure("invalid-manifest", "The update manifest is invalid.");
  }

  return { ...manifest, sha256: manifest.sha256.toLowerCase() };
}

async function fetchApkUpdateManifest(
  config: ApkUpdateConfig,
  fetchImpl: NonNullable<ApkUpdateManifestCheckOptions["fetch"]>,
): Promise<ApkUpdateManifest> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await fetchImpl(releaseManifestUrl(config, Date.now()), {
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          "User-Agent": "T3Code-Mobile",
        },
        signal: controller.signal,
      });
    } catch {
      throw apkUpdateCheckFailure("network", "Could not check for updates.");
    }

    if (response.status === 404) {
      throw apkUpdateCheckFailure(
        "manifest-missing",
        `Release ${config.releaseTag} has no ${UPDATE_MANIFEST_ASSET_NAME}.`,
      );
    }
    if (!response.ok) {
      throw apkUpdateCheckFailure("network", `Could not check for updates (${response.status}).`);
    }

    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw apkUpdateCheckFailure("invalid-manifest", "The update manifest is invalid.");
    }
    return validateApkUpdateManifest(value, config);
  } finally {
    clearTimeout(timeout);
  }
}

export async function checkApkUpdate(
  config: ApkUpdateConfig,
  options: ApkUpdateManifestCheckOptions,
): Promise<ApkUpdateCheckResult> {
  const currentVersionCode = options.currentVersionCode;
  if (
    !Number.isSafeInteger(currentVersionCode) ||
    currentVersionCode < 1 ||
    currentVersionCode > MAX_ANDROID_VERSION_CODE
  ) {
    throw apkUpdateCheckFailure(
      "installed-version",
      "The installed app version code is unavailable.",
    );
  }
  const manifest = await fetchApkUpdateManifest(config, options.fetch ?? fetch);
  return manifest.versionCode > currentVersionCode
    ? { status: "available", manifest }
    : { status: "current" };
}

export function shouldCheckForApkUpdate(lastCheckedAt: number | null, now: number): boolean {
  if (lastCheckedAt === null) return true;
  const elapsed = now - lastCheckedAt;
  return elapsed >= 0 && elapsed >= APK_UPDATE_DAILY_CHECK_INTERVAL_MS;
}

export function isWifiNetwork(state: { readonly type?: string | null }): boolean {
  return state.type === "WIFI";
}

export function apkUpdateDownloadFileName(versionCode: number): string {
  return `t3code-update-${versionCode}.apk`;
}

export function shouldRecheckApkUpdateAfterInstallError(errorCode: string | null): boolean {
  return (
    errorCode === "ERR_APK_VERSION" ||
    errorCode === "ERR_APK_HASH" ||
    errorCode === "ERR_APK_PACKAGE" ||
    errorCode === "ERR_APK_SIGNATURE"
  );
}
