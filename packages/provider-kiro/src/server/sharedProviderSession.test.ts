import { assert, it } from "@effect/vitest";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { makeKiroSharedProviderSessionAdapter } from "./sharedProviderSession.ts";

const DRIVER = ProviderDriverKind.make("kiro-shared-unit");
const INSTANCE_ID = ProviderInstanceId.make("kiro-shared-unit");
const NOW = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const selection = (model: string): ModelSelection => ({
  instanceId: INSTANCE_ID,
  model,
});
const driver = DRIVER;
const instanceId = INSTANCE_ID;
const modelSelection = selection("default");
const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "approval-required",
  interactionMode: "default",
  cwd: "/workspace",
});

const providerThread = (
  threadId: ThreadId,
  providerSessionId: ProviderSessionId,
): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make(`provider-thread:${threadId}`),
  driver: DRIVER,
  providerInstanceId: INSTANCE_ID,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: DRIVER,
    strength: "strong",
    nativeId: `native:${threadId}`,
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  contextUsage: null,
  nativeMetadata: null,
  goal: null,
  createdAt: NOW,
  updatedAt: NOW,
});

interface DelegationCall {
  readonly type: "model" | "title";
  readonly threadId: ThreadId | null;
  readonly providerSessionId: ProviderSessionId | null;
  readonly value: string;
}

const makeBase = (supportsDelegation: boolean) => {
  const calls: Array<DelegationCall> = [];
  const probeCalls: Array<{
    readonly threadId: ThreadId | null;
    readonly includeSubagents: boolean | undefined;
  }> = [];
  const base: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId: INSTANCE_ID,
    driver: DRIVER,
    getCapabilities: () => Effect.succeed(AcpProviderCapabilities),
    planSelectionTransition: () => Effect.die("unused"),
    openSession: (input) =>
      Effect.sync(() => {
        const thread = (threadId: ThreadId) => providerThread(threadId, input.providerSessionId);
        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: INSTANCE_ID,
          driver: DRIVER,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver: DRIVER,
            providerInstanceId: INSTANCE_ID,
            status: "ready",
            cwd: input.runtimePolicy.cwd ?? "/workspace",
            model: input.modelSelection.model,
            capabilities: AcpProviderCapabilities,
            createdAt: NOW,
            updatedAt: NOW,
            lastError: null,
          },
          events: Stream.empty,
          hasPendingBackgroundWorkForThread: (thread, options) =>
            Effect.sync(() => {
              probeCalls.push({
                threadId: thread.appThreadId,
                includeSubagents: options?.includeSubagents,
              });
              return options?.includeSubagents === true;
            }),
          ensureThread: (threadInput) => Effect.succeed(thread(threadInput.threadId)),
          resumeThread: (threadInput) =>
            Effect.succeed(
              providerThread(
                threadInput.providerThread.appThreadId ?? ThreadId.make("unused"),
                input.providerSessionId,
              ),
            ),
          startTurn: () => Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: (snapshotInput) =>
            Effect.succeed({
              providerThread: snapshotInput.providerThread,
              messages: [],
              runtimeRequests: [],
            }),
          rollbackThread: (rollbackInput) =>
            Effect.succeed({
              providerThread: rollbackInput.providerThread,
              messages: [],
              runtimeRequests: [],
            }),
          forkThread: (forkInput) => Effect.succeed(thread(forkInput.targetThreadId)),
          ...(supportsDelegation
            ? {
                applyModelSelection: (applyInput) =>
                  Effect.sync(() => {
                    calls.push({
                      type: "model",
                      threadId: applyInput.providerThread.appThreadId,
                      providerSessionId: applyInput.providerThread.providerSessionId,
                      value: applyInput.modelSelection.model,
                    });
                  }),
                applyThreadTitle: (titleInput) =>
                  Effect.sync(() => {
                    calls.push({
                      type: "title",
                      threadId: titleInput.providerThread.appThreadId,
                      providerSessionId: titleInput.providerThread.providerSessionId,
                      value: titleInput.title,
                    });
                  }),
              }
            : {}),
        };
        return runtime;
      }),
  };
  return { base, calls, probeCalls };
};

it.effect(
  "delegates optional methods only after a supporting lane exists",
  (): Effect.Effect<void, ProviderAdapter.ProviderAdapterError, Scope.Scope> =>
    Effect.gen(function* () {
      const { base, calls, probeCalls } = makeBase(true);
      const adapter = yield* makeKiroSharedProviderSessionAdapter({
        base,
        connection: Effect.succeedNone,
        onActive: Effect.void,
        onIdle: Effect.void,
      });
      const threadA = ThreadId.make("thread:shared-unit-a");
      const threadB = ThreadId.make("thread:shared-unit-b");
      const modelA = selection("model-a");
      const modelB = selection("model-b");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: "/workspace",
      });
      const session = yield* adapter.openSession({
        threadId: threadA,
        providerSessionId: ProviderSessionId.make("provider-session:shared-unit"),
        modelSelection: modelA,
        runtimePolicy,
      });

      assert.equal(session.applyModelSelection, undefined);
      assert.equal(session.applyThreadTitle, undefined);

      const providerThreadA = yield* session.ensureThread({
        threadId: threadA,
        modelSelection: modelA,
        runtimePolicy,
      });
      const providerThreadB = yield* session.ensureThread({
        threadId: threadB,
        modelSelection: modelB,
        runtimePolicy,
      });
      assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(providerThreadA));
      assert.isTrue(
        yield* session.hasPendingBackgroundWorkForThread!(providerThreadB, {
          includeSubagents: true,
        }),
      );
      assert.deepEqual(probeCalls, [
        { threadId: threadA, includeSubagents: undefined },
        { threadId: threadB, includeSubagents: true },
      ]);
      const applyModelSelection = session.applyModelSelection;
      const applyThreadTitle = session.applyThreadTitle;
      if (applyModelSelection === undefined || applyThreadTitle === undefined) {
        return yield* Effect.die("Shared lane did not expose its optional delegates.");
      }

      yield* applyModelSelection({
        providerThread: providerThreadB,
        modelSelection: modelB,
      });
      yield* applyThreadTitle({
        providerThread: providerThreadB,
        title: "Beta title",
      });
      yield* applyModelSelection({
        providerThread: providerThreadA,
        modelSelection: modelA,
      });

      assert.deepEqual(
        calls.map(({ type, threadId, value }) => ({ type, threadId, value })),
        [
          { type: "model", threadId: threadB, value: "model-b" },
          { type: "title", threadId: threadB, value: "Beta title" },
          { type: "model", threadId: threadA, value: "model-a" },
        ],
      );
      assert.include(String(calls[0]?.providerSessionId), encodeURIComponent(threadB));
      assert.include(String(calls[1]?.providerSessionId), encodeURIComponent(threadB));
      assert.include(String(calls[2]?.providerSessionId), encodeURIComponent(threadA));
      assert.notEqual(calls[0]?.providerSessionId, calls[2]?.providerSessionId);
    }),
);

it.effect(
  "does not advertise optional methods an inner lane lacks",
  (): Effect.Effect<void, ProviderAdapter.ProviderAdapterError, Scope.Scope> =>
    Effect.gen(function* () {
      const { base } = makeBase(false);
      const adapter = yield* makeKiroSharedProviderSessionAdapter({
        base,
        connection: Effect.succeedNone,
        onActive: Effect.void,
        onIdle: Effect.void,
      });
      const threadId = ThreadId.make("thread:shared-unit-no-delegates");
      const modelSelection = selection("default");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: "/workspace",
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session:shared-unit-no-delegates"),
        modelSelection,
        runtimePolicy,
      });
      yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

      assert.isUndefined(session.applyModelSelection);
      assert.isUndefined(session.applyThreadTitle);
    }),
);

it.effect("attributes startup phases to the lane that reported them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const laneEvents = new Map<ThreadId, Queue.Queue<ProviderAdapter.ProviderAdapterEvent>>();
      const base = {
        driver,
        instanceId,
        getCapabilities: () => Effect.succeed(AcpProviderCapabilities),
        openSession: (input: ProviderAdapter.ProviderAdapterOpenSessionInput) =>
          Effect.gen(function* () {
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            laneEvents.set(input.threadId, events);
            const runtime = {
              events: Stream.fromQueue(events),
              ensureThread: (threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`provider-thread-${threadInput.threadId}`),
                  appThreadId: threadInput.threadId,
                  providerSessionId: input.providerSessionId,
                  nativeThreadRef: {
                    driver,
                    nativeId: `native-${threadInput.threadId}`,
                    strength: "strong",
                  },
                  status: "idle",
                  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
                  updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
                } as unknown as OrchestrationV2ProviderThread),
            } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
            return runtime;
          }),
      } as unknown as ProviderAdapter.ProviderAdapter["Service"];

      const adapter = yield* makeKiroSharedProviderSessionAdapter({
        base,
        connection: Effect.succeedNone,
        onActive: Effect.void,
        onIdle: Effect.void,
      });
      const providerSessionId = ProviderSessionId.make("provider-session");
      const threadA = ThreadId.make("thread-a");
      const threadB = ThreadId.make("thread-b");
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

      const observed = yield* session.events.pipe(Stream.toQueue({ capacity: "unbounded" }));
      const emitPhase = (threadId: ThreadId, phase?: string) => {
        const events = laneEvents.get(threadId);
        if (events === undefined) {
          throw new Error(`Missing lane ${threadId}; lanes: ${[...laneEvents.keys()].join(", ")}`);
        }
        const {
          startupPhase: _startupPhase,
          startupPhaseThreadId: _startupPhaseThreadId,
          ...stable
        } = session.providerSession;
        const providerSession: OrchestrationV2ProviderSession = {
          ...stable,
          updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:01Z"),
          ...(phase === undefined ? {} : { startupPhase: phase }),
        };
        return Queue.offer(events, {
          type: "provider_session.updated",
          driver,
          providerSession,
        }).pipe(Effect.asVoid);
      };
      const takeProviderSession = () =>
        Queue.take(observed).pipe(
          Effect.map((event) => {
            assert.equal(event.type, "provider_session.updated");
            return event.type === "provider_session.updated"
              ? event.providerSession
              : session.providerSession;
          }),
        );
      const emitStatuses = (
        threadId: ThreadId,
        statuses: ReadonlyArray<{ readonly key: string; readonly text: string }>,
      ) => {
        const events = laneEvents.get(threadId);
        if (events === undefined) {
          throw new Error(`Missing lane ${threadId}; lanes: ${[...laneEvents.keys()].join(", ")}`);
        }
        const {
          extensionStatuses: _extensionStatuses,
          startupPhase: _startupPhase,
          startupPhaseThreadId: _startupPhaseThreadId,
          ...stable
        } = session.providerSession;
        return Queue.offer(events, {
          type: "provider_session.updated",
          driver,
          providerSession: {
            ...stable,
            extensionStatuses: statuses,
            updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:01Z"),
          },
        }).pipe(Effect.asVoid);
      };

      yield* emitPhase(threadA, "mcp");
      const alphaPhase = yield* takeProviderSession();
      assert.equal(alphaPhase.startupPhase, "mcp");
      assert.equal(alphaPhase.startupPhaseThreadId, threadA);

      yield* emitPhase(threadB);
      yield* emitPhase(threadB, "launch");
      const betaPhase = yield* takeProviderSession();
      assert.equal(betaPhase.startupPhase, "launch");
      assert.equal(betaPhase.startupPhaseThreadId, threadB);

      yield* emitPhase(threadA);
      yield* emitPhase(threadB);
      const cleared = yield* takeProviderSession();
      assert.isUndefined(cleared.startupPhase);
      assert.isUndefined(cleared.startupPhaseThreadId);

      yield* emitStatuses(threadA, [{ key: "mcp", text: "alpha MCP" }]);
      const alphaStatuses = yield* takeProviderSession();
      assert.deepEqual(alphaStatuses.extensionStatuses, [
        { key: `${threadA}:mcp`, text: "alpha MCP", threadId: threadA },
      ]);

      yield* emitStatuses(threadB, [{ key: "mcp", text: "beta MCP" }]);
      const bothStatuses = yield* takeProviderSession();
      assert.lengthOf(bothStatuses.extensionStatuses ?? [], 2);

      const unloadThread = session.unloadThread;
      if (unloadThread === undefined) {
        return yield* Effect.die("Shared session did not expose unloadThread.");
      }
      yield* unloadThread({ providerThread: providerThreadA });
      const afterUnload = yield* takeProviderSession();
      assert.deepEqual(afterUnload.extensionStatuses, [
        { key: `${threadB}:mcp`, text: "beta MCP", threadId: threadB },
      ]);

      assert.equal(session.providerSession.cwd, "/workspace");
      assert.equal(session.providerSession.model, "default");
      assert.isUndefined(session.providerSession.startupPhase);
      assert.isUndefined(session.providerSession.startupPhaseThreadId);
      assert.deepEqual(session.providerSession.extensionStatuses, [
        { key: `${threadB}:mcp`, text: "beta MCP", threadId: threadB },
      ]);
      assert.equal(providerThreadA.appThreadId, threadA);
      assert.equal(providerThreadB.appThreadId, threadB);
    }),
  ),
);

it.effect(
  "treats a restart-requested interrupt for a thread with no lane as already stopped",
  (): Effect.Effect<void, ProviderAdapter.ProviderAdapterError, Scope.Scope> =>
    Effect.gen(function* () {
      const { base: innerBase } = makeBase(false);
      const interrupted: Array<ThreadId | null> = [];
      const base: ProviderAdapter.ProviderAdapter["Service"] = {
        ...innerBase,
        openSession: (input) =>
          innerBase.openSession(input).pipe(
            Effect.map((runtime) => ({
              ...runtime,
              interruptTurn: (interruptInput) =>
                Effect.sync(() => {
                  interrupted.push(interruptInput.providerThread.appThreadId);
                }),
            })),
          ),
      };
      const adapter = yield* makeKiroSharedProviderSessionAdapter({
        base,
        connection: Effect.succeedNone,
        onActive: Effect.void,
        onIdle: Effect.void,
      });
      const liveThread = ThreadId.make("thread:shared-unit-live");
      const orphanThread = ThreadId.make("thread:shared-unit-orphan");
      const providerSessionId = ProviderSessionId.make("provider-session:shared-unit-orphan");
      const session = yield* adapter.openSession({
        threadId: liveThread,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* session.ensureThread({ threadId: liveThread, modelSelection, runtimePolicy });

      // A run that died before Kiro assigned a native session leaves a pending thread
      // the reopened shared session never saw.
      const pending: OrchestrationV2ProviderThread = {
        ...providerThread(orphanThread, providerSessionId),
        id: ProviderThreadId.make(`provider-thread:pending:${orphanThread}`),
        nativeThreadRef: null,
      };
      const providerTurnId = ProviderTurnId.make("provider-turn:orphan");

      yield* session.interruptTurn({
        providerThread: pending,
        providerTurnId,
        requestRuntimeRestart: true,
      });
      assert.deepEqual(interrupted, []);

      const steer = yield* Effect.result(
        session.interruptTurn({ providerThread: pending, providerTurnId }),
      );
      assert.equal(steer._tag, "Failure");
      if (steer._tag === "Failure")
        assert.equal(steer.failure._tag, "ProviderAdapterProtocolError");
    }),
);
