import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  type ProviderReplayEntry,
  ThreadId,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  makeKiroSharedProviderSessionReplayHarness,
  type KiroSharedProviderSessionReplayTranscript,
} from "./Adapters/KiroAdapterV2.testkit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { provideDeterministicTestRuntime } from "./testkit/DeterministicRuntime.ts";
import { layerProviderReplay } from "./testkit/ProviderReplayHarness.ts";

const INSTANCE_ID = ProviderInstanceId.make("kiro");
const MODEL_SELECTION = { instanceId: INSTANCE_ID, model: "default" };
const ALPHA_SESSION_ID = "sess-kiro-shared-orchestrator-alpha";
const BETA_SESSION_ID = "sess-kiro-shared-orchestrator-beta";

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

const sessionSetup = (sessionId: string) => ({
  _meta: { schemaVersion: "1.0.0", id: sessionId, agentMode: "vibe", source: "local" },
  sessionId,
  modes: {
    currentModeId: "vibe",
    availableModes: [{ id: "vibe", name: "Default" }],
  },
  configOptions,
});

const sessionNew = (sessionId: string): ReadonlyArray<ProviderReplayEntry> => [
  {
    type: "expect_outbound",
    frame: {
      kind: "request",
      method: "session/new",
      params: { cwd: "<workspace>", mcpServers: "<any>" },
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

const messageCommand = (threadId: ThreadId, key: string, text: string): OrchestrationV2Command => ({
  type: "message.dispatch",
  createdBy: "user",
  creationSource: "web",
  commandId: CommandId.make(`command:${key}:message`),
  threadId,
  messageId: MessageId.make(`message:${key}`),
  text,
  attachments: [],
  modelSelection: MODEL_SELECTION,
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
              ...sessionNew(ALPHA_SESSION_ID),
              prompt(ALPHA_SESSION_ID),
              update(ALPHA_SESSION_ID, "alpha working"),
              cancel(ALPHA_SESSION_ID),
              promptResult("cancelled"),
            ],
          },
          {
            sessionId: BETA_SESSION_ID,
            entries: [
              ...sessionNew(BETA_SESSION_ID),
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
        Effect.provide(layerProviderReplay(scenario, harness)),
        provideDeterministicTestRuntime,
        Effect.scoped,
      );
    });
  });
});
