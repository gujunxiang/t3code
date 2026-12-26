import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type ProviderReplayEntry,
  type ProviderReplayTranscript,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { KiroSettings } from "@t3tools/provider-kiro/settings";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import type { ProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import type { OrchestratorV2ProviderReplayHarness } from "../../../testkit/ProviderReplayHarness.ts";
import {
  type AcpReplayTranscript,
  AcpReplayTranscriptDecodeError,
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
} from "./AcpAdapter.testkit.ts";
import { KIRO_PROVIDER, makeKiroAdapter } from "@t3tools/provider-kiro/testing";
import * as EffectAcpErrors from "effect-acp/errors";

const KIRO_REPLAY_SETTINGS = Schema.decodeSync(KiroSettings)({ enabled: true });
const SharedReplayStatus = Schema.Struct({
  cursor: Schema.Number,
  total: Schema.Number,
  failure: Schema.optional(Schema.Unknown),
});
const encodeReplayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeSharedReplayStatus = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SharedReplayStatus),
);

function layerKiroProviderAdapterRegistryReplay(
  transcript: AcpReplayTranscript,
  options: { readonly replayGate?: ProviderReplayGate } = {},
) {
  const layerHost = TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const replayDir = yield* fileSystem
        .makeTempDirectory({ prefix: `t3-orchestration-v2-kiro-replay-${transcript.scenario}-` })
        .pipe(Effect.orDie);
      const statusPath = path.join(replayDir, "status.json");
      const scriptPath = yield* path
        .fromFileUrl(new URL("../../../scripts/acp-replay-agent.ts", import.meta.url))
        .pipe(Effect.orDie);
      const adapter = yield* makeKiroAdapter({
        instanceId: ProviderInstanceId.make("kiro"),
        settings: KIRO_REPLAY_SETTINGS,
        environment: {},
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: makeAcpReplayRuntime({
          transcript,
          statusPath,
          scriptPath,
          childProcessSpawner,
          fileSystem,
          ...(options.replayGate === undefined ? {} : { replayGate: options.replayGate }),
        }),
        assertComplete: makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript),
      });
      return [adapter];
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(layerHost, IdAllocator.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    // Held inbound lines must not outlive the scenario and wedge teardown.
    Layer.merge(
      Layer.effectDiscard(
        Effect.addFinalizer(() => Effect.sync(() => options.replayGate?.releaseAll())),
      ),
    ),
  );
}

export const KiroOrchestratorReplayHarness: OrchestratorV2ProviderReplayHarness<
  AcpReplayTranscript,
  AcpReplayTranscriptDecodeError
> = {
  driver: KIRO_PROVIDER,
  decodeTranscript: (transcript) => decodeAcpReplayTranscript(transcript, KIRO_PROVIDER),
  makeProviderAdapterRegistryLayer: layerKiroProviderAdapterRegistryReplay,
};

export interface KiroSharedProviderSessionReplayTranscript extends ProviderReplayTranscript {
  readonly initialize: unknown;
  readonly sessions: ReadonlyArray<{
    readonly sessionId: string;
    readonly entries: ReadonlyArray<ProviderReplayEntry>;
  }>;
}

function makeSharedProviderSessionCompletenessAssertion(
  fileSystem: FileSystem.FileSystem,
  statusPath: string,
  scenario: string,
) {
  return fileSystem.readFileString(statusPath).pipe(
    Effect.flatMap((raw) => decodeSharedReplayStatus(raw)),
    Effect.mapError(
      (cause) =>
        new EffectAcpErrors.AcpTransportError({
          detail: `Failed to read or decode ACP replay status for ${scenario}`,
          cause,
        }),
    ),
    Effect.flatMap((status) =>
      status.failure === undefined && status.cursor === status.total
        ? Effect.void
        : Effect.fail(
            new EffectAcpErrors.AcpTransportError({
              detail: `ACP replay did not consume all shared-provider frames for ${scenario}`,
              cause: status,
            }),
          ),
    ),
  );
}

function layerKiroSharedProviderSessionReplay(
  transcript: KiroSharedProviderSessionReplayTranscript,
  options: {
    readonly replayGate?: ProviderReplayGate;
    readonly onSharedSpawn?: () => void;
    readonly shellListeners?: boolean;
    readonly onReplayDirectory?: (directory: string) => void;
  } = {},
) {
  const layerHost = TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const replayDir = yield* fileSystem
        .makeTempDirectory({ prefix: `t3-orchestration-v2-kiro-shared-${transcript.scenario}-` })
        .pipe(Effect.orDie);
      options.onReplayDirectory?.(replayDir);
      const statusPath = path.join(replayDir, "status.json");
      const transcriptPath = path.join(replayDir, "shared-transcript.json");
      const scriptPath = yield* path
        .fromFileUrl(new URL("../../../scripts/acp-replay-agent.ts", import.meta.url))
        .pipe(Effect.orDie);
      yield* fileSystem
        .writeFileString(
          transcriptPath,
          encodeReplayJson({
            scenario: transcript.scenario,
            mode: "multi-session",
            initialize: transcript.initialize,
            sessions: transcript.sessions,
          }),
        )
        .pipe(Effect.orDie);
      const adapter = yield* makeKiroAdapter({
        instanceId: ProviderInstanceId.make("kiro"),
        settings: KIRO_REPLAY_SETTINGS,
        environment: {},
        selfInvocation: yield* resolveSelfInvocation(),
        internalSharedConnection: true,
        internalSharedProviderSession: true,
        internalSharedSpawn: (input) => {
          options.onSharedSpawn?.();
          return {
            command: process.execPath,
            args: ["--experimental-strip-types", scriptPath],
            cwd: input.cwd,
            env: {
              ...process.env,
              T3_ACP_REPLAY_TRANSCRIPT_PATH: transcriptPath,
              T3_ACP_REPLAY_STATUS_PATH: statusPath,
              T3_ACP_REPLAY_WORKSPACE: input.cwd,
              ...(options.shellListeners === true
                ? { T3_ACP_REPLAY_SHELL_LISTENERS_DIR: replayDir }
                : {}),
            },
          };
        },
        assertComplete: makeSharedProviderSessionCompletenessAssertion(
          fileSystem,
          statusPath,
          transcript.scenario,
        ),
      });
      return [adapter];
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(layerHost, NodeServices.layer, IdAllocator.layer).pipe(
        Layer.provideMerge(NodeCrypto.layer),
      ),
    ),
    Layer.merge(
      Layer.effectDiscard(
        Effect.addFinalizer(() => Effect.sync(() => options.replayGate?.releaseAll())),
      ),
    ),
  );
}

export function makeKiroSharedProviderSessionReplayHarness(
  options: {
    readonly onSharedSpawn?: () => void;
    readonly shellListeners?: boolean;
    readonly onReplayDirectory?: (directory: string) => void;
  } = {},
): OrchestratorV2ProviderReplayHarness<KiroSharedProviderSessionReplayTranscript, never> {
  return {
    driver: KIRO_PROVIDER,
    decodeTranscript: (transcript) =>
      Effect.succeed(transcript as KiroSharedProviderSessionReplayTranscript),
    makeProviderAdapterRegistryLayer: (transcript, layerOptions) =>
      layerKiroSharedProviderSessionReplay(transcript, {
        ...layerOptions,
        ...(options.onSharedSpawn === undefined ? {} : { onSharedSpawn: options.onSharedSpawn }),
        ...(options.shellListeners === undefined ? {} : { shellListeners: options.shellListeners }),
        ...(options.onReplayDirectory === undefined
          ? {}
          : { onReplayDirectory: options.onReplayDirectory }),
      }),
  };
}
