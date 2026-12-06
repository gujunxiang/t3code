import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { checkApkUpdate, parseApkUpdateConfig } from "./apk-updates";

vi.mock("expo-application", () => ({
  getLastUpdateTimeAsync: vi.fn(async () => new Date(0)),
}));

vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: {} } },
}));

const config = {
  repository: "gujunxiang/t3code",
  releaseTag: "android-preview",
  assetName: "t3code-preview-arm64-v8a.apk",
} as const;
const downloadUrl = `https://github.com/${config.repository}/releases/download/${config.releaseTag}/${config.assetName}`;

function release(updatedAt: string, overrides: Record<string, unknown> = {}) {
  return {
    tag_name: config.releaseTag,
    assets: [
      {
        name: config.assetName,
        browser_download_url: downloadUrl,
        updated_at: updatedAt,
        ...overrides,
      },
    ],
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("APK update checks", () => {
  it("reports an update when the release asset is newer than the installed APK", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(release("2026-12-06T12:00:00Z"))),
    );

    await expect(
      checkApkUpdate(config, { lastUpdateTime: new Date("2026-12-06T10:00:00Z") }),
    ).resolves.toEqual({ status: "available", downloadUrl });
  });

  it("reports current when the installed APK is newer than the release asset", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(release("2026-12-06T10:00:00Z"))),
    );

    await expect(
      checkApkUpdate(config, { lastUpdateTime: new Date("2026-12-06T12:00:00Z") }),
    ).resolves.toEqual({ status: "current" });
  });

  it("requires the configured APK asset", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          tag_name: config.releaseTag,
          assets: [
            {
              name: "t3code-preview-x86_64.apk",
              browser_download_url: downloadUrl,
              updated_at: "2026-12-06T12:00:00Z",
            },
          ],
        }),
      ),
    );

    await expect(checkApkUpdate(config, { lastUpdateTime: new Date(0) })).rejects.toThrow(
      config.assetName,
    );
  });

  it("rejects download URLs outside the configured repository", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          release("2026-12-06T12:00:00Z", {
            browser_download_url: "https://example.com/t3code-preview-arm64-v8a.apk",
          }),
        ),
      ),
    );

    await expect(checkApkUpdate(config, { lastUpdateTime: new Date(0) })).rejects.toThrow(
      "GitHub download URL",
    );
  });

  it("reports failed checks instead of claiming the app is current", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 403 })),
    );

    await expect(checkApkUpdate(config, { lastUpdateTime: new Date(0) })).rejects.toThrow("403");
  });

  it("sends the User-Agent GitHub requires from anonymous clients", async () => {
    const fetchImpl = vi.fn(async () => Response.json(release("2026-12-06T12:00:00Z")));

    await checkApkUpdate(config, {
      lastUpdateTime: new Date("2026-12-06T10:00:00Z"),
      fetch: fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining("/releases/tags/android-preview"),
      expect.objectContaining({
        headers: expect.objectContaining({ "User-Agent": "T3Code-Mobile" }),
      }),
    );
  });
});

describe("APK update config", () => {
  it("accepts owner/repository, tag, and plain asset names", () => {
    expect(parseApkUpdateConfig(config)).toEqual(config);
  });

  it("rejects malformed repository values", () => {
    expect(parseApkUpdateConfig({ ...config, repository: "not-a-repository" })).toBeNull();
    expect(parseApkUpdateConfig({ ...config, repository: "owner/repo/extra" })).toBeNull();
  });

  it("rejects missing tag or asset names", () => {
    expect(parseApkUpdateConfig({ ...config, releaseTag: "" })).toBeNull();
    expect(parseApkUpdateConfig({ ...config, assetName: "" })).toBeNull();
    expect(parseApkUpdateConfig(null)).toBeNull();
  });
});
