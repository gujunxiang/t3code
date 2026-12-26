import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import type * as EffectAcpSchema from "effect-acp/compat";

type SessionMeta = NonNullable<EffectAcpSchema.NewSessionRequest["_meta"]>;

const KIRO_SHELL_ENVIRONMENT_MIN_VERSION = "3.10.1";

/** Unknown versions keep the extension; only a parsed older version is known unsupported. */
export function kiroSupportsShellEnvironment(
  initializeResult: EffectAcpSchema.InitializeResponse,
): boolean {
  const version = initializeResult.agentInfo?.version?.trim();
  return (
    version === undefined ||
    parseSemver(version) === null ||
    compareSemverVersions(version, KIRO_SHELL_ENVIRONMENT_MIN_VERSION) >= 0
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const mergeRecord = (
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): Record<string, unknown> => {
  const merged = { ...left };
  for (const [key, value] of Object.entries(right)) {
    const current = merged[key];
    merged[key] = isRecord(current) && isRecord(value) ? mergeRecord(current, value) : value;
  }
  return merged;
};

/** Kiro metadata is additive: shell identity must not replace compaction or future vendor fields. */
export function mergeKiroSessionMeta(
  ...metas: ReadonlyArray<SessionMeta | null | undefined>
): SessionMeta | undefined {
  let merged: Record<string, unknown> | undefined;
  for (const meta of metas) {
    if (meta == null) continue;
    merged = merged === undefined ? { ...meta } : mergeRecord(merged, meta);
  }
  return merged as SessionMeta | undefined;
}

/**
 * Kiro applies the environment for the longest workspace folder matching a shell's cwd. Include
 * every root T3 advertises so nested folders and additional workspaces resolve to this Thread.
 */
export function kiroShellEnvironmentSessionMeta(input: {
  readonly threadId: ThreadId | undefined;
  readonly cwd: string;
  readonly extraRoots?: ReadonlyArray<string> | undefined;
}): SessionMeta | undefined {
  const threadId = input.threadId;
  if (threadId === undefined) return undefined;
  const workspaceFolders = [...new Set([input.cwd, ...(input.extraRoots ?? [])])].filter(
    (folder) => folder.length > 0,
  );
  if (workspaceFolders.length === 0) return undefined;
  return {
    kiro: {
      shellEnvironment: Object.fromEntries(
        workspaceFolders.map((folder) => [folder, { T3CODE_THREAD_ID: threadId }]),
      ),
    },
  };
}
