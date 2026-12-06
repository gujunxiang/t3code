import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Schema from "effect/Schema";

export interface ApkUpdateConfig {
  readonly repository: string;
  readonly releaseTag: string;
  readonly assetName: string;
}

export type ApkUpdateCheckResult =
  | { readonly status: "available"; readonly downloadUrl: string }
  | { readonly status: "current" };

export interface ApkUpdateCheckOptions {
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly lastUpdateTime?: Date;
}

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const UPDATE_CHECK_TIMEOUT_MS = 20_000;

const ReleaseAsset = Schema.Struct({
  name: Schema.String,
  browser_download_url: Schema.String,
  updated_at: Schema.String,
});
const Release = Schema.Struct({
  tag_name: Schema.String,
  assets: Schema.Array(ReleaseAsset),
});
const decodeRelease = Schema.decodeUnknownSync(Release);

export function parseApkUpdateConfig(value: unknown): ApkUpdateConfig | null {
  if (typeof value !== "object" || value === null) return null;
  const { repository, releaseTag, assetName } = value as Record<string, unknown>;
  if (
    typeof repository !== "string" ||
    !REPOSITORY_PATTERN.test(repository) ||
    typeof releaseTag !== "string" ||
    releaseTag.length === 0 ||
    typeof assetName !== "string" ||
    assetName.length === 0
  ) {
    return null;
  }
  return { repository, releaseTag, assetName };
}

export function readApkUpdateConfig(): ApkUpdateConfig | null {
  return parseApkUpdateConfig(Constants.expoConfig?.extra?.apkUpdates);
}

async function fetchRelease(
  config: ApkUpdateConfig,
  fetchImpl: NonNullable<ApkUpdateCheckOptions["fetch"]>,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS);
  try {
    return await fetchImpl(
      `https://api.github.com/repos/${config.repository}/releases/tags/${encodeURIComponent(config.releaseTag)}`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "T3Code-Mobile",
        },
        signal: controller.signal,
      },
    );
  } finally {
    clearTimeout(timeout);
  }
}

export async function checkApkUpdate(
  config: ApkUpdateConfig,
  options: ApkUpdateCheckOptions = {},
): Promise<ApkUpdateCheckResult> {
  const fetchImpl = options.fetch ?? fetch;
  const lastUpdateTime = options.lastUpdateTime ?? (await Application.getLastUpdateTimeAsync());
  const response = await fetchRelease(config, fetchImpl);
  if (!response.ok) {
    throw new Error(`Could not check for updates (${response.status}).`);
  }

  const release = decodeRelease(await response.json());
  const asset = release.assets.find((candidate) => candidate.name === config.assetName);
  if (!asset) {
    throw new Error(`Release ${config.releaseTag} does not contain ${config.assetName}.`);
  }

  const updatedAt = new Date(asset.updated_at);
  if (Number.isNaN(updatedAt.getTime())) {
    throw new Error(`Release asset ${config.assetName} has no valid updated_at.`);
  }
  if (updatedAt.getTime() <= lastUpdateTime.getTime()) {
    return { status: "current" };
  }

  const downloadPrefix = `https://github.com/${config.repository}/releases/download/`;
  if (!asset.browser_download_url.startsWith(downloadPrefix)) {
    throw new Error("Release asset URL is not a GitHub download URL.");
  }
  return { status: "available", downloadUrl: asset.browser_download_url };
}
