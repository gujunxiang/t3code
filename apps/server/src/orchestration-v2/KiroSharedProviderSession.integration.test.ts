// oxlint-disable effecttsgo/node-builtin-import -- the seam watches a real listener process write its status.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type ProviderReplayEntry,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  makeKiroSharedProviderSessionReplayHarness,
  type KiroSharedProviderSessionReplayTranscript,
} from "./Adapters/KiroAdapter.testkit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import { provideDeterministicTestRuntime } from "../../testkit/DeterministicRuntime.ts";
import { layerProviderReplay } from "../../testkit/ProviderReplayHarness.ts";

const INSTANCE_ID = ProviderInstanceId.make("kiro");
const MODEL_SELECTION = { instanceId: INSTANCE_ID, model: "default" };
const ALPHA_CONFIGURED_MODEL = {
  instanceId: INSTANCE_ID,
  model: "claude-sonnet-4.5",
  options: [
    { id: "mode", value: "spec" },
    { id: "reasoningEffort", value: "high" },
  ],
} satisfies ModelSelection;
const BETA_CONFIGURED_MODEL = {
  instanceId: INSTANCE_ID,
  model: "claude-opus-4.6",
  options: [{ id: "mode", value: "spec" }],
} satisfies ModelSelection;
const ALPHA_SESSION_ID = "sess-kiro-shared-orchestrator-alpha";
const BETA_SESSION_ID = "sess-kiro-shared-orchestrator-beta";
// Listener discovery sees every process on the machine. A per-run suffix keeps an orphaned
// listener from an earlier interrupted run out of this run's thread IDs.
const THREAD_ID_SUFFIX = process.pid.toString(36);

const initialize = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, embeddedContext: true },
    mcpCapabilities: { http: true, sse: true },
    sessionCapabilities: { close: {} },
  },
  authMethods: [],
};

const option = (value: string, name = value) => ({ value, name });
const configOptions = [
  {
    type: "select",
    id: "mode",
    name: "Mode",
    category: "mode",
    currentValue: "vibe",
    options: [option("vibe", "Default")],
  },
  {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue: "auto",
    options: [option("auto", "Auto")],
  },
];

type LaneConfig = {
  readonly mode: "vibe" | "spec" | "plan";
  readonly model: "auto" | "claude-sonnet-4.5" | "claude-opus-4.6";
  readonly autopilot: "on" | "off";
  readonly effort?: "medium" | "high";
};

const laneConfigOptions = (config: LaneConfig) => [
  {
    type: "select",
    id: "mode",
    name: "Mode",
    category: "mode",
    currentValue: config.mode,
    options: [option("vibe", "Default"), option("spec", "Spec"), option("plan", "Plan")],
  },
  {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue: config.model,
    options: [
      { ...option("auto", "Auto"), _meta: { kiro: { hasEffort: false } } },
      {
        ...option("claude-sonnet-4.5", "Claude Sonnet 4.5"),
        _meta: {
          kiro: {
            hasEffort: true,
            effortLevels: ["medium", "high"],
            defaultEffortLevel: "medium",
          },
        },
      },
      {
        ...option("claude-opus-4.6", "Claude Opus 4.6"),
        _meta: {
          kiro: {
            hasEffort: true,
            effortLevels: ["medium", "high"],
            defaultEffortLevel: "high",
          },
        },
      },
    ],
  },
  {
    type: "select",
    id: "autopilot",
    name: "Autopilot",
    currentValue: config.autopilot,
    options: [option("on", "Autopilot"), option("off", "Supervised")],
  },
  ...(config.effort === undefined
    ? []
    : [
        {
          type: "select",
          id: "effortLevel",
          name: "Effort",
          category: "thought_level",
          currentValue: config.effort,
          options: [option("medium"), option("high")],
        },
      ]),
];

const laneSessionSetup = (sessionId: string, config: LaneConfig) => ({
  _meta: { schemaVersion: "1.0.0", id: sessionId, agentMode: config.mode, source: "local" },
  sessionId,
  modes: {
    currentModeId: config.mode,
    availableModes: [
      { id: "vibe", name: "Default" },
      { id: "spec", name: "Spec" },
      { id: "plan", name: "Plan" },
    ],
  },
  configOptions: laneConfigOptions(config),
});

const kiroShellMeta = (threadId: string) => ({
  kiro: {
    shellEnvironment: { "<workspace>": { T3CODE_THREAD_ID: threadId } },
  },
});

const laneSessionNew = (
  sessionId: string,
  config: LaneConfig,
  threadId: string,
): ReadonlyArray<ProviderReplayEntry> => [
  {
    type: "expect_outbound",
    frame: {
      kind: "request",
      method: "session/new",
      params: { cwd: "<workspace>", mcpServers: "<any>", _meta: kiroShellMeta(threadId) },
    },
  },
  {
    type: "emit_inbound",
    frame: {
      kind: "response",
      method: "session/new",
      result: laneSessionSetup(sessionId, config),
    },
  },
];

const setLaneConfig = (
  sessionId: string,
  configId: string,
  value: string,
): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: {
    kind: "request",
    method: "session/set_config_option",
    params: { sessionId, configId, value },
  },
});

const laneConfigResult = (config: LaneConfig): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: {
    kind: "response",
    method: "session/set_config_option",
    result: { configOptions: laneConfigOptions(config) },
  },
});

const assertLaneConfig = (config: Record<string, string>): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: {
    kind: "notification",
    method: "_t3/replay/assert_session_config",
    params: { config },
  },
});

const sessionSetup = (sessionId: string) => ({
  _meta: { schemaVersion: "1.0.0", id: sessionId, agentMode: "vibe", source: "local" },
  sessionId,
  modes: {
    currentModeId: "vibe",
    availableModes: [{ id: "vibe", name: "Default" }],
  },
  configOptions,
});

const sessionNew = (sessionId: string, threadId: string): ReadonlyArray<ProviderReplayEntry> => [
  {
    type: "expect_outbound",
    frame: {
      kind: "request",
      method: "session/new",
      params: { cwd: "<workspace>", mcpServers: "<any>", _meta: kiroShellMeta(threadId) },
    },
  },
  {
    type: "emit_inbound",
    frame: {
      kind: "response",
      method: "session/new",
      result: sessionSetup(sessionId),
    },
  },
];

const prompt = (sessionId: string): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: { kind: "request", method: "session/prompt", params: { sessionId, prompt: "<any>" } },
});

const update = (sessionId: string, text: string): ProviderReplayEntry => ({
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

const cancel = (sessionId: string): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: { kind: "notification", method: "session/cancel", params: { sessionId } },
});

const permission = (sessionId: string): ProviderReplayEntry => ({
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

const permissionAccepted: ProviderReplayEntry = {
  type: "expect_outbound",
  frame: {
    kind: "response",
    method: "session/request_permission",
    result: { outcome: { outcome: "selected", optionId: "accept" } },
  },
};

const promptResult = (stopReason: "end_turn" | "cancelled"): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { kind: "response", method: "session/prompt", result: { stopReason } },
});

const threadCommand = (input: {
  readonly key: string;
  readonly title: string;
  readonly cwd: string;
}): { readonly threadId: ThreadId; readonly command: OrchestrationV2Command } => {
  const threadId = ThreadId.make(`thread:${input.key}`);
  return {
    threadId,
    command: {
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:${input.key}:create`),
      threadId,
      projectId: ProjectId.make("project:kiro-shared-provider-session"),
      title: input.title,
      modelSelection: MODEL_SELECTION,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: input.cwd,
    },
  };
};

const messageCommand = (
  threadId: ThreadId,
  key: string,
  text: string,
  modelSelection: ModelSelection = MODEL_SELECTION,
): OrchestrationV2Command => ({
  type: "message.dispatch",
  createdBy: "user",
  creationSource: "web",
  commandId: CommandId.make(`command:${key}:message`),
  threadId,
  messageId: MessageId.make(`message:${key}`),
  text,
  attachments: [],
  modelSelection,
  dispatchMode: { type: "start_immediately" },
});

const activeRun = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.findLast((run) =>
    ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
  );

const assistantText = (projection: OrchestrationV2ThreadProjection) =>
  projection.messages
    .flatMap((message) => (message.role === "assistant" ? [message.text] : []))
    .join("\n");

interface ShellListenerStatus {
  readonly pid: number;
  readonly port: number;
  readonly threadId: string | null;
  readonly workspace: string | null;
  readonly t3Environment: ReadonlyArray<string>;
}

const awaitFiles = (directory: string, names: ReadonlyArray<string>) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        const paths = names.map((name) => NodePath.join(directory, name));
        const ready = () => paths.every((path) => NodeFS.existsSync(path));
        if (ready()) {
          resolve();
          return;
        }
        let watcher: NodeFS.FSWatcher;
        const check = () => {
          if (!ready()) return;
          watcher.close();
          resolve();
        };
        watcher = NodeFS.watch(directory, check);
        watcher.on("error", (cause) => {
          watcher.close();
          reject(cause);
        });
        check();
      }),
  );

const readShellListener = (directory: string, sessionId: string) =>
  Effect.promise(async () => {
    const raw = await NodeFS.promises.readFile(
      NodePath.join(directory, `listener-${sessionId}.json`),
      "utf8",
    );
    return JSON.parse(raw) as ShellListenerStatus;
  });

const stopShellListener = (httpClient: HttpClient.HttpClient, port: number) =>
  httpClient.get(`http://127.0.0.1:${port}/shutdown`).pipe(
    Effect.flatMap((response) => response.text),
    Effect.orDie,
  );

const makeRealPortDiscoveryLayer = (
  probes: Queue.Queue<{ readonly threadIds: ReadonlyArray<ThreadId>; readonly found: boolean }>,
) => {
  const layerDependencies = Layer.mergeAll(
    ProcessRunner.layer,
    // Port discovery only asks whether opportunistic work may run; the real policy needs a lease.
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the policy is unrelated to this scanner.
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunOpportunisticWork: Effect.succeed(false),
    }),
    FetchHttpClient.layer,
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const layerReal = PortScanner.layer.pipe(Layer.provide(layerDependencies));
  return Layer.effect(
    PortScanner.PortDiscovery,
    Effect.gen(function* () {
      const delegate = yield* PortScanner.PortDiscovery;
      return PortScanner.PortDiscovery.of({
        ...delegate,
        hasAgentServerForThreads: (threadIds) =>
          delegate.hasAgentServerForThreads(threadIds).pipe(
            Effect.tap((found) =>
              Queue.offer(probes, {
                threadIds: [...threadIds],
                found,
              }),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerReal));
};

const sourceControlError = (operation: string, cwd: string) =>
  new SourceControlProviderError({
    provider: SourceControlProviderKind.make("unknown"),
    operation,
    cwd,
    detail: "No source control provider in tests",
  });

const layerSourceControlTest = Layer.succeed(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
)({
  resolveLink: () => Effect.undefined,
  get: (kind) => Effect.die(`No ${kind} source control provider in tests`),
  resolveHandle: ({ cwd }) => Effect.fail(sourceControlError("resolveHandle", cwd)),
  resolve: ({ cwd }) => Effect.fail(sourceControlError("resolve", cwd)),
  discover: Effect.succeed([]),
});

describe("Kiro shared provider session through OrchestratorV2", () => {
  it.effect("keeps a sibling thread attached when one shared-session run is interrupted", () => {
    let spawnCount = 0;
    const harness = makeKiroSharedProviderSessionReplayHarness({
      onSharedSpawn: () => {
        spawnCount += 1;
      },
    });

    return Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("kiro-shared-provider-session").pipe(
        Effect.provide(NodeServices.layer),
      );
      const alpha = threadCommand({
        key: "kiro-shared-orchestrator-alpha",
        title: "Kiro shared alpha",
        cwd,
      });
      const beta = threadCommand({
        key: "kiro-shared-orchestrator-beta",
        title: "Kiro shared beta",
        cwd,
      });
      const transcript: KiroSharedProviderSessionReplayTranscript = {
        provider: "kiro",
        protocol: "acp",
        version: "1",
        scenario: "kiro-shared-provider-session-orchestrator",
        entries: [],
        initialize,
        sessions: [
          {
            sessionId: ALPHA_SESSION_ID,
            entries: [
              ...sessionNew(ALPHA_SESSION_ID, alpha.threadId),
              prompt(ALPHA_SESSION_ID),
              update(ALPHA_SESSION_ID, "alpha working"),
              cancel(ALPHA_SESSION_ID),
              promptResult("cancelled"),
            ],
          },
          {
            sessionId: BETA_SESSION_ID,
            entries: [
              ...sessionNew(BETA_SESSION_ID, beta.threadId),
              prompt(BETA_SESSION_ID),
              update(BETA_SESSION_ID, "beta working"),
              permission(BETA_SESSION_ID),
              permissionAccepted,
              update(BETA_SESSION_ID, "beta reply"),
              promptResult("end_turn"),
            ],
          },
        ],
      };
      const scenario = {
        name: "kiro-shared-provider-session-orchestrator",
        transcript,
        commands: [] as ReadonlyArray<OrchestrationV2Command>,
        runtimePolicyOverride: {
          runtimeMode: "approval-required" as const,
          interactionMode: "default" as const,
          cwd,
        },
      };

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const storedEvents = yield* orchestrator.streamStoredEvents.pipe(
          Stream.toQueue({ capacity: "unbounded" }),
        );
        const awaitEvents = (
          predicates: ReadonlyArray<(event: OrchestrationV2DomainEvent) => boolean>,
        ) =>
          Effect.gen(function* () {
            const matched = new Set<number>();
            while (matched.size < predicates.length) {
              const stored = yield* Queue.take(storedEvents);
              predicates.forEach((predicate, index) => {
                if (!matched.has(index) && predicate(stored.event)) matched.add(index);
              });
            }
          });

        yield* orchestrator.dispatch(alpha.command);
        yield* orchestrator.dispatch(beta.command);
        yield* orchestrator.dispatch(
          messageCommand(alpha.threadId, "kiro-shared-orchestrator-alpha", "alpha prompt"),
        );
        yield* orchestrator.dispatch(
          messageCommand(beta.threadId, "kiro-shared-orchestrator-beta", "beta prompt"),
        );

        yield* awaitEvents([
          (event) =>
            event.type === "run.updated" &&
            event.threadId === alpha.threadId &&
            event.payload.status === "running",
          (event) =>
            event.type === "runtime-request.updated" &&
            event.threadId === beta.threadId &&
            event.payload.status === "pending",
        ]);
        const [alphaStarted, betaStarted] = yield* Effect.all([
          orchestrator.getThreadProjection(alpha.threadId),
          orchestrator.getThreadProjection(beta.threadId),
        ]);
        const alphaRun = activeRun(alphaStarted);
        const betaRun = activeRun(betaStarted);
        assert.isDefined(alphaRun);
        assert.isDefined(betaRun);
        const alphaProviderThread = alphaStarted.providerThreads.find(
          (providerThread) => providerThread.id === alphaRun.providerThreadId,
        );
        const betaProviderThread = betaStarted.providerThreads.find(
          (providerThread) => providerThread.id === betaRun.providerThreadId,
        );
        assert.isDefined(alphaProviderThread);
        assert.isDefined(betaProviderThread);
        assert.equal(alphaProviderThread.providerSessionId, betaProviderThread.providerSessionId);
        assert.notEqual(alphaProviderThread.id, betaProviderThread.id);
        assert.notEqual(
          alphaProviderThread.nativeThreadRef?.nativeId,
          betaProviderThread.nativeThreadRef?.nativeId,
        );

        const sharedSessionIds = Array.from(
          new Set([
            ...alphaStarted.providerSessions.map((session) => session.id),
            ...betaStarted.providerSessions.map((session) => session.id),
          ]),
        );
        assert.deepEqual(sharedSessionIds, [alphaProviderThread.providerSessionId]);
        const sharedSession = alphaStarted.providerSessions.find(
          (session) => session.id === alphaProviderThread.providerSessionId,
        );
        assert.isTrue(
          sharedSession?.capabilities.sessions.supportsMultipleProviderThreadsPerSession,
        );
        assert.equal(spawnCount, 1);

        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:kiro-shared-orchestrator-alpha:interrupt"),
          threadId: alpha.threadId,
          runId: alphaRun.id,
        });
        yield* awaitEvents([
          (event) =>
            event.type === "run.updated" &&
            event.threadId === alpha.threadId &&
            event.payload.id === alphaRun.id &&
            event.payload.status === "interrupted",
        ]);
        const betaDuringInterrupt = yield* orchestrator.getThreadProjection(beta.threadId);
        const betaRunDuringInterrupt = betaDuringInterrupt.runs.find(
          (run) => run.id === betaRun.id,
        );
        const betaRequest = betaDuringInterrupt.runtimeRequests.find(
          (request) => request.status === "pending",
        );
        assert.isDefined(betaRequest);
        assert.notEqual(betaRunDuringInterrupt?.status, "interrupted");
        assert.notEqual(betaRunDuringInterrupt?.status, "failed");
        assert.equal(betaRequest.responseCapability.type, "live");
        assert.equal(
          betaRequest.responseCapability.type === "live"
            ? betaRequest.responseCapability.providerSessionId
            : undefined,
          alphaProviderThread.providerSessionId,
        );
        assert.equal(spawnCount, 1);

        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("command:kiro-shared-orchestrator-beta:respond"),
          threadId: beta.threadId,
          requestId: betaRequest.id,
          decision: "accept",
        });
        yield* awaitEvents([
          (event) =>
            event.type === "run.updated" &&
            event.threadId === beta.threadId &&
            event.payload.id === betaRun.id &&
            event.payload.status === "completed",
        ]);
        const [alphaFinal, betaFinal] = yield* Effect.all([
          orchestrator.getThreadProjection(alpha.threadId),
          orchestrator.getThreadProjection(beta.threadId),
        ]);

        const alphaText = assistantText(alphaFinal);
        const betaText = assistantText(betaFinal);
        assert.include(alphaText, "alpha working");
        assert.notInclude(alphaText, "beta working");
        assert.notInclude(alphaText, "beta reply");
        assert.include(betaText, "beta working");
        assert.include(betaText, "beta reply");
        assert.notInclude(betaText, "alpha working");
        assert.equal(spawnCount, 1);
        assert.deepEqual(
          Array.from(
            new Set([
              ...alphaFinal.providerSessions.map((session) => session.id),
              ...betaFinal.providerSessions.map((session) => session.id),
            ]),
          ),
          [alphaProviderThread.providerSessionId],
        );
      }).pipe(
        Effect.provide(
          layerProviderReplay(scenario, harness).pipe(
            Layer.provide(
              Layer.mergeAll(PortScanner.layerTest, FetchHttpClient.layer, layerSourceControlTest),
            ),
          ),
        ),
        provideDeterministicTestRuntime,
        Effect.scoped,
      );
    });
  });

  it.effect("keeps per-thread configuration isolated across shared runtime-mode changes", () => {
    let spawnCount = 0;
    const harness = makeKiroSharedProviderSessionReplayHarness({
      onSharedSpawn: () => {
        spawnCount += 1;
      },
    });

    const initialConfig: LaneConfig = { mode: "vibe", model: "auto", autopilot: "on" };
    const supervisedConfig: LaneConfig = { ...initialConfig, autopilot: "off" };
    const alphaSpecConfig: LaneConfig = { ...supervisedConfig, mode: "spec" };
    const alphaModelConfig: LaneConfig = {
      ...alphaSpecConfig,
      model: "claude-sonnet-4.5",
      effort: "medium",
    };
    const alphaEffortConfig: LaneConfig = { ...alphaModelConfig, effort: "high" };
    const alphaAutopilotConfig: LaneConfig = { ...alphaEffortConfig, autopilot: "on" };
    const alphaSupervisedConfig: LaneConfig = { ...alphaAutopilotConfig, autopilot: "off" };
    const alphaPlanConfig: LaneConfig = { ...alphaSupervisedConfig, mode: "plan" };
    const betaSpecConfig: LaneConfig = { ...supervisedConfig, mode: "spec" };
    const betaModelConfig: LaneConfig = { ...betaSpecConfig, model: "claude-opus-4.6" };

    return Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("kiro-shared-provider-config").pipe(
        Effect.provide(NodeServices.layer),
      );
      const alpha = threadCommand({
        key: "kiro-shared-config-alpha",
        title: "Kiro shared config alpha",
        cwd,
      });
      const beta = threadCommand({
        key: "kiro-shared-config-beta",
        title: "Kiro shared config beta",
        cwd,
      });
      const transcript: KiroSharedProviderSessionReplayTranscript = {
        provider: "kiro",
        protocol: "acp",
        version: "1",
        scenario: "kiro-shared-provider-config",
        entries: [],
        initialize,
        sessions: [
          {
            sessionId: ALPHA_SESSION_ID,
            entries: [
              ...laneSessionNew(ALPHA_SESSION_ID, initialConfig, alpha.threadId),
              setLaneConfig(ALPHA_SESSION_ID, "autopilot", "off"),
              laneConfigResult(supervisedConfig),
              prompt(ALPHA_SESSION_ID),
              update(ALPHA_SESSION_ID, "alpha initial"),
              promptResult("end_turn"),
              assertLaneConfig({ mode: "vibe", model: "auto", autopilot: "off" }),
              setLaneConfig(ALPHA_SESSION_ID, "mode", "spec"),
              laneConfigResult(alphaSpecConfig),
              setLaneConfig(ALPHA_SESSION_ID, "model", "claude-sonnet-4.5"),
              laneConfigResult(alphaModelConfig),
              setLaneConfig(ALPHA_SESSION_ID, "effortLevel", "high"),
              laneConfigResult(alphaEffortConfig),
              setLaneConfig(ALPHA_SESSION_ID, "autopilot", "on"),
              laneConfigResult(alphaAutopilotConfig),
              prompt(ALPHA_SESSION_ID),
              update(ALPHA_SESSION_ID, "alpha configured"),
              promptResult("end_turn"),
              assertLaneConfig({
                mode: "spec",
                model: "claude-sonnet-4.5",
                autopilot: "on",
                effortLevel: "high",
              }),
              setLaneConfig(ALPHA_SESSION_ID, "autopilot", "off"),
              laneConfigResult(alphaSupervisedConfig),
              setLaneConfig(ALPHA_SESSION_ID, "mode", "plan"),
              laneConfigResult(alphaPlanConfig),
              prompt(ALPHA_SESSION_ID),
              update(ALPHA_SESSION_ID, "alpha planned"),
              promptResult("end_turn"),
              assertLaneConfig({
                mode: "plan",
                model: "claude-sonnet-4.5",
                autopilot: "off",
                effortLevel: "high",
              }),
            ],
          },
          {
            sessionId: BETA_SESSION_ID,
            entries: [
              ...laneSessionNew(BETA_SESSION_ID, initialConfig, beta.threadId),
              setLaneConfig(BETA_SESSION_ID, "autopilot", "off"),
              laneConfigResult(supervisedConfig),
              prompt(BETA_SESSION_ID),
              update(BETA_SESSION_ID, "beta working"),
              permission(BETA_SESSION_ID),
              permissionAccepted,
              update(BETA_SESSION_ID, "beta reply"),
              promptResult("end_turn"),
              assertLaneConfig({ mode: "vibe", model: "auto", autopilot: "off" }),
              setLaneConfig(BETA_SESSION_ID, "mode", "spec"),
              laneConfigResult(betaSpecConfig),
              setLaneConfig(BETA_SESSION_ID, "model", "claude-opus-4.6"),
              laneConfigResult(betaModelConfig),
              prompt(BETA_SESSION_ID),
              update(BETA_SESSION_ID, "beta configured"),
              promptResult("end_turn"),
              assertLaneConfig({
                mode: "spec",
                model: "claude-opus-4.6",
                autopilot: "off",
              }),
            ],
          },
        ],
      };
      const scenario = {
        name: "kiro-shared-provider-config",
        transcript,
        commands: [] as ReadonlyArray<OrchestrationV2Command>,
        runtimePolicyOverride: {
          runtimeMode: "approval-required" as const,
          interactionMode: "default" as const,
          cwd,
        },
      };

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const storedEvents = yield* orchestrator.streamStoredEvents.pipe(
          Stream.toQueue({ capacity: "unbounded" }),
        );
        const awaitEvents = (
          predicates: ReadonlyArray<(event: OrchestrationV2DomainEvent) => boolean>,
        ) =>
          Effect.gen(function* () {
            const matched = new Set<number>();
            while (matched.size < predicates.length) {
              const stored = yield* Queue.take(storedEvents);
              predicates.forEach((predicate, index) => {
                if (!matched.has(index) && predicate(stored.event)) matched.add(index);
              });
            }
          });
        const awaitRunCompleted = (threadId: ThreadId, key: string) =>
          awaitEvents([
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.userMessageId === MessageId.make(`message:${key}`) &&
              ["completed", "failed", "interrupted", "cancelled"].includes(event.payload.status),
          ]);
        yield* orchestrator.dispatch(alpha.command);
        yield* orchestrator.dispatch(beta.command);
        yield* orchestrator.dispatch(
          messageCommand(alpha.threadId, "kiro-shared-config-alpha-initial", "alpha initial"),
        );
        yield* awaitRunCompleted(alpha.threadId, "kiro-shared-config-alpha-initial");
        const alphaAfterInitial = yield* orchestrator.getThreadProjection(alpha.threadId);
        assert.equal(
          alphaAfterInitial.runs.at(-1)?.status,
          "completed",
          JSON.stringify(alphaAfterInitial.runs.at(-1)),
        );
        assert.include(assistantText(alphaAfterInitial), "alpha initial");
        assert.equal(spawnCount, 1);

        const sharedSessionIds = new Set(
          alphaAfterInitial.providerSessions.map((session) => session.id),
        );
        assert.lengthOf(sharedSessionIds, 1);
        const sharedSessionId = alphaAfterInitial.providerSessions[0]?.id;
        assert.isDefined(sharedSessionId);
        assert.isTrue(
          alphaAfterInitial.providerSessions[0]?.capabilities.sessions
            .supportsRuntimeModeSwitchInSession,
        );

        yield* orchestrator.dispatch(
          messageCommand(beta.threadId, "kiro-shared-config-beta-initial", "beta initial"),
        );
        yield* awaitEvents([
          (event) =>
            event.type === "runtime-request.updated" &&
            event.threadId === beta.threadId &&
            event.payload.status === "pending",
        ]);
        const betaMidTurn = yield* orchestrator.getThreadProjection(beta.threadId);
        const betaRun = activeRun(betaMidTurn);
        assert.isDefined(betaRun);
        const betaRequest = betaMidTurn.runtimeRequests.find(
          (request) => request.status === "pending",
        );
        assert.isDefined(betaRequest);
        assert.isTrue(
          betaMidTurn.providerSessions.every((session) => session.id === sharedSessionId),
        );

        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("command:kiro-shared-config-alpha:model"),
          threadId: alpha.threadId,
          modelSelection: ALPHA_CONFIGURED_MODEL,
        });
        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("command:kiro-shared-config-alpha:full-access"),
          threadId: alpha.threadId,
          runtimeMode: "full-access",
        });
        const afterMode = yield* orchestrator.getThreadProjection(alpha.threadId);
        assert.isTrue(
          afterMode.providerSessions.some(
            (session) =>
              session.id === sharedSessionId &&
              session.status !== "stopped" &&
              session.status !== "error",
          ),
          JSON.stringify(afterMode.providerSessions),
        );
        const betaAfterMode = yield* orchestrator.getThreadProjection(beta.threadId);
        assert.isTrue(
          betaAfterMode.runtimeRequests.some((request) => request.status === "pending"),
          JSON.stringify(betaAfterMode.runtimeRequests),
        );
        yield* orchestrator.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("command:kiro-shared-config-alpha:default"),
          threadId: alpha.threadId,
          interactionMode: "default",
        });
        yield* orchestrator.dispatch(
          messageCommand(
            alpha.threadId,
            "kiro-shared-config-alpha-configured",
            "alpha configured",
            ALPHA_CONFIGURED_MODEL,
          ),
        );
        yield* awaitRunCompleted(alpha.threadId, "kiro-shared-config-alpha-configured");

        const alphaAfterConfigured = yield* orchestrator.getThreadProjection(alpha.threadId);
        assert.equal(
          alphaAfterConfigured.runs.at(-1)?.status,
          "completed",
          JSON.stringify(alphaAfterConfigured.runs.at(-1)),
        );
        const betaStillRunning = yield* orchestrator.getThreadProjection(beta.threadId);
        assert.equal(
          betaStillRunning.runs.find((run) => run.id === betaRun.id)?.status,
          betaRun.status,
        );
        assert.isFalse(
          betaStillRunning.runs.some((run) => ["interrupted", "failed"].includes(run.status)),
        );
        assert.isTrue(
          betaStillRunning.providerSessions.every((session) => session.id === sharedSessionId),
        );
        assert.equal(spawnCount, 1);
        assert.include(
          assistantText(yield* orchestrator.getThreadProjection(alpha.threadId)),
          "alpha configured",
        );

        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("command:kiro-shared-config-beta:respond"),
          threadId: beta.threadId,
          requestId: betaRequest.id,
          decision: "accept",
        });
        yield* awaitRunCompleted(beta.threadId, "kiro-shared-config-beta-initial");

        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("command:kiro-shared-config-alpha:supervised"),
          threadId: alpha.threadId,
          runtimeMode: "approval-required",
        });
        yield* orchestrator.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("command:kiro-shared-config-alpha:plan"),
          threadId: alpha.threadId,
          interactionMode: "plan",
        });
        yield* orchestrator.dispatch(
          messageCommand(
            alpha.threadId,
            "kiro-shared-config-alpha-planned",
            "alpha planned",
            ALPHA_CONFIGURED_MODEL,
          ),
        );
        yield* awaitRunCompleted(alpha.threadId, "kiro-shared-config-alpha-planned");
        const alphaAfterPlanned = yield* orchestrator.getThreadProjection(alpha.threadId);
        assert.equal(
          alphaAfterPlanned.runs.at(-1)?.status,
          "completed",
          JSON.stringify(alphaAfterPlanned.runs.at(-1)),
        );
        assert.equal(spawnCount, 1);

        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("command:kiro-shared-config-beta:model"),
          threadId: beta.threadId,
          modelSelection: BETA_CONFIGURED_MODEL,
        });
        yield* orchestrator.dispatch(
          messageCommand(
            beta.threadId,
            "kiro-shared-config-beta-configured",
            "beta configured",
            BETA_CONFIGURED_MODEL,
          ),
        );
        yield* awaitRunCompleted(beta.threadId, "kiro-shared-config-beta-configured");
        const betaAfterConfigured = yield* orchestrator.getThreadProjection(beta.threadId);
        assert.equal(
          betaAfterConfigured.runs.at(-1)?.status,
          "completed",
          JSON.stringify(betaAfterConfigured.runs.at(-1)),
        );

        const [alphaFinal, betaFinal] = yield* Effect.all([
          orchestrator.getThreadProjection(alpha.threadId),
          orchestrator.getThreadProjection(beta.threadId),
        ]);
        assert.equal(spawnCount, 1);
        assert.deepEqual(
          Array.from(
            new Set([
              ...alphaFinal.providerSessions.map((session) => session.id),
              ...betaFinal.providerSessions.map((session) => session.id),
            ]),
          ),
          [sharedSessionId],
        );
        assert.equal(alphaFinal.thread.modelSelection.model, "claude-sonnet-4.5");
        assert.deepEqual(alphaFinal.thread.modelSelection.options, ALPHA_CONFIGURED_MODEL.options);
        assert.equal(alphaFinal.thread.runtimeMode, "approval-required");
        assert.equal(alphaFinal.thread.interactionMode, "plan");
        assert.equal(betaFinal.thread.modelSelection.model, "claude-opus-4.6");
        assert.deepEqual(betaFinal.thread.modelSelection.options, BETA_CONFIGURED_MODEL.options);
        assert.equal(betaFinal.thread.runtimeMode, "approval-required");
        assert.equal(betaFinal.thread.interactionMode, "default");

        const alphaText = assistantText(alphaFinal);
        const betaText = assistantText(betaFinal);
        assert.include(alphaText, "alpha initial");
        assert.include(alphaText, "alpha configured");
        assert.include(alphaText, "alpha planned");
        assert.notInclude(alphaText, "beta working");
        assert.notInclude(alphaText, "beta configured");
        assert.include(betaText, "beta working");
        assert.include(betaText, "beta reply");
        assert.include(betaText, "beta configured");
        assert.notInclude(betaText, "alpha configured");
        assert.notInclude(betaText, "alpha planned");
      }).pipe(
        Effect.provide(
          layerProviderReplay(scenario, harness).pipe(
            Layer.provide(
              Layer.mergeAll(PortScanner.layerTest, FetchHttpClient.layer, layerSourceControlTest),
            ),
          ),
        ),
        provideDeterministicTestRuntime,
        Effect.scoped,
      );
    });
  });

  it.effect("attributes real shell listeners and delays idle unload until they stop", () => {
    let spawnCount = 0;
    let replayDirectory: string | undefined;
    const harness = makeKiroSharedProviderSessionReplayHarness({
      onSharedSpawn: () => {
        spawnCount += 1;
      },
      shellListeners: true,
      onReplayDirectory: (directory) => {
        replayDirectory = directory;
      },
    });

    return Effect.gen(function* () {
      const alphaCwd = yield* checkpointWorkspace("kiro-shared-shell-listeners-alpha").pipe(
        Effect.provide(NodeServices.layer),
      );
      const betaCwd = yield* checkpointWorkspace("kiro-shared-shell-listeners-beta").pipe(
        Effect.provide(NodeServices.layer),
      );
      const alpha = threadCommand({
        key: `kiro-shared-listener-alpha-${THREAD_ID_SUFFIX}`,
        title: "Kiro shared listener alpha",
        cwd: alphaCwd,
      });
      const beta = threadCommand({
        key: `kiro-shared-listener-beta-${THREAD_ID_SUFFIX}`,
        title: "Kiro shared listener beta",
        cwd: betaCwd,
      });
      const transcript: KiroSharedProviderSessionReplayTranscript = {
        provider: "kiro",
        protocol: "acp",
        version: "1",
        scenario: "kiro-shared-shell-listeners",
        entries: [],
        initialize,
        sessions: [
          {
            sessionId: ALPHA_SESSION_ID,
            entries: [
              ...sessionNew(ALPHA_SESSION_ID, alpha.threadId),
              prompt(ALPHA_SESSION_ID),
              update(ALPHA_SESSION_ID, "alpha listening"),
              promptResult("end_turn"),
            ],
          },
          {
            sessionId: BETA_SESSION_ID,
            entries: [
              ...sessionNew(BETA_SESSION_ID, beta.threadId),
              prompt(BETA_SESSION_ID),
              update(BETA_SESSION_ID, "beta listening"),
              promptResult("end_turn"),
            ],
          },
        ],
      };
      const scenario = {
        name: "kiro-shared-shell-listeners",
        transcript,
        commands: [] as ReadonlyArray<OrchestrationV2Command>,
      };
      const probes = yield* Queue.unbounded<{
        readonly threadIds: ReadonlyArray<ThreadId>;
        readonly found: boolean;
      }>();
      const portDiscoveryLayer = makeRealPortDiscoveryLayer(probes);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const scanner = yield* PortScanner.PortDiscovery;
        const httpClient = yield* HttpClient.HttpClient;
        const storedEvents = yield* orchestrator.streamStoredEvents.pipe(
          Stream.toQueue({ capacity: "unbounded" }),
        );
        const awaitEvents = (
          predicates: ReadonlyArray<(event: OrchestrationV2DomainEvent) => boolean>,
        ) =>
          Effect.gen(function* () {
            const matched = new Set<number>();
            while (matched.size < predicates.length) {
              const stored = yield* Queue.take(storedEvents);
              predicates.forEach((predicate, index) => {
                if (!matched.has(index) && predicate(stored.event)) matched.add(index);
              });
            }
          });
        const awaitRunCompleted = (threadId: ThreadId, key: string) =>
          awaitEvents([
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.userMessageId === MessageId.make(`message:${key}`) &&
              ["completed", "failed", "interrupted", "cancelled"].includes(event.payload.status),
          ]);
        // The Kiro lane closes over real I/O, so stop each adjustment at the idle deadline:
        // overshooting it also fires the unload's 10s timeout before that I/O can finish.
        const advanceIdleClock = TestClock.adjust("30 minutes");
        const awaitWhileAdvancingClock = (
          predicates: ReadonlyArray<(event: OrchestrationV2DomainEvent) => boolean>,
        ) =>
          Effect.gen(function* () {
            yield* advanceIdleClock;
            yield* awaitEvents(predicates);
          });

        yield* orchestrator.dispatch(alpha.command);
        yield* orchestrator.dispatch(beta.command);
        yield* orchestrator.dispatch(
          messageCommand(alpha.threadId, "kiro-shared-listener-alpha", "alpha listening"),
        );
        yield* orchestrator.dispatch(
          messageCommand(beta.threadId, "kiro-shared-listener-beta", "beta listening"),
        );
        yield* awaitRunCompleted(alpha.threadId, "kiro-shared-listener-alpha");
        yield* awaitRunCompleted(beta.threadId, "kiro-shared-listener-beta");

        const [alphaStarted, betaStarted] = yield* Effect.all([
          orchestrator.getThreadProjection(alpha.threadId),
          orchestrator.getThreadProjection(beta.threadId),
        ]);
        const alphaProviderThread = alphaStarted.providerThreads.find(
          (providerThread) => providerThread.nativeThreadRef?.nativeId === ALPHA_SESSION_ID,
        );
        const betaProviderThread = betaStarted.providerThreads.find(
          (providerThread) => providerThread.nativeThreadRef?.nativeId === BETA_SESSION_ID,
        );
        assert.isDefined(alphaProviderThread);
        assert.isDefined(betaProviderThread);
        const sharedProviderSessionId = alphaProviderThread.providerSessionId;
        if (sharedProviderSessionId === null) {
          return yield* Effect.die("shared Kiro provider session was not recorded");
        }
        assert.equal(betaProviderThread.providerSessionId, sharedProviderSessionId);
        assert.equal(spawnCount, 1);

        assert.isDefined(replayDirectory);
        yield* awaitFiles(replayDirectory, [
          `listener-${ALPHA_SESSION_ID}.json`,
          `listener-${BETA_SESSION_ID}.json`,
        ]);
        const alphaListener = yield* readShellListener(replayDirectory, ALPHA_SESSION_ID);
        const betaListener = yield* readShellListener(replayDirectory, BETA_SESSION_ID);
        assert.equal(alphaListener.threadId, alpha.threadId);
        assert.equal(betaListener.threadId, beta.threadId);
        assert.equal(alphaListener.workspace, alphaCwd);
        assert.equal(betaListener.workspace, betaCwd);
        assert.deepEqual(alphaListener.t3Environment, ["T3CODE_THREAD_ID"]);
        assert.deepEqual(betaListener.t3Environment, ["T3CODE_THREAD_ID"]);
        assert.isAbove(alphaListener.port, 0);
        assert.isAbove(betaListener.port, 0);

        const servers = yield* scanner.scan([]);
        assert.equal(
          servers.find((server) => server.port === alphaListener.port)?.agent?.threadId,
          alpha.threadId,
        );
        assert.equal(
          servers.find((server) => server.port === betaListener.port)?.agent?.threadId,
          beta.threadId,
        );

        yield* advanceIdleClock;
        const observed = new Set<ThreadId>();
        while (observed.size < 2) {
          const probe = yield* Queue.take(probes);
          assert.isTrue(probe.found, JSON.stringify(probe));
          for (const threadId of probe.threadIds) observed.add(threadId);
        }
        assert.isTrue(yield* manager.isLive(sharedProviderSessionId));
        const [alphaHeld, betaHeld] = yield* Effect.all([
          orchestrator.getThreadProjection(alpha.threadId),
          orchestrator.getThreadProjection(beta.threadId),
        ]);
        assert.equal(
          alphaHeld.providerThreads.find((thread) => thread.id === alphaProviderThread.id)
            ?.appThreadId,
          alpha.threadId,
        );
        assert.equal(
          betaHeld.providerThreads.find((thread) => thread.id === betaProviderThread.id)
            ?.appThreadId,
          beta.threadId,
        );

        yield* stopShellListener(httpClient, alphaListener.port);
        yield* awaitFiles(replayDirectory, [`listener-${ALPHA_SESSION_ID}.exit`]);
        yield* awaitWhileAdvancingClock([
          (event) =>
            event.type === "provider-session.detached" && event.threadId === alpha.threadId,
        ]);
        assert.isTrue(yield* manager.isLive(sharedProviderSessionId));
        const betaAfterAlpha = yield* orchestrator.getThreadProjection(beta.threadId);
        assert.equal(
          betaAfterAlpha.providerThreads.find((thread) => thread.id === betaProviderThread.id)
            ?.appThreadId,
          beta.threadId,
        );

        yield* stopShellListener(httpClient, betaListener.port);
        yield* awaitFiles(replayDirectory, [`listener-${BETA_SESSION_ID}.exit`]);
        yield* awaitWhileAdvancingClock([
          (event) => event.type === "provider-session.detached" && event.threadId === beta.threadId,
        ]);
        yield* advanceIdleClock;
        assert.isFalse(yield* manager.isLive(sharedProviderSessionId));
      }).pipe(
        Effect.provide(
          layerProviderReplay(scenario, harness).pipe(
            Layer.provideMerge(Layer.merge(portDiscoveryLayer, layerSourceControlTest)),
            Layer.provideMerge(FetchHttpClient.layer),
          ),
        ),
        provideDeterministicTestRuntime,
        Effect.scoped,
      );
    });
  });
});
