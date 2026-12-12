import { describe, expect, it } from "vite-plus/test";

import {
  APK_UPDATE_DAILY_CHECK_INTERVAL_MS,
  apkUpdateDownloadFileName,
  checkApkUpdate,
  isWifiNetwork,
  parseApkUpdateConfig,
  releaseAssetUrl,
  releaseManifestUrl,
  shouldRecheckApkUpdateAfterInstallError,
  shouldCheckForApkUpdate,
  validateApkUpdateManifest,
} from "./apk-update-manifest";

const config = {
  repository: "gujunxiang/t3code",
  releaseTag: "android-preview",
  assetName: "t3code-preview-arm64-v8a.apk",
} as const;
const downloadUrl = `https://github.com/${config.repository}/releases/download/${config.releaseTag}/${config.assetName}`;
const manifestUrl = `https://github.com/${config.repository}/releases/download/${config.releaseTag}/latest.json`;

const baseManifest = {
  versionCode: 26,
  versionName: "2.5.0-nightly.20261212.1",
  sha256: "a".repeat(64),
  apkAssetName: config.assetName,
  downloadUrl,
} as const;

function manifest(overrides: Record<string, unknown> = {}) {
  return { ...baseManifest, ...overrides };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("APK update checks", () => {
  it("reads latest.json and reports an update when its versionCode is newer", async () => {
    let requestedUrl: string | undefined;
    let requestedInit: RequestInit | undefined;
    const fetchImpl = async (input: string, init?: RequestInit) => {
      requestedUrl = input;
      requestedInit = init;
      return jsonResponse(manifest());
    };

    await expect(
      checkApkUpdate(config, { currentVersionCode: 25, fetch: fetchImpl }),
    ).resolves.toEqual({ status: "available", manifest: baseManifest });

    expect(requestedUrl).toMatch(new RegExp(`^${manifestUrl}\\?t=\\d+$`));
    expect(new Headers(requestedInit?.headers).get("User-Agent")).toBe("T3Code-Mobile");
    expect(new Headers(requestedInit?.headers).get("Cache-Control")).toBe("no-cache");
    expect(new Headers(requestedInit?.headers).get("Pragma")).toBe("no-cache");
  });

  it("builds a cache-busted manifest URL", () => {
    expect(releaseManifestUrl(config, 1234)).toBe(`${manifestUrl}?t=1234`);
  });

  it("reports current when versionCodes match or the installed build is newer", async () => {
    const matchingFetch = async () => jsonResponse(manifest({ versionCode: 25 }));
    const newerInstalledFetch = async () => jsonResponse(manifest());

    await expect(
      checkApkUpdate(config, { currentVersionCode: 25, fetch: matchingFetch }),
    ).resolves.toEqual({ status: "current" });
    await expect(
      checkApkUpdate(config, { currentVersionCode: 27, fetch: newerInstalledFetch }),
    ).resolves.toEqual({ status: "current" });
  });

  it("explains that old releases have no update metadata", async () => {
    const fetchImpl = async () => new Response(null, { status: 404 });

    await expect(
      checkApkUpdate(config, { currentVersionCode: 25, fetch: fetchImpl }),
    ).rejects.toMatchObject({
      reason: "manifest-missing",
    });
  });

  it("requires the configured APK asset", async () => {
    const fetchImpl = async () =>
      jsonResponse(manifest({ apkAssetName: "t3code-preview-x86_64.apk" }));

    await expect(
      checkApkUpdate(config, { currentVersionCode: 25, fetch: fetchImpl }),
    ).rejects.toMatchObject({ reason: "invalid-manifest" });
  });

  it("rejects download URLs outside the configured release asset", async () => {
    const fetchImpl = async () =>
      jsonResponse(manifest({ downloadUrl: "https://example.com/t3code.apk" }));

    await expect(
      checkApkUpdate(config, { currentVersionCode: 25, fetch: fetchImpl }),
    ).rejects.toMatchObject({ reason: "invalid-manifest" });
  });

  it("rejects invalid SHA-256 values", async () => {
    const fetchImpl = async () => jsonResponse(manifest({ sha256: "not-a-sha256" }));

    await expect(
      checkApkUpdate(config, { currentVersionCode: 25, fetch: fetchImpl }),
    ).rejects.toMatchObject({ reason: "invalid-manifest" });
  });

  it("rejects malformed manifests and GitHub failures", async () => {
    const malformedFetch = async () => jsonResponse({ versionCode: 26 });
    const failedFetch = async () => new Response(null, { status: 403 });

    await expect(
      checkApkUpdate(config, { currentVersionCode: 25, fetch: malformedFetch }),
    ).rejects.toMatchObject({ reason: "invalid-manifest" });
    await expect(
      checkApkUpdate(config, { currentVersionCode: 25, fetch: failedFetch }),
    ).rejects.toMatchObject({ reason: "network" });
  });
});

describe("APK update manifest", () => {
  it("normalizes SHA-256 casing", () => {
    expect(validateApkUpdateManifest(manifest({ sha256: "A".repeat(64) }), config).sha256).toBe(
      "a".repeat(64),
    );
  });

  it("accepts the exact configured release asset URL", () => {
    expect(validateApkUpdateManifest(manifest(), config)).toEqual(baseManifest);
  });

  it("accepts an immutable, versioned APK asset in the configured release", () => {
    const apkAssetName = "t3code-preview-arm64-v8a-261212001-123456789-1.apk";
    const versionedManifest = manifest({
      apkAssetName,
      downloadUrl: releaseAssetUrl(config, apkAssetName),
    });

    expect(validateApkUpdateManifest(versionedManifest, config)).toEqual(versionedManifest);
  });

  it("rejects a versioned APK URL that does not match the manifest asset", () => {
    const versionedManifest = manifest({
      apkAssetName: "t3code-preview-arm64-v8a-261212001-123456789-1.apk",
    });

    expect(() => validateApkUpdateManifest(versionedManifest, config)).toThrow(
      expect.objectContaining({ reason: "invalid-manifest" }),
    );
  });
});

describe("APK update config", () => {
  it("accepts owner/repository, tag, and plain APK asset names", () => {
    expect(parseApkUpdateConfig(config)).toEqual(config);
  });

  it("rejects malformed repository, tag, or asset values", () => {
    expect(parseApkUpdateConfig({ ...config, repository: "not-a-repository" })).toBeNull();
    expect(parseApkUpdateConfig({ ...config, repository: "owner/repo/extra" })).toBeNull();
    expect(parseApkUpdateConfig({ ...config, releaseTag: "../android-preview" })).toBeNull();
    expect(parseApkUpdateConfig({ ...config, assetName: "t3code.apk?raw=1" })).toBeNull();
    expect(parseApkUpdateConfig({ ...config, assetName: "t3code.zip" })).toBeNull();
    expect(parseApkUpdateConfig(null)).toBeNull();
  });
});

describe("APK automatic update policy", () => {
  it("checks once per day and treats a future timestamp as already checked", () => {
    const now = Date.UTC(2026, 11, 12, 12);
    expect(shouldCheckForApkUpdate(null, now)).toBe(true);
    expect(shouldCheckForApkUpdate(now - APK_UPDATE_DAILY_CHECK_INTERVAL_MS, now)).toBe(true);
    expect(shouldCheckForApkUpdate(now - APK_UPDATE_DAILY_CHECK_INTERVAL_MS + 1, now)).toBe(false);
    expect(shouldCheckForApkUpdate(now + 1, now)).toBe(false);
  });

  it("only auto-downloads on Wi-Fi", () => {
    expect(isWifiNetwork({ type: "WIFI" })).toBe(true);
    expect(isWifiNetwork({ type: "CELLULAR" })).toBe(false);
    expect(isWifiNetwork({ type: "ETHERNET" })).toBe(false);
    expect(isWifiNetwork({})).toBe(false);
  });

  it("uses a fixed cache filename for each versionCode", () => {
    expect(apkUpdateDownloadFileName(261212001)).toBe("t3code-update-261212001.apk");
  });

  it("rechecks the manifest after the downloaded APK fails verification", () => {
    expect(shouldRecheckApkUpdateAfterInstallError("ERR_APK_VERSION")).toBe(true);
    expect(shouldRecheckApkUpdateAfterInstallError("ERR_APK_HASH")).toBe(true);
    expect(shouldRecheckApkUpdateAfterInstallError("ERR_APK_PACKAGE")).toBe(true);
    expect(shouldRecheckApkUpdateAfterInstallError("ERR_APK_SIGNATURE")).toBe(true);
    expect(shouldRecheckApkUpdateAfterInstallError("ERR_APK_PERMISSION")).toBe(false);
    expect(shouldRecheckApkUpdateAfterInstallError("ERR_APK_INSTALLER")).toBe(false);
    expect(shouldRecheckApkUpdateAfterInstallError(null)).toBe(false);
  });
});
