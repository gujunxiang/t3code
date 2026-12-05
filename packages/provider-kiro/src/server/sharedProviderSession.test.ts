import { assert, it } from "@effect/vitest";
import {
  type ModelSelection,
  type OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import { AcpProviderCapabilitiesV2 } from "@t3tools/provider-acp/server/adapter";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
  const base: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId: INSTANCE_ID,
    driver: DRIVER,
    getCapabilities: () => Effect.succeed(AcpProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.die("unused"),
    openSession: (input) =>
      Effect.sync(() => {
        const thread = (threadId: ThreadId) => providerThread(threadId, input.providerSessionId);
        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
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
            capabilities: AcpProviderCapabilitiesV2,
            createdAt: NOW,
            updatedAt: NOW,
            lastError: null,
          },
          events: Stream.empty,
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
  return { base, calls };
};

it.effect(
  "delegates optional methods only after a supporting lane exists",
  (): Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error, Scope.Scope> =>
    Effect.gen(function* () {
      const { base, calls } = makeBase(true);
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
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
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
  (): Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error, Scope.Scope> =>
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
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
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
