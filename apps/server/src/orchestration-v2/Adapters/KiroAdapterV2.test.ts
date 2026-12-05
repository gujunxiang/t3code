import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type ProviderApprovalDecision,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  type ProviderTurnId,
  RunAttemptId,
  RunId,
  type RuntimeMode,
  type RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  ProviderAdapterTurnStartError,
  type ProviderAdapterV2Error,
  type ProviderAdapterV2Event,
  type ProviderAdapterV2TurnInput,
  ProviderCompactionUnsupportedError,
  ProviderAdapterV2RuntimePolicy,
} from "@t3tools/provider-core/server/ProviderAdapter";
import {
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
  makeTurnInput,
} from "./AcpAdapterV2.testkit.ts";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@t3tools/provider-testing/replayGate";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";
import { KiroSettings } from "@t3tools/provider-kiro/settings";
import {
  KIRO_PROVIDER,
  kiroApprovalOptions,
  kiroAutopilotValue,
  kiroPermissionDisposition,
  makeKiroAdapterV2,
} from "@t3tools/provider-kiro/testing";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const SESSION_ID = "sess_abb5e0cf-d4a2-4360-9f03-2f8f0889a707";
const KIRO_HTTP_MCP_ENDPOINT = "http://127.0.0.1:3773/mcp";
const KIRO_HTTP_MCP_AUTHORIZATION = "Bearer kiro-test-token";
const ENABLED_KIRO_SETTINGS = Schema.decodeSync(KiroSettings)({ enabled: true });

type Frame = Record<string, unknown>;
const outbound = (method: string, params: unknown = "<any>", label = method): Frame => ({
  type: "expect_outbound",
  label,
  frame: { kind: "request", method, params },
});
const answer = (method: string, result: unknown, label = `${method}.result`): Frame => ({
  type: "emit_inbound",
  label,
  frame: { kind: "response", method, result },
});
const update = (sessionUpdate: Record<string, unknown>): Frame => ({
  type: "emit_inbound",
  label: `update.${String(sessionUpdate.sessionUpdate)}`,
  frame: {
    kind: "notification",
    method: "session/update",
    params: { sessionId: SESSION_ID, update: sessionUpdate },
  },
});
const kiroNotification = (method: string, params: unknown): Frame => ({
  type: "emit_inbound",
  label: method,
  frame: { kind: "notification", method, params },
});

/**
 * Kiro CLI 2.27.0 (KAS 0.66.22) `initialize` result, recorded with
 * `kiro-cli acp --agent-engine=v3 --auth-method=cli`. Only the extension
 * method list is shortened and the log paths dropped.
 */
const KIRO_V3_INITIALIZE = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, embeddedContext: true },
    mcpCapabilities: { http: true, sse: true },
    sessionCapabilities: {
      list: {},
      close: {},
      delete: {},
      fork: { _meta: { kiro: { messageId: true } } },
    },
    _meta: {
      kiro: {
        checkpoints: true,
        sessionList: true,
        policyNotifications: true,
        extensionMethods: ["_kiro/session/context", "_kiro/session/compact", "_kiro/knowledge"],
        sessionSources: ["local", "remote"],
        sessionListScopes: ["workspace", "user"],
        executionTargets: ["local", "cloud-sandbox"],
        replayMarking: true,
      },
    },
  },
  authMethods: [
    { id: "aws-builder-id", name: "AWS Builder ID" },
    { id: "aws-iam-identity-center", name: "AWS IAM Identity Center" },
  ],
};

/** A deployment that advertises no Kiro extensions at all. */
const KIRO_V3_INITIALIZE_WITHOUT_EXTENSIONS = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, embeddedContext: true },
    mcpCapabilities: { http: true, sse: true },
  },
  authMethods: [],
};

const option = (value: string, name = value) => ({ value, name });
const autopilotOption = (currentValue: "on" | "off") => ({
  type: "select",
  id: "autopilot",
  name: "Autopilot",
  currentValue,
  options: [option("on", "Autopilot"), option("off", "Supervised")],
});
const modeOption = {
  type: "select",
  id: "mode",
  name: "Mode",
  category: "mode",
  currentValue: "vibe",
  options: [option("vibe", "Default"), option("spec", "Spec"), option("plan", "Plan")],
};
// Recorded sessions without a signed-in account carry no `model` option; the
// migration guide documents it as `configId: "model"`.
const modelOption = (currentValue: string) => ({
  type: "select",
  id: "model",
  name: "Model",
  category: "model",
  currentValue,
  options: [option("auto", "Auto"), option("claude-sonnet", "Claude Sonnet")],
});

/**
 * Kiro's `model` option as 2.27.0 advertises it (fixtures/kiro_model_switch),
 * trimmed to three choices. Each choice's `_meta.kiro` names its effort levels.
 */
const kiroModelChoice = (
  value: string,
  name: string,
  effort?: { readonly levels: ReadonlyArray<string>; readonly defaultLevel: string },
) => ({
  value,
  name,
  _meta: {
    kiro:
      effort === undefined
        ? { hasEffort: false, thinkingToggleable: false }
        : {
            hasEffort: true,
            effortSchemaPath: "output_config",
            effortLevels: effort.levels,
            defaultEffortLevel: effort.defaultLevel,
            thinkingToggleable: false,
          },
  },
});
const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_4_6_EFFORT_LEVELS = ["low", "medium", "high", "max"];
const kiroModelOption = (currentValue: string) => ({
  type: "select",
  id: "model",
  name: "Model",
  category: "model",
  currentValue,
  options: [
    kiroModelChoice("auto", "Auto"),
    kiroModelChoice("claude-opus-5.5", "Claude Opus 5.5", {
      levels: CLAUDE_EFFORT_LEVELS,
      defaultLevel: "medium",
    }),
    kiroModelChoice("claude-opus-4.6", "Claude Opus 4.6", {
      levels: CLAUDE_4_6_EFFORT_LEVELS,
      defaultLevel: "high",
    }),
    kiroModelChoice("claude-sonnet-4.5", "Claude Sonnet 4.5"),
  ],
});
/**
 * Kiro's effort option as kiro-cli 2.27.0 advertised it to a direct ACP probe
 * on Claude Opus 5.5: a `thought_level` select with id `effortLevel`, present
 * only while a model with effort runs and starting at that model's default
 * level. No replay fixture records it yet.
 */
const effortOption = (currentValue: string, levels: ReadonlyArray<string>) => ({
  type: "select",
  id: "effortLevel",
  name: "Effort",
  category: "thought_level",
  currentValue,
  options: levels.map((level) => option(level)),
});
const setConfig = (configId: string, value: string) =>
  outbound("session/set_config_option", { sessionId: SESSION_ID, configId, value });
const configResult = (configOptions: ReadonlyArray<unknown>) =>
  answer("session/set_config_option", { configOptions });
const reasoning = (value: string) => [{ id: "reasoningEffort", value }];

/** Kiro's `session/new` result, recorded from 2.27.0 and trimmed to what T3 reads. */
const sessionSetup = (configOptions: ReadonlyArray<unknown>) => ({
  _meta: { schemaVersion: "1.0.0", id: SESSION_ID, agentMode: "vibe", source: "local" },
  sessionId: SESSION_ID,
  modes: {
    currentModeId: "vibe",
    availableModes: [
      { id: "vibe", name: "Default" },
      { id: "spec", name: "Spec" },
      { id: "plan", name: "Plan" },
    ],
  },
  configOptions,
});

/** What Kiro sends right after `initialize` and around `session/new`, all unknown to T3. */
const kiroSessionNoise: ReadonlyArray<Frame> = [
  kiroNotification("_kiro/mcp/status", { sessionId: SESSION_ID, servers: [] }),
  kiroNotification("_kiro/sessions/changed", { upserted: [], deleted: [] }),
];

// Kiro advertises `sessionCapabilities.close`, so T3 closes the session on teardown.
const closeSession: ReadonlyArray<Frame> = [
  outbound("session/close", { sessionId: SESSION_ID }),
  answer("session/close", {}),
];

const turnPrompt = outbound("session/prompt", {
  sessionId: SESSION_ID,
  prompt: "<any>",
});

const openSessionFrames = (input: {
  readonly initialize: unknown;
  readonly configOptions: ReadonlyArray<unknown>;
  readonly mcpServers?: unknown;
}): ReadonlyArray<Frame> => [
  outbound("initialize"),
  answer("initialize", input.initialize),
  outbound("session/new", {
    cwd: "<workspace>",
    mcpServers: input.mcpServers ?? "<any>",
  }),
  ...kiroSessionNoise,
  answer("session/new", sessionSetup(input.configOptions)),
  // Supervised threads run Kiro with Autopilot off, its native ask-first posture.
  outbound("session/set_config_option", {
    sessionId: SESSION_ID,
    configId: "autopilot",
    value: "off",
  }),
  answer("session/set_config_option", {
    configOptions: input.configOptions.map((entry) =>
      (entry as { id: string }).id === "autopilot" ? autopilotOption("off") : entry,
    ),
  }),
];

const runKiroScript = Effect.fn("runKiroScript")(function* (input: {
  readonly scenario: string;
  readonly frames: ReadonlyArray<Frame>;
  readonly model?: string;
  /** Option selections (e.g. reasoningEffort) for the session and `startTurn`. */
  readonly options?: ModelSelection["options"];
  readonly runtimeMode?: RuntimeMode;
  /** Holds the script's inbound frames at labels the test releases. */
  readonly replayGate?: ProviderReplayGate;
  readonly testHooks?: Parameters<typeof makeKiroAdapterV2>[0]["testHooks"];
  /** Seeds T3's MCP provider session before the adapter opens the Kiro session. */
  readonly mcpSessionConfig?: Pick<McpProviderSessionConfig, "endpoint" | "authorizationHeader">;
  /** The threshold read from the user's Kiro `cli.json`. */
  readonly autoCompactionThreshold?: number;
  /** Wraps the runtime's `session/cancel` send. */
  readonly wrapCancel?: (
    send: AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"];
  readonly drive: (session: {
    readonly events: Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error>;
    readonly startTurn: Effect.Effect<void, ProviderAdapterV2Error>;
    /** Starts turn `ordinal` (from 1) on `model`, with `options` if given. */
    readonly startTurnOn: (
      ordinal: number,
      model: string,
      options?: ModelSelection["options"],
    ) => Effect.Effect<void, ProviderAdapterV2Error>;
    /** Runs T3's compact action as turn `ordinal`. */
    readonly compact: (ordinal: number) => Effect.Effect<void, ProviderAdapterV2Error>;
    readonly interrupt: (
      providerTurnId: ProviderTurnId,
    ) => Effect.Effect<void, ProviderAdapterV2Error>;
    readonly respond: (
      requestId: RuntimeRequestId,
      decision: ProviderApprovalDecision,
    ) => Effect.Effect<void, ProviderAdapterV2Error>;
  }) => Effect.Effect<void, ProviderAdapterV2Error>;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const replayDir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: `t3-kiro-${input.scenario}-`,
  });
  const statusPath = path.join(replayDir, "status.json");
  const transcript = yield* decodeAcpReplayTranscript(
    {
      provider: KIRO_PROVIDER,
      protocol: "acp.ndjson-jsonrpc",
      version: "1",
      scenario: input.scenario,
      entries: input.frames as never,
    },
    KIRO_PROVIDER,
  );
  const instanceId = ProviderInstanceId.make(`kiro-${input.scenario}`);
  const scriptPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
  );
  const adapter = yield* makeKiroAdapterV2({
    instanceId,
    settings: ENABLED_KIRO_SETTINGS,
    environment: {},
    selfInvocation: yield* resolveSelfInvocation(),
    makeRuntime: (runtimeInput) =>
      makeAcpReplayRuntime({
        transcript,
        statusPath,
        scriptPath,
        childProcessSpawner,
        fileSystem,
        ...(input.replayGate === undefined ? {} : { replayGate: input.replayGate }),
      })(runtimeInput).pipe(
        Effect.map((runtime) =>
          input.wrapCancel === undefined
            ? runtime
            : { ...runtime, cancel: input.wrapCancel(runtime.cancel) },
        ),
      ),
    ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
    ...(input.autoCompactionThreshold === undefined
      ? {}
      : { autoCompactionThreshold: () => Effect.succeed(input.autoCompactionThreshold) }),
  });
  // Held frames must not outlive a failed drive and wedge teardown.
  yield* Effect.addFinalizer(() => Effect.sync(() => input.replayGate?.releaseAll()));
  const threadId = ThreadId.make(`thread-kiro-${input.scenario}`);
  const modelSelection = {
    instanceId,
    model: input.model ?? "default",
    ...(input.options === undefined ? {} : { options: input.options }),
  };
  const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: input.runtimeMode ?? "approval-required",
    interactionMode: "default",
    cwd: replayDir,
  });
  yield* Effect.gen(function* () {
    if (input.mcpSessionConfig !== undefined) {
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make(`env-kiro-${input.scenario}`),
        threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-kiro-mcp-${input.scenario}`),
        providerInstanceId: instanceId,
        endpoint: input.mcpSessionConfig.endpoint,
        authorizationHeader: input.mcpSessionConfig.authorizationHeader,
        browserToolsAvailable: true,
      });
    }
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-kiro-${input.scenario}`),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
    const now = yield* DateTime.now;
    const turnInput = (
      ordinal: number,
      model: string,
      options?: ModelSelection["options"],
      text = "Say hello",
    ): ProviderAdapterV2TurnInput => {
      const suffix = `${threadId}:${ordinal}`;
      const turnSelection = { instanceId, model, ...(options === undefined ? {} : { options }) };
      return {
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make(`project:${threadId}`),
          title: "Kiro adapter test",
          providerInstanceId: instanceId,
          modelSelection: turnSelection,
          runtimeMode: runtimePolicy.runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make(`run:${suffix}`),
        runOrdinal: ordinal,
        providerTurnOrdinal: ordinal,
        attemptId: RunAttemptId.make(`attempt:${suffix}`),
        rootNodeId: NodeId.make(`node:${suffix}`),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`message:${suffix}`),
          text,
          attachments: [],
        },
        modelSelection: turnSelection,
        runtimePolicy,
      };
    };
    const startTurnOn = (ordinal: number, model: string, options?: ModelSelection["options"]) =>
      session.startTurn(turnInput(ordinal, model, options));
    const compact = (ordinal: number) =>
      session.compactThread === undefined
        ? Effect.die("Kiro adapter does not offer compactThread")
        : session.compactThread(
            turnInput(ordinal, modelSelection.model, input.options, "/compact"),
          );
    yield* input.drive({
      events: session.events,
      startTurn: startTurnOn(1, modelSelection.model, input.options),
      startTurnOn,
      compact,
      interrupt: (providerTurnId) => session.interruptTurn({ providerThread, providerTurnId }),
      respond: (requestId, decision) => session.respondToRuntimeRequest({ requestId, decision }),
    });
  }).pipe(Effect.scoped);
  // Closing the session stops the replay agent; every scripted frame must be used.
  yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
});

const collectTurn = (events: Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error>) =>
  events.pipe(
    Stream.takeUntil((event) => event.type === "turn.terminal"),
    Stream.runCollect,
    Effect.map((collected) => Array.from(collected)),
  );

const terminalStatus = (events: ReadonlyArray<ProviderAdapterV2Event>) => {
  const terminal = events.find((event) => event.type === "turn.terminal");
  return terminal?.type === "turn.terminal" ? terminal.status : undefined;
};

describe("KiroAdapterV2", () => {
  it.effect("publishes Kiro context usage as a percentage-only snapshot", () =>
    runKiroScript({
      scenario: "context-usage",
      frames: [
        ...openSessionFrames({
          initialize: KIRO_V3_INITIALIZE,
          configOptions: [modeOption, modelOption("auto"), autopilotOption("on")],
        }),
        turnPrompt,
        update({
          sessionUpdate: "session_info_update",
          _meta: {
            kiro: {
              kind: "context_usage",
              contextUsage: { usagePercentage: 9.38 },
              usagePercentage: 9.38,
            },
          },
        }),
        answer("session/prompt", { stopReason: "end_turn" }),
        ...closeSession,
      ],
      drive: ({ events, startTurn }) =>
        Effect.gen(function* () {
          yield* startTurn;
          const collected = yield* collectTurn(events);
          const usage = collected.findLast(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.contextUsage !== null,
          );
          assert.equal(
            usage?.type === "provider_thread.updated"
              ? usage.providerThread.contextUsage?.usedTokens
              : null,
            undefined,
          );
          assert.equal(
            usage?.type === "provider_thread.updated"
              ? usage.providerThread.contextUsage?.usedPercentage
              : null,
            9.38,
          );
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("opens a session and refuses compaction on a deployment with no Kiro extensions", () =>
    runKiroScript({
      scenario: "no-extensions",
      frames: [
        outbound("initialize"),
        answer("initialize", KIRO_V3_INITIALIZE_WITHOUT_EXTENSIONS),
        outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
        // No autopilot option advertised, so T3 sends no config write.
        answer("session/new", sessionSetup([modeOption])),
        turnPrompt,
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ok" },
        }),
        answer("session/prompt", { stopReason: "end_turn" }),
      ],
      drive: ({ events, startTurn, compact }) =>
        Effect.gen(function* () {
          yield* startTurn;
          assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
          // `_kiro/session/compact` is not advertised, so T3 must not send it.
          const compacted = yield* Effect.exit(compact(2));
          const error = Exit.isFailure(compacted) ? Cause.squash(compacted.cause) : undefined;
          assert.instanceOf(error, ProviderAdapterTurnStartError);
          assert.instanceOf(
            (error as ProviderAdapterTurnStartError).cause,
            ProviderCompactionUnsupportedError,
          );
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("sends the user's cli.json compaction threshold within Kiro's advertised range", () =>
    runKiroScript({
      scenario: "compaction-threshold",
      autoCompactionThreshold: 35,
      frames: [
        outbound("initialize"),
        answer("initialize", {
          ...KIRO_V3_INITIALIZE_WITHOUT_EXTENSIONS,
          agentCapabilities: {
            ...KIRO_V3_INITIALIZE_WITHOUT_EXTENSIONS.agentCapabilities,
            _meta: { kiro: { autoCompactionThreshold: { min: 0, max: 80, default: 80 } } },
          },
        }),
        outbound("session/new", {
          cwd: "<workspace>",
          mcpServers: "<any>",
          _meta: {
            kiro: { settings: { compaction: { enabled: true, autoCompactionThreshold: 35 } } },
          },
        }),
        answer("session/new", sessionSetup([modeOption])),
      ],
      drive: () => Effect.void,
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("sends no compaction threshold to a Kiro that advertises no range", () =>
    runKiroScript({
      scenario: "compaction-threshold-unadvertised",
      autoCompactionThreshold: 35,
      frames: [
        outbound("initialize"),
        answer("initialize", KIRO_V3_INITIALIZE_WITHOUT_EXTENSIONS),
        outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
        answer("session/new", sessionSetup([modeOption])),
      ],
      drive: () => Effect.void,
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("switches back to Kiro's default model after a named one", () =>
    runKiroScript({
      scenario: "default-after-named",
      frames: [
        ...openSessionFrames({
          initialize: KIRO_V3_INITIALIZE,
          configOptions: [modeOption, modelOption("auto"), autopilotOption("on")],
        }),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        outbound("session/set_config_option", {
          sessionId: SESSION_ID,
          configId: "model",
          value: "claude-sonnet",
        }),
        answer("session/set_config_option", {
          configOptions: [modeOption, modelOption("claude-sonnet"), autopilotOption("off")],
        }),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        // "Kiro default" is Kiro's `auto`, so the session leaves the named model.
        outbound("session/set_config_option", {
          sessionId: SESSION_ID,
          configId: "model",
          value: "auto",
        }),
        answer("session/set_config_option", {
          configOptions: [modeOption, modelOption("auto"), autopilotOption("off")],
        }),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        ...closeSession,
      ],
      drive: ({ events, startTurnOn }) =>
        Effect.gen(function* () {
          // The session already runs `auto`, so the first default turn sends no write.
          for (const [ordinal, model] of [
            [1, "default"],
            [2, "claude-sonnet"],
            [3, "default"],
          ] as const) {
            yield* startTurnOn(ordinal, model);
            assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
          }
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("sets the thread's effort once the model write advertises it, and after a switch", () =>
    runKiroScript({
      scenario: "effort-after-model",
      frames: [
        outbound("initialize"),
        answer("initialize", KIRO_V3_INITIALIZE),
        outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
        // On `auto` Kiro offers no effort option.
        answer(
          "session/new",
          sessionSetup([modeOption, kiroModelOption("auto"), autopilotOption("on")]),
        ),
        // Turn 1: the model write's result is the first to advertise effort,
        // at the model's default, so the chosen level goes out after it.
        setConfig("model", "claude-opus-5.5"),
        configResult([
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("on"),
          effortOption("medium", CLAUDE_EFFORT_LEVELS),
        ]),
        setConfig("effortLevel", "high"),
        configResult([
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("on"),
          effortOption("high", CLAUDE_EFFORT_LEVELS),
        ]),
        setConfig("autopilot", "off"),
        configResult([
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("off"),
          effortOption("high", CLAUDE_EFFORT_LEVELS),
        ]),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        // Turn 2: same model and effort, so nothing is written.
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        // Turn 3: a model without effort drops the option; no effort write.
        setConfig("model", "claude-sonnet-4.5"),
        configResult([modeOption, kiroModelOption("claude-sonnet-4.5"), autopilotOption("off")]),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        // Turn 4: back on an effort model, Kiro starts at its default again.
        setConfig("model", "claude-opus-5.5"),
        configResult([
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("off"),
          effortOption("medium", CLAUDE_EFFORT_LEVELS),
        ]),
        setConfig("effortLevel", "high"),
        configResult([
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("off"),
          effortOption("high", CLAUDE_EFFORT_LEVELS),
        ]),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        ...closeSession,
      ],
      model: "claude-opus-5.5",
      options: reasoning("high"),
      drive: ({ events, startTurnOn }) =>
        Effect.gen(function* () {
          for (const [ordinal, model] of [
            [1, "claude-opus-5.5"],
            [2, "claude-opus-5.5"],
            [3, "claude-sonnet-4.5"],
            [4, "claude-opus-5.5"],
          ] as const) {
            yield* startTurnOn(ordinal, model, reasoning("high"));
            assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
          }
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("waits for Kiro to advertise the model before setting its effort", () =>
    runKiroScript({
      scenario: "effort-after-advert",
      frames: [
        outbound("initialize"),
        answer("initialize", KIRO_V3_INITIALIZE),
        outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
        // Kiro 2.27.0 leaves `model` out of `session/new`.
        answer("session/new", sessionSetup([modeOption, autopilotOption("on")])),
        // Written before Kiro advertised anything: the result carries neither
        // the model nor its effort, and an effort write now would be ignored.
        setConfig("model", "claude-opus-5.5"),
        configResult([modeOption, autopilotOption("on")]),
        update({
          sessionUpdate: "config_option_update",
          configOptions: [
            modeOption,
            kiroModelOption("claude-opus-5.5"),
            effortOption("medium", CLAUDE_EFFORT_LEVELS),
            autopilotOption("on"),
          ],
        }),
        setConfig("effortLevel", "high"),
        configResult([
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          effortOption("high", CLAUDE_EFFORT_LEVELS),
          autopilotOption("on"),
        ]),
        setConfig("autopilot", "off"),
        configResult([
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          effortOption("high", CLAUDE_EFFORT_LEVELS),
          autopilotOption("off"),
        ]),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        ...closeSession,
      ],
      model: "claude-opus-5.5",
      options: reasoning("high"),
      drive: ({ events, startTurnOn }) =>
        Effect.gen(function* () {
          yield* startTurnOn(1, "claude-opus-5.5", reasoning("high"));
          assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("never sends an effort level the model does not offer", () =>
    runKiroScript({
      scenario: "effort-not-offered",
      frames: [
        outbound("initialize"),
        answer("initialize", KIRO_V3_INITIALIZE),
        outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
        answer(
          "session/new",
          sessionSetup([modeOption, kiroModelOption("auto"), autopilotOption("on")]),
        ),
        // Turn 1 asks for xhigh, which Opus 4.6 does not offer: no effort
        // write, and the turn runs at Kiro's default.
        setConfig("model", "claude-opus-4.6"),
        configResult([
          modeOption,
          kiroModelOption("claude-opus-4.6"),
          autopilotOption("on"),
          effortOption("high", CLAUDE_4_6_EFFORT_LEVELS),
        ]),
        setConfig("autopilot", "off"),
        configResult([
          modeOption,
          kiroModelOption("claude-opus-4.6"),
          autopilotOption("off"),
          effortOption("high", CLAUDE_4_6_EFFORT_LEVELS),
        ]),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        // Turn 2 picks max, which it offers.
        setConfig("effortLevel", "max"),
        configResult([
          modeOption,
          kiroModelOption("claude-opus-4.6"),
          autopilotOption("off"),
          effortOption("max", CLAUDE_4_6_EFFORT_LEVELS),
        ]),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        ...closeSession,
      ],
      model: "claude-opus-4.6",
      options: reasoning("xhigh"),
      drive: ({ events, startTurnOn }) =>
        Effect.gen(function* () {
          for (const [ordinal, effort] of [
            [1, "xhigh"],
            [2, "max"],
          ] as const) {
            yield* startTurnOn(ordinal, "claude-opus-4.6", reasoning(effort));
            assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
          }
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("answers a stale 'this session' approval with Kiro's allow_once", () =>
    runKiroScript({
      scenario: "stale-session-approval",
      frames: [
        ...openSessionFrames({
          initialize: KIRO_V3_INITIALIZE,
          configOptions: [modeOption, autopilotOption("on")],
        }),
        turnPrompt,
        {
          type: "emit_inbound",
          label: "session/request_permission",
          frame: {
            kind: "request",
            method: "session/request_permission",
            // Kiro 2.27's options for a write (kiro_supervised_transcript.ndjson).
            params: {
              sessionId: SESSION_ID,
              toolCall: { toolCallId: "call-1", title: "Write File", kind: "edit" },
              options: [
                { optionId: "accept", name: "Allow", kind: "allow_once" },
                { optionId: "always-accept", name: "Always allow", kind: "allow_always" },
                { optionId: "reject", name: "Deny", kind: "reject_once" },
              ],
            },
          },
        },
        // The card offered no "this session" choice, so the answer is one-time
        // rather than Kiro's workspace-wide `allow_always`.
        {
          type: "expect_outbound",
          label: "session/request_permission.result",
          frame: {
            kind: "response",
            method: "session/request_permission",
            result: { outcome: { outcome: "selected", optionId: "accept" } },
          },
        },
        answer("session/prompt", { stopReason: "end_turn" }),
        ...closeSession,
      ],
      drive: ({ events, startTurn, respond }) =>
        Effect.gen(function* () {
          const pending = yield* Deferred.make<RuntimeRequestId>();
          const turn = yield* collectTurn(
            events.pipe(
              Stream.tap((event) =>
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
                  ? Deferred.succeed(pending, event.runtimeRequest.id)
                  : Effect.void,
              ),
            ),
          ).pipe(Effect.forkChild);
          yield* startTurn;
          yield* respond(yield* Deferred.await(pending), "acceptForSession");
          assert.equal(terminalStatus(yield* Fiber.join(turn)), "completed");
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("sends a model Kiro does not list, and fails with Kiro's own message", () =>
    runKiroScript({
      scenario: "unlisted-model",
      model: "claude-opus-9",
      frames: [
        outbound("initialize"),
        answer("initialize", KIRO_V3_INITIALIZE),
        outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
        // Kiro has already listed its models, without the thread's custom one.
        answer(
          "session/new",
          sessionSetup([modeOption, modelOption("auto"), autopilotOption("on")]),
        ),
        // Shapes from kiro-cli 2.27.0, probed live with this id: Kiro takes
        // the write and fails the prompt.
        setConfig("model", "claude-opus-9"),
        configResult([modeOption, modelOption("claude-opus-9"), autopilotOption("on")]),
        setConfig("autopilot", "off"),
        configResult([modeOption, modelOption("claude-opus-9"), autopilotOption("off")]),
        turnPrompt,
        {
          type: "emit_inbound",
          label: "session/prompt.error",
          frame: {
            kind: "response",
            method: "session/prompt",
            error: {
              code: -32000,
              message:
                "The model 'claude-opus-9' is not available. Please select a different model and try again.",
              data: { errorType: "InvalidModelError", retryErrorType: "CLIENT_ERROR" },
            },
          },
        },
        ...closeSession,
      ],
      drive: ({ events, startTurn }) =>
        Effect.gen(function* () {
          yield* startTurn;
          const terminal = (yield* collectTurn(events)).find(
            (event) => event.type === "turn.terminal",
          );
          if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
            return yield* Effect.die("the unavailable model must fail its turn");
          }
          assert.include(terminal.failure.message, "'claude-opus-9' is not available");
        }),
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("KiroAdapterV2 agents", () => {
  // A user agent from `~/.kiro/agents` whose config sets `"model": "claude-sonnet-4.5"`.
  const agentModeOption = (currentValue: string) => ({
    ...modeOption,
    currentValue,
    options: [...modeOption.options, option("reviewer", "reviewer")],
  });
  const agent = (value: string) => [{ id: "mode", value }];

  it.effect("selects the thread's agent before its model, which the agent would replace", () =>
    runKiroScript({
      scenario: "agent-then-model",
      model: "claude-opus-5.5",
      options: agent("reviewer"),
      frames: [
        outbound("initialize"),
        answer("initialize", KIRO_V3_INITIALIZE),
        outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
        answer(
          "session/new",
          sessionSetup([agentModeOption("vibe"), kiroModelOption("auto"), autopilotOption("on")]),
        ),
        // Shapes from kiro-cli 2.27.0, probed live: switching to an agent runs
        // the agent's own model.
        setConfig("mode", "reviewer"),
        configResult([
          agentModeOption("reviewer"),
          kiroModelOption("claude-sonnet-4.5"),
          autopilotOption("on"),
        ]),
        setConfig("model", "claude-opus-5.5"),
        configResult([
          agentModeOption("reviewer"),
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("on"),
        ]),
        setConfig("autopilot", "off"),
        configResult([
          agentModeOption("reviewer"),
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("off"),
        ]),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        // Turn 2 picks Spec; its model is the thread's again.
        setConfig("mode", "spec"),
        configResult([
          agentModeOption("spec"),
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("off"),
        ]),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        ...closeSession,
      ],
      drive: ({ events, startTurnOn }) =>
        Effect.gen(function* () {
          yield* startTurnOn(1, "claude-opus-5.5", agent("reviewer"));
          assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
          yield* startTurnOn(2, "claude-opus-5.5", agent("spec"));
          assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("puts Kiro default back after an agent switch moved the session off it", () =>
    runKiroScript({
      scenario: "agent-then-default-model",
      options: agent("reviewer"),
      frames: [
        outbound("initialize"),
        answer("initialize", KIRO_V3_INITIALIZE),
        outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
        // A new session has not advertised `model` yet.
        answer("session/new", sessionSetup([agentModeOption("vibe"), autopilotOption("on")])),
        setConfig("mode", "reviewer"),
        configResult([
          agentModeOption("reviewer"),
          kiroModelOption("claude-sonnet-4.5"),
          autopilotOption("on"),
        ]),
        setConfig("model", "auto"),
        configResult([agentModeOption("reviewer"), kiroModelOption("auto"), autopilotOption("on")]),
        setConfig("autopilot", "off"),
        configResult([
          agentModeOption("reviewer"),
          kiroModelOption("auto"),
          autopilotOption("off"),
        ]),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        ...closeSession,
      ],
      drive: ({ events, startTurn }) =>
        Effect.gen(function* () {
          yield* startTurn;
          assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps the session's agent when the thread's agent no longer exists", () =>
    runKiroScript({
      scenario: "agent-removed",
      options: agent("deleted-agent"),
      frames: [
        outbound("initialize"),
        answer("initialize", KIRO_V3_INITIALIZE),
        outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
        // No `mode` write: the replay agent fails on any frame not scripted here.
        answer(
          "session/new",
          sessionSetup([agentModeOption("vibe"), kiroModelOption("auto"), autopilotOption("on")]),
        ),
        setConfig("autopilot", "off"),
        configResult([agentModeOption("vibe"), kiroModelOption("auto"), autopilotOption("off")]),
        turnPrompt,
        answer("session/prompt", { stopReason: "end_turn" }),
        ...closeSession,
      ],
      drive: ({ events, startTurn }) =>
        Effect.gen(function* () {
          yield* startTurn;
          assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
        }),
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("KiroAdapterV2 early Stop", () => {
  // Stop holds its cancel until Kiro starts the prompt, for at most 2 s.
  // Replay gates hold Kiro's frames until Stop is holding; reaching a gate's
  // label means every frame before it was handled. The test clock moves only
  // where a test adjusts it, so the 2 s bound releases a cancel nowhere else.
  const kiroInfo = (label: string, kiro: Record<string, unknown>): Frame => ({
    ...update({ sessionUpdate: "session_info_update", _meta: { kiro } }),
    label,
  });
  // Shapes recorded from Kiro 2.27 (fixtures/queued_turn/kiro_transcript.ndjson).
  const messageIdEcho = kiroInfo("message-id", {
    userMessageId: "message-2",
    kind: "user_message_id_assigned",
  });
  const turnStart = kiroInfo("turn-start", {
    turnStart: true,
    kind: "turn_start",
    messageId: "message-2-turn-start",
  });
  const cancel: Frame = {
    type: "expect_outbound",
    label: "session/cancel",
    frame: { kind: "notification", method: "session/cancel", params: { sessionId: SESSION_ID } },
  };
  const cancelled = answer("session/prompt", { stopReason: "cancelled" });
  const runningProviderTurnId = (event: ProviderAdapterV2Event) =>
    event.type === "provider_turn.updated" && event.providerTurn.status === "running"
      ? event.providerTurn.id
      : undefined;

  /**
   * Runs a Kiro turn and presses Stop as soon as it runs. Once Stop holds its
   * cancel, `drive` gets the replay gate, a receipt for the cancel T3 sends,
   * and Stop's exit.
   */
  const earlyStop = (input: {
    readonly frames: ReadonlyArray<Frame>;
    readonly gates: ReadonlyArray<string>;
    readonly drive: (stop: {
      readonly replayGate: ProviderReplayGate;
      readonly cancelSent: Deferred.Deferred<void>;
      /** Completed once the cancel was written, right before Stop's acknowledgement wait. */
      readonly cancelWritten: Deferred.Deferred<void>;
      readonly stopFiber: Fiber.Fiber<Exit.Exit<void, ProviderAdapterV2Error>>;
    }) => Effect.Effect<void>;
  }) =>
    Effect.gen(function* () {
      const replayGate = makeProviderReplayGate(input.gates);
      const cancelHeld = yield* Deferred.make<void>();
      const cancelSent = yield* Deferred.make<void>();
      const cancelWritten = yield* Deferred.make<void>();
      yield* runKiroScript({
        scenario: "early-stop",
        replayGate,
        testHooks: {
          onCancelHeld: () => Deferred.succeed(cancelHeld, undefined).pipe(Effect.asVoid),
        },
        // `cancelSent` marks the decision to cancel, `cancelWritten` the write.
        wrapCancel: (send) =>
          Deferred.succeed(cancelSent, undefined).pipe(
            Effect.andThen(send),
            Effect.andThen(Deferred.succeed(cancelWritten, undefined)),
            Effect.asVoid,
          ),
        frames: [
          ...openSessionFrames({
            initialize: KIRO_V3_INITIALIZE,
            configOptions: [modeOption, autopilotOption("on")],
          }),
          turnPrompt,
          ...input.frames,
          ...closeSession,
        ],
        drive: ({ events, startTurn, interrupt }) =>
          Effect.gen(function* () {
            const running = yield* Deferred.make<ProviderTurnId>();
            const turn = yield* collectTurn(
              events.pipe(
                Stream.tap((event) => {
                  const providerTurnId = runningProviderTurnId(event);
                  return providerTurnId === undefined
                    ? Effect.void
                    : Deferred.succeed(running, providerTurnId);
                }),
              ),
            ).pipe(Effect.forkChild);
            yield* startTurn;
            const stop = yield* interrupt(yield* Deferred.await(running)).pipe(
              Effect.exit,
              Effect.forkChild,
            );
            yield* Deferred.await(cancelHeld);
            yield* input.drive({ replayGate, cancelSent, cancelWritten, stopFiber: stop });
            // Stop decides the run's outcome. A Stop Kiro never acknowledges leaves the
            // turn open, since Kiro may still be working, for the user to Force stop.
            if (Exit.isSuccess(yield* Fiber.join(stop))) {
              assert.equal(terminalStatus(yield* Fiber.join(turn)), "interrupted");
            } else {
              assert.isUndefined(turn.pollUnsafe());
            }
          }),
      });
    }).pipe(Effect.provide(testLayer), Effect.scoped);

  /**
   * Lets Kiro's frames through one gate at a time. No cancel may go out
   * before the last gate's frame, and Stop must succeed.
   */
  const releaseInOrder = (input: {
    readonly frames: ReadonlyArray<Frame>;
    readonly gates: ReadonlyArray<string>;
    readonly expectCancel: boolean;
  }) =>
    earlyStop({
      frames: input.frames,
      gates: input.gates,
      drive: ({ replayGate, cancelSent, stopFiber }) =>
        Effect.gen(function* () {
          for (const [index, label] of input.gates.entries()) {
            replayGate.release(label);
            const next = input.gates[index + 1];
            if (next === undefined) continue;
            yield* Effect.promise(() => replayGate.waitForReached(next));
            assert.isFalse(
              yield* Deferred.isDone(cancelSent),
              `Stop must still hold its cancel after ${label}`,
            );
          }
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(stopFiber)));
          assert.equal(yield* Deferred.isDone(cancelSent), input.expectCancel);
        }),
    });

  it.effect("holds Stop past Kiro's message-id echo until its turn_start", () =>
    releaseInOrder({
      gates: ["message-id", "turn-start"],
      expectCancel: true,
      frames: [
        messageIdEcho,
        kiroInfo("focus", {
          focus: { status: "in_progress" },
          kind: "focus_update",
          status: "in_progress",
        }),
        turnStart,
        cancel,
        cancelled,
      ],
    }),
  );

  it.effect("does not take the previous prompt's late context usage as the start", () =>
    releaseInOrder({
      // Kiro reports the finished prompt's context usage after answering it,
      // so it can arrive once the next `session/prompt` went out.
      gates: ["previous-context-usage", "turn-start"],
      expectCancel: true,
      frames: [
        kiroInfo("previous-context-usage", {
          contextUsage: { usagePercentage: 8.8 },
          kind: "context_usage",
          usagePercentage: 8.8,
        }),
        turnStart,
        cancel,
        cancelled,
      ],
    }),
  );

  it.effect("does not take Kiro's background cloud-config fetch as the start", () =>
    releaseInOrder({
      // Kiro 2.31 fetches an Identity Center account's cloud config as a tool
      // call of its own, which can arrive once `session/prompt` went out
      // (frames reported by @hstern; the tool call id is invented).
      gates: ["cloud-config", "cloud-config-done", "turn-start"],
      expectCancel: true,
      frames: [
        {
          ...update({
            sessionUpdate: "tool_call",
            toolCallId: "tooluse_cloud_config",
            title: "Fetching your cloud config",
            kind: "other",
            status: "in_progress",
            _meta: { kiro: { toolId: "fetch_cloud_config" } },
          }),
          label: "cloud-config",
        },
        messageIdEcho,
        {
          ...update({
            sessionUpdate: "tool_call_update",
            toolCallId: "tooluse_cloud_config",
            status: "completed",
            rawOutput: { kind: "upToDate" },
          }),
          label: "cloud-config-done",
        },
        turnStart,
        cancel,
        cancelled,
      ],
    }),
  );

  it.effect("cancels on Kiro's first reply text when it sends no turn_start", () =>
    releaseInOrder({
      gates: ["message-id", "reply"],
      expectCancel: true,
      frames: [
        messageIdEcho,
        {
          ...update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "On it" },
          }),
          label: "reply",
        },
        cancel,
        cancelled,
      ],
    }),
  );

  it.effect("cancels 2 s after the prompt when Kiro shows nothing but the echo", () =>
    earlyStop({
      gates: ["message-id", "focus"],
      frames: [
        messageIdEcho,
        kiroInfo("focus", {
          focus: { status: "in_progress" },
          kind: "focus_update",
          status: "in_progress",
        }),
        cancel,
        cancelled,
      ],
      drive: ({ replayGate, cancelSent, stopFiber }) =>
        Effect.gen(function* () {
          replayGate.release("message-id");
          yield* Effect.promise(() => replayGate.waitForReached("focus"));
          yield* TestClock.adjust("1999 millis");
          assert.isFalse(yield* Deferred.isDone(cancelSent), "the echo must not release Stop");
          yield* TestClock.adjust("1 millis");
          yield* Deferred.await(cancelSent);
          // Kiro acknowledges, and Stop still has its own time to see it.
          replayGate.release("focus");
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(stopFiber)));
        }),
    }),
  );

  it.effect("fails a Stop Kiro never acknowledges after the 10 s wait and keeps the turn", () =>
    earlyStop({
      gates: [],
      // Kiro never starts the prompt and never answers it.
      frames: [messageIdEcho, cancel],
      drive: ({ cancelWritten, stopFiber }) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("2 seconds");
          yield* Deferred.await(cancelWritten);
          // The acknowledgement wait gets its full 10 s after the cancel.
          yield* TestClock.adjust("9999 millis");
          assert.isUndefined(stopFiber.pollUnsafe(), "Stop must still wait for Kiro's answer");
          yield* TestClock.adjust("1 millis");
          const error = Exit.findErrorOption(yield* Fiber.join(stopFiber));
          assert.equal(Option.getOrUndefined(error)?._tag, "ProviderAdapterInterruptTimeoutError");
        }),
    }),
  );

  it.effect("sends no cancel when Kiro finishes the prompt before starting it", () =>
    releaseInOrder({
      gates: ["session/prompt.result"],
      expectCancel: false,
      frames: [answer("session/prompt", { stopReason: "end_turn" })],
    }),
  );
});

describe("KiroAdapterV2 MCP tools", () => {
  // Probed live on Kiro 2.33.1 against a stdio MCP server named t3-code, without
  // the permission round trip. Kiro titles the call "@t3-code/html_render", names
  // it in `tool_id`, and keeps only the result's text.
  it.effect("shows T3's html_render as T3's tool with the page T3 published", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const toolCallId = "tooluse_4N3LnlI9PRlphUtzdBQGDD";
      const args = { html: "<p>hi</p>", title: "Probe", height: 120 };
      const rawInput = { tool_id: "t3-code::html_render", arguments: args };
      const kiroMeta = { kiro: { serverName: "t3-code", toolOrigin: "default" } };
      const page = { attachmentId: "kiro-mcp-html-render-page", title: "Probe", height: 120 };
      yield* runKiroScript({
        scenario: "mcp-html-render",
        mcpSessionConfig: {
          endpoint: KIRO_HTTP_MCP_ENDPOINT,
          authorizationHeader: KIRO_HTTP_MCP_AUTHORIZATION,
        },
        frames: [
          ...openSessionFrames({
            initialize: KIRO_V3_INITIALIZE,
            configOptions: [modeOption, autopilotOption("on")],
            mcpServers: [
              {
                type: "http",
                name: "t3-code",
                url: KIRO_HTTP_MCP_ENDPOINT,
                headers: [{ name: "Authorization", value: KIRO_HTTP_MCP_AUTHORIZATION }],
              },
            ],
          }),
          turnPrompt,
          update({
            sessionUpdate: "tool_call",
            toolCallId,
            title: "@t3-code/html_render",
            kind: "other",
            status: "pending",
            rawInput,
            _meta: kiroMeta,
          }),
          update({
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "in_progress",
            rawInput,
            _meta: kiroMeta,
          }),
          update({
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
            title: "@t3-code/html_render",
            rawInput,
            rawOutput: { response: "Rendered.", imageBase64Urls: [], message: "Rendered." },
            content: [{ type: "content", content: { type: "text", text: "Rendered." } }],
            _meta: kiroMeta,
          }),
          answer("session/prompt", { stopReason: "end_turn" }),
          ...closeSession,
        ],
        drive: ({ events, startTurn }) =>
          Effect.gen(function* () {
            // T3's MCP server records the page when Kiro calls html_render.
            yield* mcpSessions.recordHtmlRender(
              ThreadId.make("thread-kiro-mcp-html-render"),
              args,
              page,
            );
            yield* startTurn;
            const turn = yield* collectTurn(events);
            const items = turn.flatMap((event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.nativeItemRef?.nativeId === toolCallId
                ? [event.turnItem]
                : [],
            );
            const completed = items.at(-1);
            assert.deepEqual(
              items.map((item) => item.toolName),
              items.map(() => "t3-code.html_render"),
            );
            assert.equal(completed?.status, "completed");
            assert.deepEqual(completed?.input, args);
            assert.deepEqual(
              completed === undefined ? undefined : htmlRenderFromToolItem(completed),
              page,
            );
          }),
      });
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("KiroAdapterV2 unknown model", () => {
  // Recorded live from Kiro 2.27.0 with the thread on a model id the account
  // lacks. Kiro has not advertised `model` yet, so T3 sends the id; Kiro
  // accepts it and fails the prompt with its own explanation.
  it.effect("fails the turn with Kiro's own unavailable-model message", () =>
    Effect.gen(function* () {
      const recorded = yield* readProviderReplayTranscript(
        new URL("../testkit/fixtures/kiro_unknown_model/kiro_transcript.ndjson", import.meta.url),
      );
      const firstPromptAnswer = recorded.entries.findIndex(
        (entry) =>
          entry.type === "emit_inbound" &&
          (entry.frame as { kind?: unknown; method?: unknown }).kind === "response" &&
          (entry.frame as { method?: unknown }).method === "session/prompt",
      );
      const frames = recorded.entries.slice(0, firstPromptAnswer + 1).map((entry) => {
        const frame = entry.type === "runtime_exit" ? undefined : (entry.frame as Frame);
        return frame?.method === "session/prompt" && frame.kind === "request"
          ? { ...entry, frame: { ...frame, params: "<any>" } }
          : entry;
      });
      const sessionId = recorded.entries.flatMap((entry) => {
        const frame = entry.type === "runtime_exit" ? undefined : (entry.frame as Frame);
        const result = frame?.result as { sessionId?: unknown } | undefined;
        return frame?.method === "session/new" && typeof result?.sessionId === "string"
          ? [result.sessionId]
          : [];
      })[0];
      yield* runKiroScript({
        scenario: "unknown-model",
        model: "not-a-kiro-model",
        // As recorded: Kiro already runs on Autopilot, so T3 writes only the model.
        runtimeMode: "full-access",
        frames: [
          ...(frames as ReadonlyArray<Frame>),
          outbound("session/close", { sessionId }),
          answer("session/close", {}),
        ],
        drive: ({ events, startTurn }) =>
          Effect.gen(function* () {
            yield* startTurn;
            const turn = yield* collectTurn(events);
            const terminal = turn.find((event) => event.type === "turn.terminal");
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return yield* Effect.die("the unknown model must fail its turn");
            }
            assert.include(terminal.failure.message, "not-a-kiro-model");
            assert.include(terminal.failure.message, "is not available");
            assert.equal(terminal.failure.code, "-32000");
          }),
      });
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("Kiro permission policy", () => {
  const policy = (input: {
    readonly runtimeMode: RuntimeMode;
    readonly approvalPolicy?: unknown;
    readonly sandboxPolicy?: unknown;
  }) =>
    ProviderAdapterV2RuntimePolicy.make({
      interactionMode: "default",
      cwd: "/workspace",
      ...input,
    });

  it("keeps Autopilot on only for an unrestricted Full access thread", () => {
    assert.equal(kiroAutopilotValue(policy({ runtimeMode: "full-access" })), "on");
    assert.equal(kiroAutopilotValue(policy({ runtimeMode: "approval-required" })), "off");
    // An explicit override restricts Full access, so Kiro's review stays on.
    assert.equal(
      kiroAutopilotValue(policy({ runtimeMode: "full-access", approvalPolicy: "on-request" })),
      "off",
    );
    assert.equal(
      kiroAutopilotValue(
        policy({ runtimeMode: "full-access", sandboxPolicy: { type: "readOnly" } }),
      ),
      "off",
    );
  });

  const writeRequest = (
    options: EffectAcpSchema.RequestPermissionRequest["options"],
  ): EffectAcpSchema.RequestPermissionRequest => ({
    sessionId: "session-1",
    toolCall: { toolCallId: "call-1", title: "Write File", kind: "edit" },
    options,
  });

  it("never lets a policy approval persist Kiro's workspace-wide allow_always", () => {
    const fullAccess = policy({ runtimeMode: "full-access" });
    assert.equal(
      kiroPermissionDisposition(
        fullAccess,
        writeRequest([
          { optionId: "accept", name: "Allow", kind: "allow_once" },
          { optionId: "always-accept", name: "Always allow", kind: "allow_always" },
        ]),
      ),
      "allow",
    );
    // With no one-time choice, approving would save a rule beyond the thread,
    // so the request goes to the user, whose card can still allow it.
    const alwaysOnly = writeRequest([
      { optionId: "always-accept", name: "Always allow", kind: "allow_always" },
      { optionId: "reject", name: "Deny", kind: "reject_once" },
    ]);
    assert.equal(kiroPermissionDisposition(fullAccess, alwaysOnly), "ask");
    assert.deepEqual(
      kiroApprovalOptions(alwaysOnly).map((option) => option.decision),
      ["acceptForSession", "decline", "cancel"],
    );
  });
});

interface KiroMultiSessionTranscript {
  readonly scenario: string;
  readonly mode: "multi-session";
  readonly initialize: unknown;
  readonly sessions: ReadonlyArray<{
    readonly sessionId: string;
    readonly entries: ReadonlyArray<Frame>;
  }>;
}

describe("KiroAdapterV2 shared connection", () => {
  const sharedPrompt = (sessionId: string): Frame =>
    outbound("session/prompt", { sessionId, prompt: "<any>" });
  const sharedCancel = (sessionId: string): Frame => ({
    type: "expect_outbound",
    label: `session/cancel:${sessionId}`,
    frame: { kind: "notification", method: "session/cancel", params: { sessionId } },
  });
  const sharedUpdate = (sessionId: string, text: string): Frame => ({
    type: "emit_inbound",
    frame: {
      kind: "notification",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      },
    },
  });
  const sharedKiroInfo = (sessionId: string, kiro: Record<string, unknown>): Frame => ({
    type: "emit_inbound",
    frame: {
      kind: "notification",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "session_info_update", _meta: { kiro } },
      },
    },
  });
  const sharedToolCall = (sessionId: string, toolCallId: string, title: string): Frame => ({
    type: "emit_inbound",
    frame: {
      kind: "notification",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title,
          kind: "other",
          status: "in_progress",
        },
      },
    },
  });
  const sharedToolDone = (sessionId: string, toolCallId: string): Frame => ({
    type: "emit_inbound",
    frame: {
      kind: "notification",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
        },
      },
    },
  });
  const sharedPermission = (sessionId: string): Frame => ({
    type: "emit_inbound",
    frame: {
      kind: "request",
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: {
          toolCallId: `${sessionId}-permission`,
          title: "Write file",
          kind: "edit",
        },
        options: [
          { optionId: "accept", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Deny", kind: "reject_once" },
        ],
      },
    },
  });
  const sharedPermissionResult = (optionId: string): Frame => ({
    type: "expect_outbound",
    label: "session/request_permission.result",
    frame: {
      kind: "response",
      method: "session/request_permission",
      result: { outcome: { outcome: "selected", optionId } },
    },
  });
  const sharedSetConfig = (sessionId: string, configId: string, value: string): Frame =>
    outbound("session/set_config_option", { sessionId, configId, value });
  const sharedConfigResult = (configOptions: ReadonlyArray<unknown>): Frame =>
    answer("session/set_config_option", { configOptions });
  const sharedSessionSetup = (sessionId: string, configOptions: ReadonlyArray<unknown>): Frame =>
    answer("session/new", {
      ...sessionSetup(configOptions),
      sessionId,
      _meta: { ...sessionSetup(configOptions)._meta, id: sessionId },
    });
  const sharedPromptResult = (): Frame => answer("session/prompt", { stopReason: "end_turn" });
  const sharedCancelledPromptResult = (): Frame =>
    answer("session/prompt", { stopReason: "cancelled" });
  const sharedMcpStatus = (
    sessionId: string,
    servers: ReadonlyArray<Record<string, unknown>>,
  ): Frame => kiroNotification("_kiro/mcp/status", { sessionId, servers });

  it.effect("hosts two provider sessions on one Kiro process behind the internal switch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const replayDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-kiro-shared-",
        });
        const statusPath = path.join(replayDir, "status.json");
        const transcriptPath = path.join(replayDir, "transcript.json");
        const scriptPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
        );
        const transcript: KiroMultiSessionTranscript = {
          scenario: "kiro-shared-two-sessions",
          mode: "multi-session",
          initialize: KIRO_V3_INITIALIZE,
          sessions: [
            {
              sessionId: "sess-kiro-alpha",
              entries: [
                sharedPrompt("sess-kiro-alpha"),
                sharedUpdate("sess-kiro-alpha", "alpha reply"),
                sharedPromptResult(),
              ],
            },
            {
              sessionId: "sess-kiro-beta",
              entries: [
                sharedPrompt("sess-kiro-beta"),
                sharedUpdate("sess-kiro-beta", "beta reply"),
                sharedPromptResult(),
              ],
            },
          ],
        };
        yield* fileSystem
          .writeFileString(transcriptPath, JSON.stringify(transcript))
          .pipe(Effect.orDie);

        const instanceId = ProviderInstanceId.make("kiro-shared");
        let spawnCount = 0;
        const adapter = yield* makeKiroAdapterV2({
          instanceId,
          settings: ENABLED_KIRO_SETTINGS,
          environment: {},
          selfInvocation: yield* resolveSelfInvocation(),
          internalSharedConnection: true,
          internalSharedSpawn: () => {
            spawnCount += 1;
            return {
              command: process.execPath,
              args: ["--experimental-strip-types", scriptPath],
              cwd: replayDir,
              env: {
                ...process.env,
                T3_ACP_REPLAY_TRANSCRIPT_PATH: transcriptPath,
                T3_ACP_REPLAY_STATUS_PATH: statusPath,
                T3_ACP_REPLAY_WORKSPACE: replayDir,
              },
            };
          },
        });
        const capabilities = yield* adapter.getCapabilities();
        assert.isFalse(capabilities.sessions.supportsMultipleProviderThreadsPerSession);
        assert.isFalse(capabilities.sessions.supportsRuntimeModeSwitchInSession);

        const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: replayDir,
        });
        const modelSelection = { instanceId, model: "default" };
        const threadA = ThreadId.make("thread-kiro-shared-alpha");
        const threadB = ThreadId.make("thread-kiro-shared-beta");
        const sessionA = yield* adapter.openSession({
          threadId: threadA,
          providerSessionId: ProviderSessionId.make("provider-session-alpha"),
          modelSelection,
          runtimePolicy,
        });
        const sessionB = yield* adapter.openSession({
          threadId: threadB,
          providerSessionId: ProviderSessionId.make("provider-session-beta"),
          modelSelection,
          runtimePolicy,
        });
        const providerThreadA = yield* sessionA.ensureThread({
          threadId: threadA,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadB = yield* sessionB.ensureThread({
          threadId: threadB,
          modelSelection,
          runtimePolicy,
        });
        assert.notEqual(providerThreadA.providerSessionId, providerThreadB.providerSessionId);
        assert.notEqual(
          providerThreadA.nativeThreadRef?.nativeId,
          providerThreadB.nativeThreadRef?.nativeId,
        );
        assert.equal(spawnCount, 1);

        const now = yield* DateTime.now;
        const turnFor = (
          threadId: ThreadId,
          providerThread: typeof providerThreadA,
          suffix: string,
          text: string,
        ): ProviderAdapterV2TurnInput => ({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make(`project:${threadId}`),
            title: "Kiro shared adapter test",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: runtimePolicy.runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make(`run:${suffix}`),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make(`attempt:${suffix}`),
          rootNodeId: NodeId.make(`node:${suffix}`),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`message:${suffix}`),
            text,
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });

        const eventsA = yield* collectTurn(sessionA.events).pipe(Effect.forkChild);
        const eventsB = yield* collectTurn(sessionB.events).pipe(Effect.forkChild);
        yield* Effect.all(
          [
            sessionA.startTurn(turnFor(threadA, providerThreadA, "shared-alpha", "alpha")),
            sessionB.startTurn(turnFor(threadB, providerThreadB, "shared-beta", "beta")),
          ],
          { concurrency: "unbounded" },
        );
        const collectedA = yield* Fiber.join(eventsA);
        const collectedB = yield* Fiber.join(eventsB);
        assert.equal(terminalStatus(collectedA), "completed");
        assert.equal(terminalStatus(collectedB), "completed");
        const textA = JSON.stringify(collectedA);
        const textB = JSON.stringify(collectedB);
        assert.include(textA, "alpha reply");
        assert.notInclude(textA, "beta reply");
        assert.include(textB, "beta reply");
        assert.notInclude(textB, "alpha reply");

        const status = JSON.parse(
          yield* fileSystem.readFileString(statusPath).pipe(Effect.orDie),
        ) as { cursor: number; total: number; failure?: unknown };
        const total = transcript.sessions.reduce(
          (count, session) => count + session.entries.length,
          0,
        );
        assert.equal(status.failure, undefined);
        assert.equal(status.total, total);
        assert.equal(status.cursor, total);
      }).pipe(Effect.provide(testLayer)),
    ),
  );

  it.effect(
    "keeps cancellation, configuration, context, and turn state on the owning provider thread",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const replayDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-kiro-shared-state-",
          });
          const statusPath = path.join(replayDir, "status.json");
          const transcriptPath = path.join(replayDir, "transcript.json");
          const scriptPath = yield* path.fromFileUrl(
            new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
          );
          const alphaSessionId = "sess-kiro-alpha-state";
          const betaSessionId = "sess-kiro-beta-state";
          const alphaModel = "claude-sonnet-4.5";
          const alphaConfigOptions = [modeOption, kiroModelOption("auto"), autopilotOption("off")];
          const alphaConfiguredOptions = [
            modeOption,
            kiroModelOption(alphaModel),
            autopilotOption("off"),
          ];
          const alphaAutopilotOptions = [
            modeOption,
            kiroModelOption(alphaModel),
            autopilotOption("on"),
          ];
          const betaConfigOptions = [modeOption, kiroModelOption("auto"), autopilotOption("on")];
          const betaConfiguredOptions = [
            modeOption,
            kiroModelOption("auto"),
            autopilotOption("off"),
          ];
          const transcript: KiroMultiSessionTranscript = {
            scenario: "kiro-shared-thread-state",
            mode: "multi-session",
            initialize: KIRO_V3_INITIALIZE,
            sessions: [
              {
                sessionId: alphaSessionId,
                entries: [
                  outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
                  sharedSessionSetup(alphaSessionId, alphaConfigOptions),
                  sharedSetConfig(alphaSessionId, "model", alphaModel),
                  sharedConfigResult(alphaConfiguredOptions),
                  sharedSetConfig(alphaSessionId, "autopilot", "on"),
                  sharedConfigResult(alphaAutopilotOptions),
                  sharedPrompt(alphaSessionId),
                  sharedUpdate(alphaSessionId, "alpha working"),
                  sharedKiroInfo(alphaSessionId, {
                    kind: "context_usage",
                    contextUsage: { usagePercentage: 7.5 },
                    usagePercentage: 7.5,
                  }),
                  sharedToolCall(alphaSessionId, "alpha-tool", "Alpha edit"),
                  sharedCancel(alphaSessionId),
                  sharedCancelledPromptResult(),
                ],
              },
              {
                sessionId: betaSessionId,
                entries: [
                  outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
                  sharedSessionSetup(betaSessionId, betaConfigOptions),
                  sharedSetConfig(betaSessionId, "autopilot", "off"),
                  sharedConfigResult(betaConfiguredOptions),
                  // Beta still reads its own default model; a leaked alpha model would write it back.
                  sharedPrompt(betaSessionId),
                  sharedUpdate(betaSessionId, "beta working"),
                  sharedToolCall(betaSessionId, "beta-tool", "Beta edit"),
                  sharedPermission(betaSessionId),
                  sharedPermissionResult("accept"),
                  sharedToolDone(betaSessionId, "beta-tool"),
                  sharedKiroInfo(betaSessionId, {
                    kind: "context_usage",
                    contextUsage: { usagePercentage: 18.25 },
                    usagePercentage: 18.25,
                  }),
                  sharedUpdate(betaSessionId, "beta done"),
                  sharedPromptResult(),
                ],
              },
            ],
          };
          yield* fileSystem
            .writeFileString(transcriptPath, JSON.stringify(transcript))
            .pipe(Effect.orDie);

          const instanceId = ProviderInstanceId.make("kiro-shared-state");
          let spawnCount = 0;
          const adapter = yield* makeKiroAdapterV2({
            instanceId,
            settings: ENABLED_KIRO_SETTINGS,
            environment: {},
            selfInvocation: yield* resolveSelfInvocation(),
            internalSharedConnection: true,
            internalSharedSpawn: () => {
              spawnCount += 1;
              return {
                command: process.execPath,
                args: ["--experimental-strip-types", scriptPath],
                cwd: replayDir,
                env: {
                  ...process.env,
                  T3_ACP_REPLAY_TRANSCRIPT_PATH: transcriptPath,
                  T3_ACP_REPLAY_STATUS_PATH: statusPath,
                  T3_ACP_REPLAY_WORKSPACE: replayDir,
                },
              };
            },
          });
          const capabilities = yield* adapter.getCapabilities();
          assert.isFalse(capabilities.sessions.supportsMultipleProviderThreadsPerSession);

          const alphaPolicy = ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: replayDir,
          });
          const betaPolicy = ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: replayDir,
          });
          const alphaSelection = { instanceId, model: alphaModel };
          const betaSelection = { instanceId, model: "auto" };
          const threadA = ThreadId.make("thread-kiro-shared-state-alpha");
          const threadB = ThreadId.make("thread-kiro-shared-state-beta");
          const sessionA = yield* adapter.openSession({
            threadId: threadA,
            providerSessionId: ProviderSessionId.make("provider-session-state-alpha"),
            modelSelection: alphaSelection,
            runtimePolicy: alphaPolicy,
          });
          const sessionB = yield* adapter.openSession({
            threadId: threadB,
            providerSessionId: ProviderSessionId.make("provider-session-state-beta"),
            modelSelection: betaSelection,
            runtimePolicy: betaPolicy,
          });
          const providerThreadA = yield* sessionA.ensureThread({
            threadId: threadA,
            modelSelection: alphaSelection,
            runtimePolicy: alphaPolicy,
          });
          const providerThreadB = yield* sessionB.ensureThread({
            threadId: threadB,
            modelSelection: betaSelection,
            runtimePolicy: betaPolicy,
          });
          assert.equal(spawnCount, 1);
          assert.notEqual(providerThreadA.providerSessionId, providerThreadB.providerSessionId);
          assert.notEqual(
            providerThreadA.nativeThreadRef?.nativeId,
            providerThreadB.nativeThreadRef?.nativeId,
          );

          const now = yield* DateTime.now;
          const turnFor = (
            threadId: ThreadId,
            providerThread: typeof providerThreadA,
            suffix: string,
            modelSelection: ModelSelection,
            runtimePolicy: ProviderAdapterV2RuntimePolicy,
          ): ProviderAdapterV2TurnInput => ({
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make(`project:${threadId}`),
              title: "Kiro shared thread state test",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: runtimePolicy.runtimeMode,
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: providerThread.id,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            threadId,
            runId: RunId.make(`run:${suffix}`),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make(`attempt:${suffix}`),
            rootNodeId: NodeId.make(`node:${suffix}`),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`message:${suffix}`),
              text: suffix,
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          });

          const alphaRunning = yield* Deferred.make<ProviderTurnId>();
          const betaPermission = yield* Deferred.make<RuntimeRequestId>();
          const collectSharedTurn = (
            events: Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error>,
            onEvent: (event: ProviderAdapterV2Event) => Effect.Effect<void> = () => Effect.void,
          ) =>
            events.pipe(
              Stream.tap(onEvent),
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.map((collected) => Array.from(collected)),
            );
          const eventsA = yield* collectSharedTurn(sessionA.events, (event) => {
            if (event.type === "provider_turn.updated" && event.providerTurn.status === "running") {
              return Deferred.succeed(alphaRunning, event.providerTurn.id).pipe(Effect.asVoid);
            }
            return Effect.void;
          }).pipe(Effect.forkChild);
          const eventsB = yield* collectSharedTurn(sessionB.events, (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Deferred.succeed(betaPermission, event.runtimeRequest.id).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(Effect.forkChild);

          yield* Effect.all(
            [
              sessionA.startTurn(
                turnFor(threadA, providerThreadA, "alpha state", alphaSelection, alphaPolicy),
              ),
              sessionB.startTurn(
                turnFor(threadB, providerThreadB, "beta state", betaSelection, betaPolicy),
              ),
            ],
            { concurrency: "unbounded" },
          );
          const alphaTurnId = yield* Deferred.await(alphaRunning);
          const betaRequestId = yield* Deferred.await(betaPermission);
          yield* sessionA.interruptTurn({
            providerThread: providerThreadA,
            providerTurnId: alphaTurnId,
          });
          assert.isTrue(yield* Deferred.isDone(betaPermission));
          assert.isUndefined(eventsB.pollUnsafe(), "cancelling alpha must not settle beta");
          yield* sessionB.respondToRuntimeRequest({
            requestId: betaRequestId,
            decision: "accept",
          });

          const collectedA = yield* Fiber.join(eventsA);
          const collectedB = yield* Fiber.join(eventsB);
          assert.equal(terminalStatus(collectedA), "interrupted");
          assert.equal(terminalStatus(collectedB), "completed");

          const alphaText = JSON.stringify(collectedA);
          const betaText = JSON.stringify(collectedB);
          assert.include(alphaText, "alpha working");
          assert.include(alphaText, "Alpha edit");
          assert.notInclude(alphaText, "beta working");
          assert.notInclude(alphaText, "Beta edit");
          assert.include(betaText, "beta working");
          assert.include(betaText, "Beta edit");
          assert.include(betaText, "beta done");
          assert.notInclude(betaText, "alpha working");
          assert.notInclude(betaText, "Alpha edit");
          assert.notInclude(alphaText, threadB);
          assert.notInclude(betaText, threadA);

          const contextUsage = (events: ReadonlyArray<ProviderAdapterV2Event>) =>
            events.findLast(
              (event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.contextUsage !== null,
            );
          const alphaUsage = contextUsage(collectedA);
          const betaUsage = contextUsage(collectedB);
          assert.equal(
            alphaUsage?.type === "provider_thread.updated"
              ? alphaUsage.providerThread.contextUsage?.usedPercentage
              : undefined,
            7.5,
          );
          assert.equal(
            betaUsage?.type === "provider_thread.updated"
              ? betaUsage.providerThread.contextUsage?.usedPercentage
              : undefined,
            18.25,
          );
          assert.include(
            JSON.stringify(collectedB.filter((event) => event.type === "runtime_request.updated")),
            threadB,
          );

          const status = JSON.parse(
            yield* fileSystem.readFileString(statusPath).pipe(Effect.orDie),
          ) as { cursor: number; total: number; failure?: unknown };
          const total = transcript.sessions.reduce(
            (count, session) => count + session.entries.length,
            0,
          );
          assert.equal(status.failure, undefined);
          assert.equal(status.total, total);
          assert.equal(status.cursor, total);
        }).pipe(Effect.provide(testLayer)),
      ),
  );

  it.effect("hosts two provider threads on one outer shared provider session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const replayDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-kiro-shared-provider-session-",
        });
        const statusPath = path.join(replayDir, "status.json");
        const transcriptPath = path.join(replayDir, "transcript.json");
        const scriptPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
        );
        const alphaSessionId = "sess-kiro-alpha-shared-provider";
        const betaSessionId = "sess-kiro-beta-shared-provider";
        const alphaRolledSessionId = "sess-kiro-alpha-rolled";
        const forkSessionId = "sess-kiro-forked";
        const configOptions = [modeOption, kiroModelOption("auto"), autopilotOption("off")];
        const sessionSetupFor = (sessionId: string) => ({
          ...sessionSetup(configOptions),
          sessionId,
          _meta: { ...sessionSetup(configOptions)._meta, id: sessionId },
        });
        const sessionNew = (sessionId: string): ReadonlyArray<Frame> => [
          outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
          sharedSessionSetup(sessionId, configOptions),
        ];
        const transcript: KiroMultiSessionTranscript = {
          scenario: "kiro-shared-provider-session",
          mode: "multi-session",
          initialize: KIRO_V3_INITIALIZE,
          sessions: [
            {
              sessionId: alphaSessionId,
              entries: [
                ...sessionNew(alphaSessionId),
                sharedPrompt(alphaSessionId),
                sharedUpdate(alphaSessionId, "alpha reply"),
                sharedCancel(alphaSessionId),
                sharedCancelledPromptResult(),
              ],
            },
            {
              sessionId: betaSessionId,
              entries: [
                ...sessionNew(betaSessionId),
                sharedPrompt(betaSessionId),
                sharedUpdate(betaSessionId, "beta working"),
                sharedPermission(betaSessionId),
                sharedPermissionResult("accept"),
                sharedToolCall(betaSessionId, "beta-tool", "Beta edit"),
                sharedToolDone(betaSessionId, "beta-tool"),
                sharedUpdate(betaSessionId, "beta reply"),
                sharedPromptResult(),
                sharedPrompt(betaSessionId),
                sharedUpdate(betaSessionId, "beta after rollback"),
                sharedPromptResult(),
              ],
            },
            {
              sessionId: alphaRolledSessionId,
              entries: [
                ...sessionNew(alphaRolledSessionId),
                outbound("session/fork", {
                  sessionId: alphaRolledSessionId,
                  cwd: "<workspace>",
                  mcpServers: "<any>",
                }),
                answer("session/fork", sessionSetupFor(forkSessionId)),
              ],
            },
            {
              sessionId: forkSessionId,
              entries: [
                outbound("session/load", {
                  sessionId: forkSessionId,
                  cwd: "<workspace>",
                  mcpServers: "<any>",
                }),
                answer("session/load", sessionSetupFor(forkSessionId)),
                sharedPrompt(forkSessionId),
                sharedUpdate(forkSessionId, "fork reply"),
                sharedPromptResult(),
              ],
            },
          ],
        };
        yield* fileSystem
          .writeFileString(transcriptPath, JSON.stringify(transcript))
          .pipe(Effect.orDie);

        const instanceId = ProviderInstanceId.make("kiro-shared-provider-session");
        let spawnCount = 0;
        const adapter = yield* makeKiroAdapterV2({
          instanceId,
          settings: ENABLED_KIRO_SETTINGS,
          environment: {},
          selfInvocation: yield* resolveSelfInvocation(),
          internalSharedConnection: true,
          internalSharedProviderSession: true,
          internalSharedSpawn: () => {
            spawnCount += 1;
            return {
              command: process.execPath,
              args: ["--experimental-strip-types", scriptPath],
              cwd: replayDir,
              env: {
                ...process.env,
                T3_ACP_REPLAY_TRANSCRIPT_PATH: transcriptPath,
                T3_ACP_REPLAY_STATUS_PATH: statusPath,
                T3_ACP_REPLAY_WORKSPACE: replayDir,
              },
            };
          },
        });
        const capabilities = yield* adapter.getCapabilities();
        assert.isTrue(capabilities.sessions.supportsMultipleProviderThreadsPerSession);
        assert.isTrue(capabilities.sessions.supportsRuntimeModeSwitchInSession);

        const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: replayDir,
        });
        const modelSelection = { instanceId, model: "default" };
        const threadA = ThreadId.make("thread-kiro-shared-provider-alpha");
        const threadB = ThreadId.make("thread-kiro-shared-provider-beta");
        const threadC = ThreadId.make("thread-kiro-shared-provider-fork");
        const providerSessionId = ProviderSessionId.make("provider-session-shared");
        const session = yield* adapter.openSession({
          threadId: threadA,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.isTrue(
          session.providerSession.capabilities.sessions.supportsMultipleProviderThreadsPerSession,
        );
        assert.isTrue(
          session.providerSession.capabilities.sessions.supportsRuntimeModeSwitchInSession,
        );
        const providerThreadA = yield* session.ensureThread({
          threadId: threadA,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadB = yield* session.ensureThread({
          threadId: threadB,
          modelSelection,
          runtimePolicy,
        });
        assert.equal(spawnCount, 1);
        assert.equal(providerThreadA.providerSessionId, providerSessionId);
        assert.equal(providerThreadB.providerSessionId, providerSessionId);
        assert.notEqual(providerThreadA.id, providerThreadB.id);
        assert.notEqual(
          providerThreadA.nativeThreadRef?.nativeId,
          providerThreadB.nativeThreadRef?.nativeId,
        );

        const observed = yield* Ref.make<ReadonlyArray<ProviderAdapterV2Event>>([]);
        const terminals =
          yield* Queue.unbounded<
            Extract<ProviderAdapterV2Event, { readonly type: "turn.terminal" }>
          >();
        const alphaRunning = yield* Deferred.make<ProviderTurnId>();
        const betaPermission = yield* Deferred.make<RuntimeRequestId>();
        yield* session.events.pipe(
          Stream.runForEach((event) =>
            Ref.update(observed, (current) => [...current, event]).pipe(
              Effect.andThen(
                event.type === "provider_turn.updated" &&
                  event.providerTurn.providerThreadId === providerThreadA.id &&
                  event.providerTurn.status === "running"
                  ? Deferred.succeed(alphaRunning, event.providerTurn.id).pipe(Effect.asVoid)
                  : Effect.void,
              ),
              Effect.andThen(
                event.type === "runtime_request.updated" &&
                  event.threadId === threadB &&
                  event.runtimeRequest.status === "pending"
                  ? Deferred.succeed(betaPermission, event.runtimeRequest.id).pipe(Effect.asVoid)
                  : Effect.void,
              ),
              Effect.andThen(
                event.type === "turn.terminal"
                  ? Queue.offer(terminals, event).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
          ),
          Effect.forkScoped,
        );

        const now = yield* DateTime.now;
        const turnFor = (
          threadId: ThreadId,
          providerThread: typeof providerThreadA,
          suffix: string,
          text: string,
          ordinal = 1,
        ): ProviderAdapterV2TurnInput => ({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make(`project:${threadId}`),
            title: "Kiro shared provider session test",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: runtimePolicy.runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make(`run:${suffix}`),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`attempt:${suffix}`),
          rootNodeId: NodeId.make(`node:${suffix}`),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`message:${suffix}`),
            text,
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });

        yield* Effect.all(
          [
            session.startTurn(turnFor(threadA, providerThreadA, "alpha", "alpha")),
            session.startTurn(turnFor(threadB, providerThreadB, "beta", "beta")),
          ],
          { concurrency: "unbounded" },
        );
        const alphaTurnId = yield* Deferred.await(alphaRunning);
        const betaRequestId = yield* Deferred.await(betaPermission);
        yield* session.interruptTurn({
          providerThread: providerThreadA,
          providerTurnId: alphaTurnId,
        });
        const betaRequest = (yield* Ref.get(observed)).find(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.id === betaRequestId,
        );
        assert.equal(
          betaRequest?.type === "runtime_request.updated"
            ? betaRequest.runtimeRequest.responseCapability.type === "live"
              ? betaRequest.runtimeRequest.responseCapability.providerSessionId
              : undefined
            : undefined,
          providerSessionId,
        );
        yield* session.respondToRuntimeRequest({
          requestId: betaRequestId,
          decision: "accept",
        });
        const firstTerminals = [yield* Queue.take(terminals), yield* Queue.take(terminals)];
        const alphaTerminal = firstTerminals.find(
          (terminal) => terminal.providerThreadId === providerThreadA.id,
        );
        const betaTerminal = firstTerminals.find(
          (terminal) => terminal.providerThreadId === providerThreadB.id,
        );
        assert.equal(alphaTerminal?.status, "interrupted");
        assert.equal(betaTerminal?.status, "completed");

        const belongsToThread = (
          event: ProviderAdapterV2Event,
          threadId: ThreadId,
          providerThreadId: typeof providerThreadA.id,
        ) => {
          switch (event.type) {
            case "provider_turn.updated":
              return event.providerTurn.providerThreadId === providerThreadId;
            case "turn.terminal":
              return event.providerThreadId === providerThreadId;
            case "provider_thread.updated":
              return event.providerThread.appThreadId === threadId;
            case "runtime_request.updated":
            case "command_output.delta":
            case "prompt_suggestion.updated":
              return event.threadId === threadId;
            case "message.updated":
              return event.message.threadId === threadId;
            case "turn_item.updated":
              return event.turnItem.threadId === threadId;
            case "node.updated":
              return event.node.threadId === threadId;
            case "plan.updated":
              return event.plan.threadId === threadId;
            case "thread_model_selection.updated":
            case "steer.updated":
            case "background_work.lost":
              return event.threadId === threadId;
            default:
              return false;
          }
        };
        const eventsAfterFirstTurns = yield* Ref.get(observed);
        const alphaEvents = eventsAfterFirstTurns.filter((event) =>
          belongsToThread(event, threadA, providerThreadA.id),
        );
        const betaEvents = eventsAfterFirstTurns.filter((event) =>
          belongsToThread(event, threadB, providerThreadB.id),
        );
        assert.include(JSON.stringify(alphaEvents), "alpha reply");
        assert.notInclude(JSON.stringify(alphaEvents), "beta working");
        assert.notInclude(JSON.stringify(alphaEvents), "Beta edit");
        assert.include(JSON.stringify(betaEvents), "beta working");
        assert.include(JSON.stringify(betaEvents), "Beta edit");
        assert.include(JSON.stringify(betaEvents), "beta reply");
        assert.notInclude(JSON.stringify(betaEvents), "alpha reply");

        const rolledBack = yield* session.rollbackThread({
          providerThread: providerThreadA,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint:kiro-shared-provider-rollback"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [],
        });
        assert.equal(rolledBack.providerThread.providerSessionId, providerSessionId);
        assert.equal(rolledBack.providerThread.id, providerThreadA.id);
        assert.notEqual(
          rolledBack.providerThread.nativeThreadRef?.nativeId,
          providerThreadA.nativeThreadRef?.nativeId,
        );

        yield* session.startTurn(
          turnFor(threadB, providerThreadB, "beta-after-rollback", "beta after rollback", 2),
        );
        const betaAfterRollback = yield* Queue.take(terminals);
        assert.equal(betaAfterRollback.providerThreadId, providerThreadB.id);
        assert.equal(betaAfterRollback.status, "completed");
        assert.include(
          JSON.stringify(
            (yield* Ref.get(observed)).filter((event) =>
              belongsToThread(event, threadB, providerThreadB.id),
            ),
          ),
          "beta after rollback",
        );

        const forkedThread = yield* session.forkThread({
          sourceProviderThread: rolledBack.providerThread,
          targetThreadId: threadC,
          modelSelection,
          runtimePolicy,
        });
        assert.equal(forkedThread.providerSessionId, providerSessionId);
        assert.equal(forkedThread.appThreadId, threadC);
        assert.equal(forkedThread.forkedFrom?.providerThreadId, providerThreadA.id);
        assert.notEqual(
          forkedThread.nativeThreadRef?.nativeId,
          rolledBack.providerThread.nativeThreadRef?.nativeId,
        );
        yield* session.startTurn(turnFor(threadC, forkedThread, "fork", "fork"));
        const forkTerminal = yield* Queue.take(terminals);
        assert.equal(forkTerminal.providerThreadId, forkedThread.id);
        assert.equal(forkTerminal.status, "completed");
        const forkEvents = (yield* Ref.get(observed)).filter((event) =>
          belongsToThread(event, threadC, forkedThread.id),
        );
        assert.include(JSON.stringify(forkEvents), "fork reply");
        assert.notInclude(JSON.stringify(forkEvents), "beta reply");
        assert.equal(spawnCount, 1);

        const status = JSON.parse(
          yield* fileSystem.readFileString(statusPath).pipe(Effect.orDie),
        ) as {
          cursor: number;
          total: number;
          failure?: unknown;
          sessions?: ReadonlyArray<{
            sessionId: string;
            cursor: number;
            total: number;
          }>;
        };
        assert.equal(status.failure, undefined);
        assert.equal(status.cursor, status.total);
        assert.lengthOf(status.sessions ?? [], transcript.sessions.length);
        for (const sessionStatus of status.sessions ?? []) {
          assert.equal(sessionStatus.cursor, sessionStatus.total);
        }
      }).pipe(Effect.provide(testLayer)),
    ),
  );

  it.effect("keeps each shared lane's workspace, roots, MCP credentials, and process env", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const replayDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-kiro-shared-routing-",
        });
        const alphaDirectory = path.join(replayDir, "alpha");
        const betaDirectory = path.join(replayDir, "beta");
        const alphaExtra = path.join(replayDir, "alpha-extra");
        const betaExtra = path.join(replayDir, "beta-extra");
        yield* fileSystem.makeDirectory(alphaDirectory, { recursive: true });
        yield* fileSystem.makeDirectory(betaDirectory, { recursive: true });
        const statusPath = path.join(replayDir, "status.json");
        const transcriptPath = path.join(replayDir, "transcript.json");
        const scriptPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
        );
        const alphaSessionId = "sess-kiro-alpha-routing";
        const betaSessionId = "sess-kiro-beta-routing";
        const alphaEndpoint = "http://127.0.0.1:3773/mcp/alpha";
        const betaEndpoint = "http://127.0.0.1:3773/mcp/beta";
        const alphaAuthorization = "Bearer kiro-alpha";
        const betaAuthorization = "Bearer kiro-beta";
        const configOptions = [modeOption, kiroModelOption("auto"), autopilotOption("off")];
        const httpMcpServer = (endpoint: string, authorization: string) => ({
          type: "http",
          name: "t3-code",
          url: endpoint,
          headers: [{ name: "Authorization", value: authorization }],
        });
        const initialize = {
          ...KIRO_V3_INITIALIZE,
          agentCapabilities: {
            ...KIRO_V3_INITIALIZE.agentCapabilities,
            sessionCapabilities: {
              ...KIRO_V3_INITIALIZE.agentCapabilities.sessionCapabilities,
              additionalDirectories: {},
            },
          },
        };
        const transcript: KiroMultiSessionTranscript = {
          scenario: "kiro-shared-lane-routing",
          mode: "multi-session",
          initialize,
          sessions: [
            {
              sessionId: alphaSessionId,
              entries: [
                outbound("session/new", {
                  cwd: alphaDirectory,
                  additionalDirectories: [alphaExtra],
                  mcpServers: [httpMcpServer(alphaEndpoint, alphaAuthorization)],
                }),
                sharedSessionSetup(alphaSessionId, configOptions),
                sharedPrompt(alphaSessionId),
                {
                  type: "emit_inbound",
                  frame: {
                    kind: "notification",
                    method: "session/update",
                    params: {
                      sessionId: alphaSessionId,
                      update: {
                        sessionUpdate: "tool_call",
                        toolCallId: "alpha-subagent",
                        title: "invoke_sub_agent",
                        kind: "other",
                        status: "completed",
                        rawInput: { name: "Alpha child", prompt: "Keep this on alpha" },
                        rawOutput: "alpha subagent result",
                        _meta: {
                          kiro: {
                            agentSubtaskId: "alpha-subtask",
                            kind: "agent-subtask",
                          },
                        },
                      },
                    },
                  },
                },
                sharedUpdate(alphaSessionId, "alpha reply"),
                sharedPromptResult(),
              ],
            },
            {
              sessionId: betaSessionId,
              entries: [
                outbound("session/new", {
                  cwd: betaDirectory,
                  additionalDirectories: [betaExtra],
                  mcpServers: [httpMcpServer(betaEndpoint, betaAuthorization)],
                }),
                sharedSessionSetup(betaSessionId, configOptions),
              ],
            },
          ],
        };
        yield* fileSystem
          .writeFileString(transcriptPath, JSON.stringify(transcript))
          .pipe(Effect.orDie);

        const instanceId = ProviderInstanceId.make("kiro-shared-lane-routing");
        const providerSessionId = ProviderSessionId.make("provider-session-shared-routing");
        const threadA = ThreadId.make("thread-kiro-shared-routing-alpha");
        const threadB = ThreadId.make("thread-kiro-shared-routing-beta");
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-kiro-shared-routing"),
          threadId: threadA,
          providerSessionId,
          providerInstanceId: instanceId,
          endpoint: alphaEndpoint,
          authorizationHeader: alphaAuthorization,
          browserToolsAvailable: false,
        });
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-kiro-shared-routing"),
          threadId: threadB,
          providerSessionId,
          providerInstanceId: instanceId,
          endpoint: betaEndpoint,
          authorizationHeader: betaAuthorization,
          browserToolsAvailable: false,
        });

        let spawnCount = 0;
        let sharedSpawnEnvironment: NodeJS.ProcessEnv | undefined;
        const adapter = yield* makeKiroAdapterV2({
          instanceId,
          settings: ENABLED_KIRO_SETTINGS,
          environment: {
            T3CODE_THREAD_ID: "provider-level-thread",
            T3_ACP_MCP_AUTHORIZATION: "provider-level-authorization",
            t3_acp_mcp_endpoint: "provider-level-endpoint",
            KEEP_ME: "kept",
          },
          selfInvocation: yield* resolveSelfInvocation(),
          internalSharedConnection: true,
          internalSharedProviderSession: true,
          internalSharedSpawn: (input, environment) => {
            spawnCount += 1;
            sharedSpawnEnvironment = environment;
            return {
              command: process.execPath,
              args: ["--experimental-strip-types", scriptPath],
              cwd: input.cwd,
              env: {
                ...process.env,
                T3_ACP_REPLAY_TRANSCRIPT_PATH: transcriptPath,
                T3_ACP_REPLAY_STATUS_PATH: statusPath,
                T3_ACP_REPLAY_WORKSPACE: replayDir,
              },
            };
          },
        });
        const modelSelection = { instanceId, model: "default" };
        const runtimePolicyFor = (cwd: string, extraRoot: string) =>
          ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd,
            workspace: {
              folders: [{ name: path.basename(cwd), path: cwd, isGitRepository: false }],
              extraRoots: [extraRoot],
            },
          });
        const session = yield* adapter.openSession({
          threadId: threadA,
          providerSessionId,
          modelSelection,
          runtimePolicy: runtimePolicyFor(alphaDirectory, alphaExtra),
        });
        const providerThreadA = yield* session.ensureThread({
          threadId: threadA,
          modelSelection,
          runtimePolicy: runtimePolicyFor(alphaDirectory, alphaExtra),
        });
        const providerThreadB = yield* session.ensureThread({
          threadId: threadB,
          modelSelection,
          runtimePolicy: runtimePolicyFor(betaDirectory, betaExtra),
        });

        assert.equal(spawnCount, 1);
        assert.equal(providerThreadA.providerSessionId, providerSessionId);
        assert.equal(providerThreadB.providerSessionId, providerSessionId);
        assert.equal(providerThreadA.nativeThreadRef?.nativeId, alphaSessionId);
        assert.equal(providerThreadB.nativeThreadRef?.nativeId, betaSessionId);
        assert.equal(session.providerSession.cwd, alphaDirectory);
        assert.isDefined(sharedSpawnEnvironment);
        assert.equal(sharedSpawnEnvironment?.KEEP_ME, "kept");
        assert.isUndefined(sharedSpawnEnvironment?.T3CODE_THREAD_ID);
        assert.isUndefined(sharedSpawnEnvironment?.T3_ACP_MCP_AUTHORIZATION);
        assert.isUndefined(sharedSpawnEnvironment?.T3_ACP_MCP_ENDPOINT);
        assert.isUndefined(sharedSpawnEnvironment?.t3_acp_mcp_endpoint);

        const observed = yield* Ref.make<ReadonlyArray<ProviderAdapterV2Event>>([]);
        const terminal = yield* Deferred.make<void>();
        yield* session.events.pipe(
          Stream.runForEach((event) =>
            Ref.update(observed, (current) => [...current, event]).pipe(
              Effect.andThen(
                event.type === "turn.terminal"
                  ? Deferred.succeed(terminal, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
          ),
          Effect.forkScoped,
        );
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId: threadA,
            providerThread: providerThreadA,
            instanceId,
            runtimePolicy: runtimePolicyFor(alphaDirectory, alphaExtra),
            now,
            messageText: "alpha",
            modelSelection,
          }),
        );
        yield* Deferred.await(terminal);
        const events = yield* Ref.get(observed);
        const subagents = events.filter((event) => event.type === "subagent.updated");
        assert.lengthOf(subagents, 1);
        assert.equal(
          subagents[0]?.type === "subagent.updated" ? subagents[0].subagent.threadId : undefined,
          threadA,
        );
        assert.notInclude(JSON.stringify(events), threadB);

        const status = JSON.parse(
          yield* fileSystem.readFileString(statusPath).pipe(Effect.orDie),
        ) as { cursor: number; total: number; failure?: unknown };
        assert.equal(status.failure, undefined);
        assert.equal(status.cursor, status.total);
      }).pipe(Effect.provide(testLayer)),
    ),
  );

  it.effect("attributes MCP authentication status to the lane that reported it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const replayDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-kiro-shared-mcp-status-",
        });
        const statusPath = path.join(replayDir, "status.json");
        const transcriptPath = path.join(replayDir, "transcript.json");
        const scriptPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
        );
        const alphaSessionId = "sess-kiro-alpha-mcp-status";
        const betaSessionId = "sess-kiro-beta-mcp-status";
        const configOptions = [modeOption, kiroModelOption("auto"), autopilotOption("off")];
        const transcript: KiroMultiSessionTranscript = {
          scenario: "kiro-shared-mcp-status",
          mode: "multi-session",
          initialize: KIRO_V3_INITIALIZE,
          sessions: [
            {
              sessionId: alphaSessionId,
              entries: [
                outbound("session/new"),
                sharedSessionSetup(alphaSessionId, configOptions),
                sharedPrompt(alphaSessionId),
                sharedMcpStatus(alphaSessionId, [
                  {
                    name: "alpha-mcp",
                    status: "failed",
                    failedAuthorization: true,
                    errorMessage: "Alpha sign-in required",
                  },
                ]),
                sharedPromptResult(),
              ],
            },
            {
              sessionId: betaSessionId,
              entries: [
                outbound("session/new"),
                sharedSessionSetup(betaSessionId, configOptions),
                sharedPrompt(betaSessionId),
                sharedMcpStatus(betaSessionId, [
                  {
                    name: "beta-mcp",
                    status: "failed",
                    failedAuthorization: false,
                    errorMessage: "Beta server offline",
                  },
                ]),
                sharedPromptResult(),
              ],
            },
          ],
        };
        yield* fileSystem
          .writeFileString(transcriptPath, JSON.stringify(transcript))
          .pipe(Effect.orDie);

        const instanceId = ProviderInstanceId.make("kiro-shared-mcp-status");
        const providerSessionId = ProviderSessionId.make("provider-session-shared-mcp-status");
        const threadA = ThreadId.make("thread-kiro-shared-mcp-status-alpha");
        const threadB = ThreadId.make("thread-kiro-shared-mcp-status-beta");
        let spawnCount = 0;
        const adapter = yield* makeKiroAdapterV2({
          instanceId,
          settings: ENABLED_KIRO_SETTINGS,
          environment: {},
          selfInvocation: yield* resolveSelfInvocation(),
          internalSharedConnection: true,
          internalSharedProviderSession: true,
          internalSharedSpawn: () => {
            spawnCount += 1;
            return {
              command: process.execPath,
              args: ["--experimental-strip-types", scriptPath],
              cwd: replayDir,
              env: {
                ...process.env,
                T3_ACP_REPLAY_TRANSCRIPT_PATH: transcriptPath,
                T3_ACP_REPLAY_STATUS_PATH: statusPath,
                T3_ACP_REPLAY_WORKSPACE: replayDir,
              },
            };
          },
        });
        const modelSelection = { instanceId, model: "default" };
        const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: replayDir,
        });
        const session = yield* adapter.openSession({
          threadId: threadA,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadA = yield* session.ensureThread({
          threadId: threadA,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadB = yield* session.ensureThread({
          threadId: threadB,
          modelSelection,
          runtimePolicy,
        });
        assert.equal(spawnCount, 1);

        const statusesByThread = yield* Ref.make<ReadonlyMap<ThreadId, string>>(new Map());
        const bothStatuses = yield* Deferred.make<void>();
        const terminals =
          yield* Queue.unbounded<
            Extract<ProviderAdapterV2Event, { readonly type: "turn.terminal" }>
          >();
        yield* session.events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.type === "turn.terminal") {
                yield* Queue.offer(terminals, event);
                return;
              }
              if (event.type !== "provider_session.updated") return;
              const reported = (event.providerSession.extensionStatuses ?? []).filter(
                (status) => status.threadId === threadA || status.threadId === threadB,
              );
              if (reported.length === 0) return;
              yield* Ref.update(statusesByThread, (current) => {
                const updated = new Map(current);
                for (const status of reported) {
                  if (status.threadId !== undefined) updated.set(status.threadId, status.text);
                }
                return updated;
              });
              if ((yield* Ref.get(statusesByThread)).size === 2) {
                yield* Deferred.succeed(bothStatuses, undefined);
              }
            }).pipe(Effect.asVoid),
          ),
          Effect.forkScoped,
        );

        const now = yield* DateTime.now;
        yield* Effect.all(
          [
            session.startTurn(
              makeTurnInput({
                threadId: threadA,
                providerThread: providerThreadA,
                instanceId,
                runtimePolicy,
                now,
                messageText: "alpha status",
                modelSelection,
              }),
            ),
            session.startTurn(
              makeTurnInput({
                threadId: threadB,
                providerThread: providerThreadB,
                instanceId,
                runtimePolicy,
                now,
                messageText: "beta status",
                modelSelection,
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );
        yield* Deferred.await(bothStatuses);
        yield* Queue.take(terminals);
        yield* Queue.take(terminals);

        const statuses = session.providerSession.extensionStatuses ?? [];
        assert.lengthOf(statuses, 2);
        assert.equal(new Set(statuses.map((status) => status.key)).size, 2);
        const alphaStatus = statuses.find((status) => status.threadId === threadA);
        const betaStatus = statuses.find((status) => status.threadId === threadB);
        assert.equal(alphaStatus?.text, "Sign in to alpha-mcp to use its MCP tools.");
        assert.equal(betaStatus?.text, "beta-mcp MCP server failed: Beta server offline.");
        assert.include(alphaStatus?.text, "alpha-mcp");
        assert.notInclude(alphaStatus?.text, "beta-mcp");
        assert.include(betaStatus?.text, "beta-mcp");
        assert.notInclude(betaStatus?.text, "alpha-mcp");
        assert.equal(alphaStatus?.threadId, threadA);
        assert.equal(betaStatus?.threadId, threadB);
      }).pipe(Effect.provide(testLayer)),
    ),
  );
});
