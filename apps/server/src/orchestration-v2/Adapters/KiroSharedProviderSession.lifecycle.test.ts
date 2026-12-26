import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  type ThreadId,
  ThreadId as ThreadIdSchema,
} from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { KiroSettings } from "@t3tools/provider-kiro/settings";
import { makeKiroAdapter, type KiroAdapterOptions } from "@t3tools/provider-kiro/testing";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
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
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
).pipe(Layer.provideMerge(NodeCrypto.layer));
type TestServices = Layer.Success<typeof testLayer>;

const ENABLED_KIRO_SETTINGS = Schema.decodeSync(KiroSettings)({ enabled: true });

type Frame = Record<string, unknown>;
const outbound = (method: string, params: unknown = "<any>"): Frame => ({
  type: "expect_outbound",
  frame: { kind: "request", method, params },
});
const answer = (method: string, result: unknown): Frame => ({
  type: "emit_inbound",
  frame: { kind: "response", method, result },
});
const errorAnswer = (method: string, code: number, message: string): Frame => ({
  type: "emit_inbound",
  frame: { kind: "response", method, error: { code, message } },
});
const update = (sessionId: string, text: string): Frame => ({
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
const prompt = (sessionId: string): Frame =>
  outbound("session/prompt", { sessionId, prompt: "<any>" });
const promptResult = (): Frame => answer("session/prompt", { stopReason: "end_turn" });
const closeSession = (sessionId: string): ReadonlyArray<Frame> => [
  outbound("session/close", { sessionId }),
  answer("session/close", {}),
];
const kiroShellMeta = (threadId: string) => ({
  kiro: {
    shellEnvironment: { "<workspace>": { T3CODE_THREAD_ID: threadId } },
  },
});
const loadSession = (sessionId: string, threadId: string): Frame[] => [
  outbound("session/load", {
    sessionId,
    cwd: "<workspace>",
    mcpServers: "<any>",
    _meta: kiroShellMeta(threadId),
  }),
  answer("session/load", sessionSetup(sessionId)),
];

const initialize = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, embeddedContext: true },
    mcpCapabilities: { http: true, sse: true },
    sessionCapabilities: { close: {}, delete: {} },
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

function sessionSetup(sessionId: string) {
  return {
    _meta: { schemaVersion: "1.0.0", id: sessionId, agentMode: "vibe", source: "local" },
    sessionId,
    modes: {
      currentModeId: "vibe",
      availableModes: [{ id: "vibe", name: "Default" }],
    },
    configOptions,
  };
}

const sessionNew = (sessionId: string, threadId: string): ReadonlyArray<Frame> => [
  outbound("session/new", {
    cwd: "<workspace>",
    mcpServers: "<any>",
    _meta: kiroShellMeta(threadId),
  }),
  answer("session/new", sessionSetup(sessionId)),
];

interface LifecycleTranscript {
  readonly scenario: string;
  readonly sessions: ReadonlyArray<{
    readonly sessionId: string;
    readonly entries: ReadonlyArray<Frame>;
  }>;
}

type LifecycleHarness = {
  readonly adapter: ProviderAdapter.ProviderAdapter["Service"];
  readonly instanceId: ProviderInstanceId;
  readonly replayDir: string;
  readonly statusPath: string;
  readonly spawnCount: () => number;
};

const makeHarness = (
  transcript: LifecycleTranscript,
  options: { readonly exitOnFirstPrompt?: boolean } = {},
): Effect.Effect<LifecycleHarness, never, TestServices | Scope.Scope> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const replayDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: `t3-kiro-shared-lifecycle-${transcript.scenario}-`,
    });
    const statusPath = path.join(replayDir, "status.json");
    const transcriptPath = path.join(replayDir, "transcript.json");
    const scriptPath = yield* path.fromFileUrl(
      new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
    );
    yield* fileSystem
      .writeFileString(
        transcriptPath,
        JSON.stringify({
          scenario: transcript.scenario,
          mode: "multi-session",
          initialize,
          sessions: transcript.sessions,
        }),
      )
      .pipe(Effect.orDie);

    const instanceId = ProviderInstanceId.make(`kiro-${transcript.scenario}`);
    let spawnCount = 0;
    const adapterOptions: KiroAdapterOptions = {
      instanceId,
      settings: ENABLED_KIRO_SETTINGS,
      environment: {},
      selfInvocation: yield* resolveSelfInvocation(),
      internalSharedConnection: true,
      internalSharedProviderSession: true,
      internalSharedSpawn: (input) => {
        spawnCount += 1;
        return {
          command: process.execPath,
          args: ["--experimental-strip-types", scriptPath],
          cwd: input.cwd,
          env: {
            ...process.env,
            ...(options.exitOnFirstPrompt === true && spawnCount === 1
              ? { T3_ACP_REPLAY_EXIT_ON_PROMPT: "17" }
              : {}),
            T3_ACP_REPLAY_TRANSCRIPT_PATH: transcriptPath,
            T3_ACP_REPLAY_STATUS_PATH: statusPath,
            T3_ACP_REPLAY_WORKSPACE: input.cwd,
          },
        };
      },
    };
    const adapter = yield* makeKiroAdapter(adapterOptions);
    return {
      adapter,
      instanceId,
      replayDir,
      statusPath,
      spawnCount: () => spawnCount,
    };
  }).pipe(Effect.orDie);

const modelSelectionFor = (instanceId: ProviderInstanceId) => ({
  instanceId,
  model: "default",
});

const runtimePolicyFor = (cwd: string) =>
  ({
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd,
  }) as const;

const openSession = (input: {
  readonly adapter: LifecycleHarness;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
}) =>
  input.adapter.adapter.openSession({
    threadId: input.threadId,
    providerSessionId: ProviderSessionId.make(input.providerSessionId),
    modelSelection: modelSelectionFor(input.adapter.instanceId),
    runtimePolicy: runtimePolicyFor(input.adapter.replayDir),
  });

const turnFor = (input: {
  readonly adapter: LifecycleHarness;
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly suffix: string;
  readonly text: string;
  readonly ordinal?: number;
}) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const modelSelection = modelSelectionFor(input.adapter.instanceId);
    const runtimePolicy = runtimePolicyFor(input.adapter.replayDir);
    const ordinal = input.ordinal ?? 1;
    return {
      appThread: {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: input.threadId,
        projectId: ProjectId.make(`project:${input.threadId}`),
        title: "Kiro shared lifecycle",
        providerInstanceId: input.adapter.instanceId,
        modelSelection,
        runtimeMode: runtimePolicy.runtimeMode,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: input.providerThread.id,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: input.threadId,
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
      threadId: input.threadId,
      runId: RunId.make(`run:${input.suffix}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt:${input.suffix}`),
      rootNodeId: NodeId.make(`node:${input.suffix}`),
      providerThread: input.providerThread,
      message: {
        createdBy: "user" as const,
        creationSource: "web" as const,
        messageId: MessageId.make(`message:${input.suffix}`),
        text: input.text,
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    };
  });

type TurnTerminal = Extract<
  ProviderAdapter.ProviderAdapterEvent,
  { readonly type: "turn.terminal" }
>;
interface ObservedSession {
  readonly observed: Ref.Ref<ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>>;
  readonly terminals: Queue.Queue<TurnTerminal>;
  readonly streamFailure: Deferred.Deferred<ProviderAdapter.ProviderAdapterError>;
}

const observeSession = (session: {
  readonly events: Stream.Stream<
    ProviderAdapter.ProviderAdapterEvent,
    ProviderAdapter.ProviderAdapterError
  >;
}): Effect.Effect<ObservedSession, never, Scope.Scope> =>
  Effect.gen(function* () {
    const observed = yield* Ref.make<ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>>([]);
    const terminals = yield* Queue.unbounded<TurnTerminal>();
    const streamFailure = yield* Deferred.make<ProviderAdapter.ProviderAdapterError>();
    yield* session.events.pipe(
      Stream.runForEach((event) =>
        Ref.update(observed, (current) => [...current, event]).pipe(
          Effect.andThen(
            event.type === "turn.terminal"
              ? Queue.offer(terminals, event).pipe(Effect.asVoid)
              : Effect.void,
          ),
        ),
      ),
      Effect.catch((error) => Deferred.succeed(streamFailure, error).pipe(Effect.asVoid)),
      Effect.forkScoped,
    );
    return { observed, terminals, streamFailure };
  });

const awaitTerminalFor = (
  terminals: Queue.Queue<TurnTerminal>,
  providerThreadId: string,
  count = 1,
) =>
  Effect.gen(function* () {
    const matches: TurnTerminal[] = [];
    while (matches.length < count) {
      const terminal = yield* Queue.take(terminals);
      if (terminal.providerThreadId === providerThreadId) matches.push(terminal);
    }
    return matches;
  });

const takeTerminals = (terminals: Queue.Queue<TurnTerminal>, count: number) =>
  Effect.gen(function* () {
    const collected: TurnTerminal[] = [];
    while (collected.length < count) {
      collected.push(yield* Queue.take(terminals));
    }
    return collected;
  });

const assertTranscriptComplete = (harness: LifecycleHarness) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const status = JSON.parse(yield* fileSystem.readFileString(harness.statusPath)) as {
      cursor: number;
      total: number;
      failure?: unknown;
      sessions?: ReadonlyArray<{ sessionId: string; cursor: number; total: number }>;
    };
    assert.equal(status.failure, undefined);
    for (const session of status.sessions ?? []) {
      assert.equal(session.cursor, session.total, `${session.sessionId} replay`);
    }
  });

describe("Kiro shared provider session lifecycle", () => {
  it.effect("unloads one lane, resumes it with session/load, and keeps the process warm", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const alphaSessionId = "sess-kiro-lifecycle-alpha";
        const betaSessionId = "sess-kiro-lifecycle-beta";
        const gammaSessionId = "sess-kiro-lifecycle-gamma";
        const harness = yield* makeHarness({
          scenario: "unload-reopen-warm",
          sessions: [
            {
              sessionId: alphaSessionId,
              entries: [
                ...sessionNew(alphaSessionId, "thread-kiro-lifecycle-alpha"),
                prompt(alphaSessionId),
                update(alphaSessionId, "alpha first reply"),
                promptResult(),
                ...closeSession(alphaSessionId),
                ...loadSession(alphaSessionId, "thread-kiro-lifecycle-alpha"),
                prompt(alphaSessionId),
                update(alphaSessionId, "alpha resumed reply"),
                promptResult(),
                ...closeSession(alphaSessionId),
              ],
            },
            {
              sessionId: betaSessionId,
              entries: [
                ...sessionNew(betaSessionId, "thread-kiro-lifecycle-beta"),
                prompt(betaSessionId),
                update(betaSessionId, "beta first reply"),
                promptResult(),
                prompt(betaSessionId),
                update(betaSessionId, "beta after archive"),
                promptResult(),
                ...closeSession(betaSessionId),
              ],
            },
            {
              sessionId: gammaSessionId,
              entries: [
                ...sessionNew(gammaSessionId, "thread-kiro-lifecycle-gamma"),
                prompt(gammaSessionId),
                update(gammaSessionId, "gamma warm reply"),
                promptResult(),
              ],
            },
          ],
        });
        const threadA = ThreadIdSchema.make("thread-kiro-lifecycle-alpha");
        const threadB = ThreadIdSchema.make("thread-kiro-lifecycle-beta");
        const threadC = ThreadIdSchema.make("thread-kiro-lifecycle-gamma");
        const session = yield* openSession({
          adapter: harness,
          threadId: threadA,
          providerSessionId: "provider-session-kiro-lifecycle",
        });
        const observed = yield* observeSession(session);
        const modelSelection = modelSelectionFor(harness.instanceId);
        const runtimePolicy = runtimePolicyFor(harness.replayDir);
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

        yield* Effect.all(
          [
            session.startTurn(
              yield* turnFor({
                adapter: harness,
                threadId: threadA,
                providerThread: providerThreadA,
                suffix: "alpha-first",
                text: "alpha first",
              }),
            ),
            session.startTurn(
              yield* turnFor({
                adapter: harness,
                threadId: threadB,
                providerThread: providerThreadB,
                suffix: "beta-first",
                text: "beta first",
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );
        const firstTerminals = yield* takeTerminals(observed.terminals, 2);
        assert.equal(
          firstTerminals.find((terminal) => terminal.providerThreadId === providerThreadA.id)
            ?.status,
          "completed",
        );
        assert.equal(
          firstTerminals.find((terminal) => terminal.providerThreadId === providerThreadB.id)
            ?.status,
          "completed",
        );
        assert.equal(harness.spawnCount(), 1);

        yield* session.unloadThread!({ providerThread: providerThreadA, archive: true });
        yield* session.startTurn(
          yield* turnFor({
            adapter: harness,
            threadId: threadB,
            providerThread: providerThreadB,
            suffix: "beta-after-alpha-unload",
            text: "beta after archive",
            ordinal: 2,
          }),
        );
        const betaAfterUnload = (yield* awaitTerminalFor(
          observed.terminals,
          providerThreadB.id,
        ))[0];
        assert.equal(betaAfterUnload?.status, "completed");

        const reopenedA = yield* session.ensureThread({
          threadId: threadA,
          existingProviderThread: providerThreadA,
          modelSelection,
          runtimePolicy,
        });
        assert.equal(reopenedA.id, providerThreadA.id);
        assert.equal(
          reopenedA.nativeThreadRef?.nativeId,
          providerThreadA.nativeThreadRef?.nativeId,
        );
        yield* session.startTurn(
          yield* turnFor({
            adapter: harness,
            threadId: threadA,
            providerThread: reopenedA,
            suffix: "alpha-resumed",
            text: "alpha resumed",
            ordinal: 2,
          }),
        );
        const alphaResumed = (yield* awaitTerminalFor(observed.terminals, providerThreadA.id))[0];
        assert.equal(alphaResumed?.status, "completed");
        assert.include(
          JSON.stringify(
            (yield* Ref.get(observed.observed)).filter(
              (event) => event.type === "turn_item.updated" && event.turnItem.threadId === threadA,
            ),
          ),
          "alpha resumed reply",
        );
        assert.notInclude(
          JSON.stringify(
            (yield* Ref.get(observed.observed)).filter(
              (event) => event.type === "turn_item.updated" && event.turnItem.threadId === threadA,
            ),
          ),
          "beta after archive",
        );

        yield* session.unloadThread!({ providerThread: reopenedA, archive: true });
        yield* session.unloadThread!({ providerThread: providerThreadB, archive: true });
        yield* TestClock.adjust("30 seconds");

        const providerThreadC = yield* session.ensureThread({
          threadId: threadC,
          modelSelection,
          runtimePolicy,
        });
        yield* session.startTurn(
          yield* turnFor({
            adapter: harness,
            threadId: threadC,
            providerThread: providerThreadC,
            suffix: "gamma-warm",
            text: "gamma warm",
          }),
        );
        const gammaTerminal = (yield* awaitTerminalFor(observed.terminals, providerThreadC.id))[0];
        assert.equal(gammaTerminal?.status, "completed");
        assert.equal(harness.spawnCount(), 1);
        yield* assertTranscriptComplete(harness);
      }).pipe(Effect.provide(testLayer)),
    ),
  );

  it.effect("closes the warm process after 60 seconds and opens a fresh one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const alphaSessionId = "sess-kiro-warm-alpha";
        const betaSessionId = "sess-kiro-warm-beta";
        const harness = yield* makeHarness({
          scenario: "warm-expiry",
          sessions: [
            {
              sessionId: alphaSessionId,
              entries: [
                ...sessionNew(alphaSessionId, "thread-kiro-warm-alpha"),
                prompt(alphaSessionId),
                update(alphaSessionId, "alpha warm reply"),
                promptResult(),
                ...closeSession(alphaSessionId),
              ],
            },
            {
              sessionId: betaSessionId,
              entries: [
                ...sessionNew(betaSessionId, "thread-kiro-warm-beta"),
                prompt(betaSessionId),
                update(betaSessionId, "beta warm reply"),
                promptResult(),
                ...closeSession(betaSessionId),
              ],
            },
          ],
        });
        const threadA = ThreadIdSchema.make("thread-kiro-warm-alpha");
        const threadB = ThreadIdSchema.make("thread-kiro-warm-beta");
        const threadC = ThreadIdSchema.make("thread-kiro-warm-gamma");
        const modelSelection = modelSelectionFor(harness.instanceId);
        const runtimePolicy = runtimePolicyFor(harness.replayDir);
        const session = yield* openSession({
          adapter: harness,
          threadId: threadA,
          providerSessionId: "provider-session-kiro-warm",
        });
        const observed = yield* observeSession(session);
        const providerThreadA = yield* session.ensureThread({
          threadId: threadA,
          modelSelection,
          runtimePolicy,
        });
        yield* session.startTurn(
          yield* turnFor({
            adapter: harness,
            threadId: threadA,
            providerThread: providerThreadA,
            suffix: "warm-alpha",
            text: "alpha",
          }),
        );
        yield* awaitTerminalFor(observed.terminals, providerThreadA.id);
        yield* session.unloadThread!({ providerThread: providerThreadA, archive: true });

        yield* TestClock.adjust("59 seconds");
        const providerThreadB = yield* session.ensureThread({
          threadId: threadB,
          modelSelection,
          runtimePolicy,
        });
        yield* session.startTurn(
          yield* turnFor({
            adapter: harness,
            threadId: threadB,
            providerThread: providerThreadB,
            suffix: "warm-beta",
            text: "beta",
          }),
        );
        yield* awaitTerminalFor(observed.terminals, providerThreadB.id);
        assert.equal(harness.spawnCount(), 1);

        yield* session.unloadThread!({ providerThread: providerThreadB, archive: true });
        yield* TestClock.adjust("60 seconds");
        const providerThreadC = yield* session.ensureThread({
          threadId: threadC,
          modelSelection,
          runtimePolicy,
        });
        assert.equal(harness.spawnCount(), 2);
        assert.isDefined(providerThreadC.nativeThreadRef?.nativeId);
      }).pipe(Effect.provide(testLayer)),
    ),
  );

  it.effect("keeps the process warm while another outer session still has a lane", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const alphaSessionId = "sess-kiro-multi-alpha";
        const betaSessionId = "sess-kiro-multi-beta";
        const harness = yield* makeHarness({
          scenario: "multi-outer-session",
          sessions: [
            {
              sessionId: alphaSessionId,
              entries: [
                ...sessionNew(alphaSessionId, "thread-kiro-multi-alpha"),
                prompt(alphaSessionId),
                update(alphaSessionId, "alpha multi reply"),
                promptResult(),
                ...closeSession(alphaSessionId),
              ],
            },
            {
              sessionId: betaSessionId,
              entries: [
                ...sessionNew(betaSessionId, "thread-kiro-multi-beta"),
                prompt(betaSessionId),
                update(betaSessionId, "beta first reply"),
                promptResult(),
                prompt(betaSessionId),
                update(betaSessionId, "beta after warm"),
                promptResult(),
                ...closeSession(betaSessionId),
              ],
            },
          ],
        });
        const threadA = ThreadIdSchema.make("thread-kiro-multi-alpha");
        const threadB = ThreadIdSchema.make("thread-kiro-multi-beta");
        const modelSelection = modelSelectionFor(harness.instanceId);
        const runtimePolicy = runtimePolicyFor(harness.replayDir);
        const alphaSession = yield* openSession({
          adapter: harness,
          threadId: threadA,
          providerSessionId: "provider-session-kiro-multi-alpha",
        });
        const betaSession = yield* openSession({
          adapter: harness,
          threadId: threadB,
          providerSessionId: "provider-session-kiro-multi-beta",
        });
        const alphaObserved = yield* observeSession(alphaSession);
        const betaObserved = yield* observeSession(betaSession);
        const providerThreadA = yield* alphaSession.ensureThread({
          threadId: threadA,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadB = yield* betaSession.ensureThread({
          threadId: threadB,
          modelSelection,
          runtimePolicy,
        });

        yield* alphaSession.startTurn(
          yield* turnFor({
            adapter: harness,
            threadId: threadA,
            providerThread: providerThreadA,
            suffix: "multi-alpha",
            text: "alpha",
          }),
        );
        yield* awaitTerminalFor(alphaObserved.terminals, providerThreadA.id);
        yield* alphaSession.unloadThread!({ providerThread: providerThreadA, archive: true });
        yield* betaSession.startTurn(
          yield* turnFor({
            adapter: harness,
            threadId: threadB,
            providerThread: providerThreadB,
            suffix: "multi-beta-first",
            text: "beta first",
          }),
        );
        yield* awaitTerminalFor(betaObserved.terminals, providerThreadB.id);
        assert.equal(harness.spawnCount(), 1);

        yield* TestClock.adjust("60 seconds");
        assert.isFalse(yield* Deferred.isDone(betaObserved.streamFailure));
        yield* betaSession.startTurn(
          yield* turnFor({
            adapter: harness,
            threadId: threadB,
            providerThread: providerThreadB,
            suffix: "multi-beta-second",
            text: "beta second",
            ordinal: 2,
          }),
        );
        const betaTerminal = (yield* awaitTerminalFor(
          betaObserved.terminals,
          providerThreadB.id,
        ))[0];
        assert.equal(betaTerminal?.status, "completed");
        assert.equal(harness.spawnCount(), 1);
        assert.include(JSON.stringify(yield* Ref.get(betaObserved.observed)), "beta after warm");

        yield* betaSession.unloadThread!({ providerThread: providerThreadB, archive: true });
        yield* assertTranscriptComplete(harness);
      }).pipe(Effect.provide(testLayer)),
    ),
  );

  it.effect("reports a failed resume and never creates a fresh native session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const alphaSessionId = "sess-kiro-load-failure-alpha";
        const betaSessionId = "sess-kiro-load-failure-beta";
        const baitSessionId = "sess-kiro-load-failure-bait";
        const harness = yield* makeHarness({
          scenario: "load-failure",
          sessions: [
            {
              sessionId: alphaSessionId,
              entries: [
                ...sessionNew(alphaSessionId, "thread-kiro-load-failure-alpha"),
                ...closeSession(alphaSessionId),
                outbound("session/load", {
                  sessionId: alphaSessionId,
                  cwd: "<workspace>",
                  mcpServers: "<any>",
                  _meta: kiroShellMeta("thread-kiro-load-failure-alpha"),
                }),
                errorAnswer("session/load", -32000, "native session could not be restored"),
              ],
            },
            {
              sessionId: betaSessionId,
              entries: [
                ...sessionNew(betaSessionId, "thread-kiro-load-failure-beta"),
                prompt(betaSessionId),
                update(betaSessionId, "beta survived"),
                promptResult(),
              ],
            },
            { sessionId: baitSessionId, entries: [] },
          ],
        });
        const threadA = ThreadIdSchema.make("thread-kiro-load-failure-alpha");
        const threadB = ThreadIdSchema.make("thread-kiro-load-failure-beta");
        const modelSelection = modelSelectionFor(harness.instanceId);
        const runtimePolicy = runtimePolicyFor(harness.replayDir);
        const session = yield* openSession({
          adapter: harness,
          threadId: threadA,
          providerSessionId: "provider-session-kiro-load-failure",
        });
        const observed = yield* observeSession(session);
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
        yield* session.unloadThread!({ providerThread: providerThreadA, archive: true });

        const resume = yield* session
          .ensureThread({
            threadId: threadA,
            existingProviderThread: providerThreadA,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(resume));
        const resumeError = Exit.findErrorOption(resume);
        assert.isTrue(Option.isSome(resumeError));
        if (Option.isSome(resumeError)) {
          assert.equal(resumeError.value._tag, "ProviderAdapterOpenSessionError");
        }

        yield* session.startTurn(
          yield* turnFor({
            adapter: harness,
            threadId: threadB,
            providerThread: providerThreadB,
            suffix: "load-failure-beta",
            text: "beta",
          }),
        );
        const betaTerminal = (yield* awaitTerminalFor(observed.terminals, providerThreadB.id))[0];
        assert.equal(betaTerminal?.status, "completed");
        assert.equal(harness.spawnCount(), 1);
        yield* assertTranscriptComplete(harness);
      }).pipe(Effect.provide(testLayer)),
    ),
  );

  it.effect("fails the shared stream once on a crash and starts fresh on the next session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const alphaSessionId = "sess-kiro-crash-alpha";
        const betaSessionId = "sess-kiro-crash-beta";
        const harness = yield* makeHarness(
          {
            scenario: "crash-refresh",
            sessions: [
              {
                sessionId: alphaSessionId,
                entries: [
                  ...sessionNew(alphaSessionId, "thread-kiro-crash-alpha"),
                  prompt(alphaSessionId),
                  update(alphaSessionId, "fresh process reply"),
                  promptResult(),
                ],
              },
              {
                sessionId: betaSessionId,
                entries: sessionNew(betaSessionId, "thread-kiro-crash-beta"),
              },
            ],
          },
          { exitOnFirstPrompt: true },
        );
        const threadA = ThreadIdSchema.make("thread-kiro-crash-alpha");
        const threadB = ThreadIdSchema.make("thread-kiro-crash-beta");
        const modelSelection = modelSelectionFor(harness.instanceId);
        const runtimePolicy = runtimePolicyFor(harness.replayDir);

        const crashScope = yield* Scope.make();
        const session = yield* openSession({
          adapter: harness,
          threadId: threadA,
          providerSessionId: "provider-session-kiro-crash",
        }).pipe(Effect.provideService(Scope.Scope, crashScope));
        const observed = yield* observeSession(session);
        const providerThreadA = yield* session.ensureThread({
          threadId: threadA,
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId: threadB, modelSelection, runtimePolicy });
        const crashedTurn = yield* session
          .startTurn(
            yield* turnFor({
              adapter: harness,
              threadId: threadA,
              providerThread: providerThreadA,
              suffix: "crash-alpha",
              text: "crash",
            }),
          )
          .pipe(Effect.exit, Effect.forkIn(crashScope));
        const failure = yield* Deferred.await(observed.streamFailure);
        yield* Fiber.await(crashedTurn).pipe(Effect.ignore);
        assert.equal(failure._tag, "ProviderAdapterEventStreamError");
        if (failure._tag === "ProviderAdapterEventStreamError") {
          assert.equal(
            (failure.cause as { readonly _tag?: unknown } | undefined)?._tag,
            "AcpProcessExitedError",
          );
          assert.equal((failure.cause as { readonly code?: unknown }).code, 17);
        }
        yield* Scope.close(crashScope, Exit.void).pipe(Effect.exit);

        const freshSession = yield* openSession({
          adapter: harness,
          threadId: threadA,
          providerSessionId: "provider-session-kiro-crash-fresh",
        });
        const freshObserved = yield* observeSession(freshSession);
        const freshThread = yield* freshSession.ensureThread({
          threadId: threadA,
          modelSelection,
          runtimePolicy,
        });
        assert.equal(harness.spawnCount(), 2);
        yield* freshSession.startTurn(
          yield* turnFor({
            adapter: harness,
            threadId: threadA,
            providerThread: freshThread,
            suffix: "crash-fresh",
            text: "fresh",
          }),
        );
        const freshTerminal = (yield* awaitTerminalFor(freshObserved.terminals, freshThread.id))[0];
        assert.equal(freshTerminal?.status, "completed");
        assert.include(
          JSON.stringify(
            (yield* Ref.get(freshObserved.observed)).filter(
              (event) => event.type === "turn_item.updated" && event.turnItem.threadId === threadA,
            ),
          ),
          "fresh process reply",
        );
      }).pipe(Effect.provide(testLayer)),
    ),
  );
});
