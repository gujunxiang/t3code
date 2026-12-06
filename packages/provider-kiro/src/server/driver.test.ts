import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { KiroSettings } from "../settings.ts";
import { makeKiroAdapterV2Driver } from "./adapter.ts";
import { kiroAuthFromWhoami } from "./status.ts";

const decodeSettings = Schema.decodeUnknownSync(KiroSettings);

describe("KiroDriver", () => {
  // Outputs recorded from `kiro-cli whoami --format json` on Kiro CLI 2.27.0.
  it("reads the sign-in state from kiro-cli whoami", () => {
    assert.deepEqual(kiroAuthFromWhoami({ code: 1, stdout: '{"account":null}\n' }, {}), {
      status: "unauthenticated",
    });
    assert.deepEqual(
      kiroAuthFromWhoami({ code: 0, stdout: '{"accountType":"ApiKey","email":null}\n' }, {}),
      { status: "authenticated", type: "api_key", label: "Kiro API key" },
    );
    assert.deepEqual(
      kiroAuthFromWhoami(
        { code: 0, stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\n' },
        {},
      ),
      { status: "authenticated", label: "Kiro account", email: "dev@example.com" },
    );
    assert.deepEqual(kiroAuthFromWhoami({ code: 2, stdout: "error: service error" }, {}), {
      status: "unknown",
    });
    assert.deepEqual(kiroAuthFromWhoami(undefined, {}), { status: "unknown" });
  });
});

const layerTest = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
);

it.layer(layerTest)("Kiro process mode", (it) => {
  it.effect("keeps per-thread and shared capabilities independent in one environment", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const createAdapter = (
          instanceId: string,
          settings: Parameters<typeof decodeSettings>[0],
        ) =>
          makeKiroAdapterV2Driver(Effect.succeed("auto")).create({
            instanceId: ProviderInstanceId.make(instanceId),
            displayName: undefined,
            enabled: true,
            environment: [],
            config: decodeSettings(settings),
          });
        const shared = yield* createAdapter("kiro-shared-instance", { processMode: "shared" });
        const perThread = yield* createAdapter("kiro-per-thread-instance", {});
        const sharedCapabilities = yield* shared.getCapabilities();
        const perThreadCapabilities = yield* perThread.getCapabilities();

        assert.isTrue(sharedCapabilities.sessions.supportsMultipleProviderThreadsPerSession);
        assert.isFalse(perThreadCapabilities.sessions.supportsMultipleProviderThreadsPerSession);
        assert.notStrictEqual(shared, perThread);
        assert.equal(shared.instanceId, ProviderInstanceId.make("kiro-shared-instance"));
        assert.equal(perThread.instanceId, ProviderInstanceId.make("kiro-per-thread-instance"));
      }),
    ),
  );
});
