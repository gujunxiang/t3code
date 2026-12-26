import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  kiroShellEnvironmentSessionMeta,
  kiroSupportsShellEnvironment,
  mergeKiroSessionMeta,
} from "./sessionMeta.ts";

describe("Kiro session metadata", () => {
  it("scopes shell identity to the primary workspace and every additional root", () => {
    const threadId = ThreadId.make("thread-kiro-roots");

    assert.deepEqual(
      kiroShellEnvironmentSessionMeta({
        threadId,
        cwd: "/repo",
        extraRoots: ["/repo/packages/api", "/other/docs", "/repo"],
      }),
      {
        kiro: {
          shellEnvironment: {
            "/repo": { T3CODE_THREAD_ID: threadId },
            "/repo/packages/api": { T3CODE_THREAD_ID: threadId },
            "/other/docs": { T3CODE_THREAD_ID: threadId },
          },
        },
      },
    );
  });

  it("omits shell identity when the runtime has no app thread", () => {
    assert.isUndefined(kiroShellEnvironmentSessionMeta({ threadId: undefined, cwd: "/repo" }));
  });

  it("merges shell identity with compaction and future Kiro fields", () => {
    const threadId = ThreadId.make("thread-kiro-merge");
    const compaction = {
      kiro: { settings: { compaction: { enabled: true, autoCompactionThreshold: 35 } } },
    };
    const extension = {
      kiro: { future: { enabled: true } },
      other: { untouched: true },
    };
    const shell = kiroShellEnvironmentSessionMeta({ threadId, cwd: "/repo" });

    assert.deepEqual(mergeKiroSessionMeta(compaction, extension, shell), {
      kiro: {
        settings: { compaction: { enabled: true, autoCompactionThreshold: 35 } },
        future: { enabled: true },
        shellEnvironment: {
          "/repo": { T3CODE_THREAD_ID: threadId },
        },
      },
      other: { untouched: true },
    });
  });

  it("keeps the extension for unknown versions and drops it for a parsed older one", () => {
    const initialize = (version: string | undefined) =>
      ({
        agentInfo: version === undefined ? undefined : { name: "kiro-acp", version },
      }) as EffectAcpSchema.InitializeResponse;

    assert.isTrue(kiroSupportsShellEnvironment(initialize(undefined)));
    assert.isTrue(kiroSupportsShellEnvironment(initialize("3.10.1")));
    assert.isFalse(kiroSupportsShellEnvironment(initialize("3.9.9")));
  });
});
