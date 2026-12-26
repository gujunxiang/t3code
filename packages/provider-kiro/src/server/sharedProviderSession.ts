import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import { type ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  ProviderSessionId,
  type ProviderThreadId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as AcpConnection from "@t3tools/provider-acp/server/AcpConnection";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  kiroShellEnvironmentSessionMeta,
  kiroSupportsShellEnvironment,
  mergeKiroSessionMeta,
} from "./sessionMeta.ts";

interface SharedLane {
  readonly appThreadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly connection: AcpConnection.AcpConnection["Service"] | undefined;
  readonly scope: Scope.Closeable;
  readonly configuration: Ref.Ref<SharedLaneConfiguration>;
}

interface SharedLaneConfiguration {
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
}

interface LaneSeed {
  readonly appThreadId: ThreadId;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  readonly initialNativeThreadId?: string;
  readonly initialProviderItemIdentityVersion?: 2;
}

interface LaneLookup {
  readonly lane: SharedLane;
  readonly created: boolean;
}

function sharedCapabilities(
  capabilities: OrchestrationV2ProviderCapabilities,
): OrchestrationV2ProviderCapabilities {
  return {
    ...capabilities,
    sessions: {
      ...capabilities.sessions,
      supportsMultipleProviderThreadsPerSession: true,
      // Each lane owns an ACP session and reconfigures it on its next turn, so the outer session
      // must stay attached when one thread changes its runtime mode.
      supportsRuntimeModeSwitchInSession: true,
    },
  };
}

function laneProviderSessionId(
  providerSessionId: ProviderSessionId,
  appThreadId: ThreadId,
): ProviderSessionId {
  return ProviderSessionId.make(`${providerSessionId}:thread:${encodeURIComponent(appThreadId)}`);
}

function rewriteProviderThread(
  providerThread: OrchestrationV2ProviderThread,
  providerSessionId: ProviderSessionId,
): OrchestrationV2ProviderThread {
  return { ...providerThread, providerSessionId };
}

function rewriteRuntimeRequest(
  runtimeRequest: OrchestrationV2RuntimeRequest,
  providerSessionId: ProviderSessionId,
): OrchestrationV2RuntimeRequest {
  if (runtimeRequest.responseCapability.type !== "live") return runtimeRequest;
  return {
    ...runtimeRequest,
    responseCapability: {
      ...runtimeRequest.responseCapability,
      providerSessionId,
    },
  };
}

function rewriteError(
  error: ProviderAdapter.ProviderAdapterError,
  providerSessionId: ProviderSessionId,
): ProviderAdapter.ProviderAdapterError {
  switch (error._tag) {
    case "ProviderAdapterEventStreamError":
      return new ProviderAdapter.ProviderAdapterEventStreamError({
        ...error,
        providerSessionId,
      });
    case "ProviderAdapterOpenSessionError":
      return new ProviderAdapter.ProviderAdapterOpenSessionError({
        ...error,
        providerSessionId,
      });
    case "ProviderAdapterResumeThreadError":
      return new ProviderAdapter.ProviderAdapterResumeThreadError({
        ...error,
        providerSessionId,
      });
    default:
      return error;
  }
}

function forkFromTurnMeta(input: {
  readonly driver: ProviderDriverKind;
  readonly forkInput: ProviderAdapter.ProviderAdapterForkThreadInput;
}): NonNullable<EffectAcpSchema.ForkSessionRequest["_meta"]> | undefined | null {
  const { forkInput } = input;
  if (forkInput.providerTurnId === undefined) return undefined;
  const turns = (forkInput.sourceProviderTurns ?? []).filter(
    (turn) => turn.providerThreadId === forkInput.sourceProviderThread.id,
  );
  const target = turns.find((turn) => turn.id === forkInput.providerTurnId);
  if (target === undefined) return null;
  if (turns.every((turn) => turn.ordinal <= target.ordinal)) return undefined;
  const ref = target.nativeTurnRef;
  if (
    ref === null ||
    ref.driver !== input.driver ||
    ref.strength !== "strong" ||
    ref.nativeId === null
  ) {
    return null;
  }
  return { kiro: { messageId: ref.nativeId } };
}

export const makeKiroSharedProviderSessionAdapter = Effect.fn(
  "KiroSharedProviderSession.makeAdapter",
)(function* (input: {
  readonly base: ProviderAdapter.ProviderAdapter["Service"];
  readonly connection: Effect.Effect<Option.Option<AcpConnection.AcpConnection["Service"]>>;
  readonly onActive: Effect.Effect<void>;
  readonly onIdle: Effect.Effect<void>;
}) {
  const { base, connection, onActive, onIdle } = input;
  const driver = base.driver;
  const providerInstanceId = base.instanceId;
  const baseCapabilities = yield* base.getCapabilities().pipe(Effect.orDie);
  const capabilities = sharedCapabilities(baseCapabilities);

  return {
    ...base,
    getCapabilities: () => base.getCapabilities().pipe(Effect.map(sharedCapabilities)),
    openSession: Effect.fn("KiroSharedProviderSession.openSession")(function* (
      sessionInput: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) {
      const sessionScope = yield* Effect.scope;
      const providerSessionId = sessionInput.providerSessionId;
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterEvent,
        ProviderAdapter.ProviderAdapterError
      >();
      const lanes = yield* Ref.make<ReadonlyMap<ThreadId, SharedLane>>(new Map());
      const lanesByProviderThread = yield* Ref.make<ReadonlyMap<ProviderThreadId, SharedLane>>(
        new Map(),
      );
      const runtimeRequestLanes = yield* Ref.make<ReadonlyMap<string, SharedLane>>(new Map());
      const extensionStatusesByLane = yield* Ref.make<
        ReadonlyMap<ThreadId, NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]>>
      >(new Map());
      const watchedConnections = yield* Ref.make<
        ReadonlyArray<AcpConnection.AcpConnection["Service"]>
      >([]);
      const terminationFailed = yield* Ref.make(false);
      const laneCreation = yield* Semaphore.make(1);
      let exposesApplyModelSelection = false;
      let exposesApplyThreadTitle = false;
      const createdAt = yield* DateTime.now;
      let providerSession: OrchestrationV2ProviderSession = {
        id: providerSessionId,
        driver,
        providerInstanceId,
        status: "ready",
        cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
        model: sessionInput.modelSelection.model,
        capabilities,
        createdAt,
        updatedAt: createdAt,
        lastError: null,
      };

      const registerProviderThread = (lane: SharedLane, threadId: ProviderThreadId) =>
        Ref.update(lanesByProviderThread, (current) => new Map(current).set(threadId, lane));

      const aggregateExtensionStatuses = () =>
        Ref.get(extensionStatusesByLane).pipe(
          Effect.map((current) =>
            [...current]
              .flatMap(([threadId, statuses]) =>
                statuses.map((status) => ({
                  ...status,
                  key: `${threadId}:${status.key}`.slice(0, 256),
                })),
              )
              .slice(0, 32),
          ),
        );

      const rememberRuntimeRequests = (
        lane: SharedLane,
        requests: ReadonlyArray<OrchestrationV2RuntimeRequest>,
      ) =>
        Ref.update(runtimeRequestLanes, (current) => {
          const updated = new Map(current);
          for (const request of requests) {
            if (request.status === "pending") {
              updated.set(String(request.id), lane);
            } else {
              updated.delete(String(request.id));
            }
          }
          return updated;
        });

      const translateEvent = (
        lane: SharedLane,
        event: ProviderAdapter.ProviderAdapterEvent,
      ): Effect.Effect<Option.Option<ProviderAdapter.ProviderAdapterEvent>> => {
        switch (event.type) {
          case "provider_session.updated": {
            const phase = event.providerSession.startupPhase;
            const laneStatuses = (event.providerSession.extensionStatuses ?? []).map((status) => ({
              ...status,
              threadId: lane.appThreadId,
            }));
            return Effect.gen(function* () {
              const phaseChanged =
                phase === undefined
                  ? providerSession.startupPhaseThreadId === lane.appThreadId
                  : !(
                      providerSession.startupPhase === phase &&
                      providerSession.startupPhaseThreadId === lane.appThreadId
                    );
              yield* Ref.update(extensionStatusesByLane, (current) => {
                const updated = new Map(current);
                if (laneStatuses.length === 0) {
                  updated.delete(lane.appThreadId);
                } else {
                  updated.set(lane.appThreadId, laneStatuses);
                }
                return updated;
              });
              const statuses = yield* aggregateExtensionStatuses();
              if (
                !phaseChanged &&
                Equal.equals(providerSession.extensionStatuses ?? [], statuses)
              ) {
                return Option.none();
              }
              const updatedAt = yield* DateTime.now;
              const {
                startupPhase: _startupPhase,
                startupPhaseThreadId: _startupPhaseThreadId,
                ...stable
              } = providerSession;
              providerSession = {
                ...stable,
                extensionStatuses: statuses,
                ...(phase === undefined
                  ? {}
                  : { startupPhase: phase, startupPhaseThreadId: lane.appThreadId }),
                updatedAt,
              };
              return Option.some({
                type: "provider_session.updated",
                driver,
                providerSession,
              });
            });
          }
          case "provider_thread.updated": {
            const providerThread = rewriteProviderThread(event.providerThread, providerSessionId);
            return registerProviderThread(lane, providerThread.id).pipe(
              Effect.as(Option.some({ ...event, providerThread })),
            );
          }
          case "runtime_request.updated":
            return rememberRuntimeRequests(lane, [event.runtimeRequest]).pipe(
              Effect.as(
                Option.some({
                  ...event,
                  runtimeRequest: rewriteRuntimeRequest(event.runtimeRequest, providerSessionId),
                }),
              ),
            );
          default:
            return Effect.succeedSome(event);
        }
      };

      const startLanePump = (lane: SharedLane, scope: Scope.Scope) =>
        lane.runtime.events.pipe(
          Stream.runForEach((event) =>
            translateEvent(lane, event).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.void,
                  onSome: (translated) => Queue.offer(events, translated).pipe(Effect.asVoid),
                }),
              ),
            ),
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Queue.fail(
                  events,
                  Option.match(Cause.findErrorOption(cause), {
                    onNone: () =>
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver,
                        providerSessionId,
                        cause: Cause.squash(cause),
                      }),
                    onSome: (error) => rewriteError(error, providerSessionId),
                  }),
                ).pipe(Effect.asVoid),
          ),
          Effect.forkIn(scope),
          Effect.asVoid,
        );

      const failSharedConnection = Effect.fn("KiroSharedProviderSession.failSharedConnection")(
        function* (
          failedConnection: AcpConnection.AcpConnection["Service"],
          error: EffectAcpErrors.AcpError,
        ) {
          const attached = [...(yield* Ref.get(lanes)).values()].some(
            (lane) => lane.connection === failedConnection,
          );
          if (!attached) return;
          const first = yield* Ref.modify(terminationFailed, (failed) =>
            failed ? ([false, true] as const) : ([true, true] as const),
          );
          if (!first) return;
          yield* Queue.fail(
            events,
            new ProviderAdapter.ProviderAdapterEventStreamError({
              driver,
              providerSessionId,
              cause: error,
            }),
          );
        },
      );

      const watchConnection = (
        watched: AcpConnection.AcpConnection["Service"],
      ): Effect.Effect<void> =>
        Ref.modify(watchedConnections, (current) =>
          current.includes(watched)
            ? ([false, current] as const)
            : ([true, [...current, watched]] as const),
        ).pipe(
          Effect.flatMap((started) =>
            started
              ? watched.termination.pipe(
                  Effect.flatMap((error) => failSharedConnection(watched, error)),
                  Effect.ensuring(
                    Ref.update(watchedConnections, (current) =>
                      current.filter((candidate) => candidate !== watched),
                    ),
                  ),
                  Effect.forkIn(sessionScope),
                  Effect.asVoid,
                )
              : Effect.void,
          ),
        );

      const createLane = Effect.fn("KiroSharedProviderSession.createLane")(function* (
        seed: LaneSeed,
      ) {
        const laneScope = yield* Scope.make();
        yield* Scope.addFinalizer(
          sessionScope,
          Scope.close(laneScope, Exit.void).pipe(Effect.ignore),
        );
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* onActive;
            yield* Scope.addFinalizer(laneScope, onIdle);
          }),
        );
        const laneProviderId = laneProviderSessionId(providerSessionId, seed.appThreadId);
        const runtime = yield* base
          .openSession({
            threadId: seed.appThreadId,
            providerSessionId: laneProviderId,
            modelSelection: seed.modelSelection,
            runtimePolicy: seed.runtimePolicy,
            ...(seed.initialNativeThreadId === undefined
              ? {}
              : {
                  initialNativeThreadId: seed.initialNativeThreadId,
                  requireExistingSession: true,
                }),
            ...(seed.initialProviderItemIdentityVersion === undefined
              ? {}
              : {
                  initialProviderItemIdentityVersion: seed.initialProviderItemIdentityVersion,
                }),
          })
          .pipe(
            Effect.provideService(Scope.Scope, laneScope),
            Effect.mapError((error) => rewriteError(error, providerSessionId)),
            Effect.onError(() => Scope.close(laneScope, Exit.void).pipe(Effect.ignore)),
          );
        const laneConnection = yield* connection.pipe(Effect.map(Option.getOrUndefined));
        const lane: SharedLane = {
          appThreadId: seed.appThreadId,
          providerSessionId: laneProviderId,
          runtime,
          connection: laneConnection,
          scope: laneScope,
          configuration: yield* Ref.make({
            modelSelection: seed.modelSelection,
            runtimePolicy: seed.runtimePolicy,
          }),
        };
        if (runtime.applyModelSelection !== undefined) exposesApplyModelSelection = true;
        if (runtime.applyThreadTitle !== undefined) exposesApplyThreadTitle = true;
        yield* Ref.update(lanes, (current) => new Map(current).set(seed.appThreadId, lane));
        yield* startLanePump(lane, laneScope);
        if (laneConnection !== undefined) {
          yield* watchConnection(laneConnection);
        }
        return lane;
      });

      const ensureLane = (
        seed: LaneSeed,
      ): Effect.Effect<LaneLookup, ProviderAdapter.ProviderAdapterError> =>
        laneCreation.withPermit(
          Effect.gen(function* () {
            const existing = (yield* Ref.get(lanes)).get(seed.appThreadId);
            if (existing !== undefined) return { lane: existing, created: false };
            return { lane: yield* createLane(seed), created: true };
          }),
        );

      const findLaneByAppThread = (threadId: ThreadId) =>
        Ref.get(lanes).pipe(Effect.map((current) => current.get(threadId)));

      const findLaneByProviderThread = Effect.fn(
        "KiroSharedProviderSession.findLaneByProviderThread",
      )(function* (providerThread: OrchestrationV2ProviderThread) {
        const byProviderThread = (yield* Ref.get(lanesByProviderThread)).get(providerThread.id);
        if (byProviderThread !== undefined) return byProviderThread;
        if (providerThread.appThreadId === null) return undefined;
        return yield* findLaneByAppThread(providerThread.appThreadId);
      });

      const laneSeedForProviderThread = (input: {
        readonly providerThread: OrchestrationV2ProviderThread;
        readonly modelSelection?: ModelSelection;
        readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
        readonly initialNativeThreadId?: string;
      }): LaneSeed | undefined => {
        const appThreadId = input.providerThread.appThreadId;
        if (appThreadId === null) return undefined;
        return {
          appThreadId,
          modelSelection: input.modelSelection ?? sessionInput.modelSelection,
          runtimePolicy: input.runtimePolicy ?? sessionInput.runtimePolicy,
          ...(input.initialNativeThreadId === undefined
            ? {}
            : { initialNativeThreadId: input.initialNativeThreadId }),
        };
      };

      const laneForProviderThread = Effect.fn("KiroSharedProviderSession.laneForProviderThread")(
        function* (input: {
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly modelSelection?: ModelSelection;
          readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
          readonly initialNativeThreadId?: string;
        }) {
          const existing = yield* findLaneByProviderThread(input.providerThread);
          if (existing !== undefined) return { lane: existing, created: false };
          const seed = laneSeedForProviderThread(input);
          if (seed === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Provider thread ${input.providerThread.id} has no app thread`,
            });
          }
          return yield* ensureLane(seed);
        },
      );

      const providerThreadForLane = (
        providerThread: OrchestrationV2ProviderThread,
        lane: SharedLane,
      ) => ({
        ...providerThread,
        providerSessionId: lane.providerSessionId,
      });

      const requireLaneByProviderThread = (providerThread: OrchestrationV2ProviderThread) =>
        findLaneByProviderThread(providerThread).pipe(
          Effect.filterOrFail(
            (lane): lane is SharedLane => lane !== undefined,
            () =>
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `No Kiro lane owns provider thread ${providerThread.id}`,
              }),
          ),
        );

      const clearLaneProviderSessionState = Effect.fn(
        "KiroSharedProviderSession.clearLaneProviderSessionState",
      )(function* (lane: SharedLane) {
        const removedStatuses = yield* Ref.modify(extensionStatusesByLane, (current) => {
          if (!current.has(lane.appThreadId)) return [false, current] as const;
          const updated = new Map(current);
          updated.delete(lane.appThreadId);
          return [true, updated] as const;
        });
        const clearPhase = providerSession.startupPhaseThreadId === lane.appThreadId;
        if (!removedStatuses && !clearPhase) return;

        const { startupPhase, startupPhaseThreadId, ...stable } = providerSession;
        const updatedAt = yield* DateTime.now;
        providerSession = {
          ...stable,
          extensionStatuses: yield* aggregateExtensionStatuses(),
          ...(clearPhase || startupPhaseThreadId === undefined ? {} : { startupPhaseThreadId }),
          ...(clearPhase || startupPhase === undefined ? {} : { startupPhase }),
          updatedAt,
        };
        yield* Queue.offer(events, {
          type: "provider_session.updated",
          driver,
          providerSession,
        });
      });

      const updateLaneConfiguration = (
        lane: SharedLane,
        update: {
          readonly modelSelection?: ModelSelection;
          readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
        },
      ) =>
        Ref.update(lane.configuration, (current) => ({
          modelSelection: update.modelSelection ?? current.modelSelection,
          runtimePolicy: update.runtimePolicy ?? current.runtimePolicy,
        }));

      const applyModelSelectionToLane = Effect.fn("KiroSharedProviderSession.applyModelSelection")(
        function* (input: {
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly modelSelection: ModelSelection;
        }) {
          const lane = yield* requireLaneByProviderThread(input.providerThread);
          const applyModelSelection = lane.runtime.applyModelSelection;
          if (applyModelSelection === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Kiro lane ${lane.providerSessionId} cannot apply a model selection.`,
            });
          }
          yield* applyModelSelection({
            providerThread: providerThreadForLane(input.providerThread, lane),
            modelSelection: input.modelSelection,
          });
          yield* updateLaneConfiguration(lane, { modelSelection: input.modelSelection });
        },
      );

      const applyThreadTitleToLane = Effect.fn("KiroSharedProviderSession.applyThreadTitle")(
        function* (input: {
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly title: string;
        }) {
          const lane = yield* requireLaneByProviderThread(input.providerThread);
          const applyThreadTitle = lane.runtime.applyThreadTitle;
          if (applyThreadTitle === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Kiro lane ${lane.providerSessionId} cannot apply a thread title.`,
            });
          }
          yield* applyThreadTitle({
            providerThread: providerThreadForLane(input.providerThread, lane),
            title: input.title,
          });
        },
      );

      const sharedThread = (
        providerThread: OrchestrationV2ProviderThread,
        preserveId?: ProviderThreadId,
      ) => ({
        ...rewriteProviderThread(providerThread, providerSessionId),
        ...(preserveId === undefined ? {} : { id: preserveId }),
      });

      const sessionRuntime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: providerInstanceId,
        driver,
        providerSessionId,
        get providerSession() {
          return providerSession;
        },
        canResumeAfterRestart: baseCapabilities.threads.canReadThreadSnapshot,
        events: Stream.fromQueue(events),
        hasPendingBackgroundWork: Effect.gen(function* () {
          const current = yield* Ref.get(lanes);
          for (const lane of current.values()) {
            if (lane.runtime.hasPendingBackgroundWork === undefined) continue;
            const pending = yield* lane.runtime.hasPendingBackgroundWork.pipe(
              Effect.catchCause(() => Effect.succeed(false)),
            );
            if (pending) return true;
          }
          return false;
        }),
        hasPendingBackgroundWorkForThread: (providerThread, options) =>
          findLaneByProviderThread(providerThread).pipe(
            Effect.flatMap((lane) =>
              lane?.runtime.hasPendingBackgroundWorkForThread === undefined
                ? Effect.succeed(false)
                : lane.runtime.hasPendingBackgroundWorkForThread(providerThread, options),
            ),
          ),
        ensureThread: Effect.fn("KiroSharedProviderSession.ensureThread")(function* (
          threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput,
        ) {
          const initialNativeThreadId =
            threadInput.forceNewNativeThread === true
              ? undefined
              : (threadInput.existingProviderThread?.nativeThreadRef?.nativeId ??
                (threadInput.threadId === sessionInput.threadId
                  ? sessionInput.initialNativeThreadId
                  : undefined));
          const lookup = yield* ensureLane({
            appThreadId: threadInput.threadId,
            modelSelection: threadInput.modelSelection,
            runtimePolicy: threadInput.runtimePolicy,
            ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
            ...(threadInput.threadId === sessionInput.threadId &&
            sessionInput.initialProviderItemIdentityVersion !== undefined
              ? {
                  initialProviderItemIdentityVersion:
                    sessionInput.initialProviderItemIdentityVersion,
                }
              : {}),
          });
          const forceNewNativeThread = threadInput.forceNewNativeThread === true && !lookup.created;
          const providerThread = yield* lookup.lane.runtime
            .ensureThread({
              ...threadInput,
              ...(threadInput.existingProviderThread === undefined
                ? {}
                : {
                    existingProviderThread: providerThreadForLane(
                      threadInput.existingProviderThread,
                      lookup.lane,
                    ),
                  }),
              ...(threadInput.providerSessionId === undefined
                ? {}
                : { providerSessionId: lookup.lane.providerSessionId }),
              forceNewNativeThread,
            })
            .pipe(Effect.mapError((error) => rewriteError(error, providerSessionId)));
          const rewritten = sharedThread(providerThread, threadInput.existingProviderThread?.id);
          yield* registerProviderThread(lookup.lane, rewritten.id);
          return rewritten;
        }),
        resumeThread: Effect.fn("KiroSharedProviderSession.resumeThread")(function* (threadInput: {
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly threadId?: ThreadId;
          readonly modelSelection?: ModelSelection;
          readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
          readonly importedNativeSession?: boolean;
        }) {
          const appThreadId =
            threadInput.threadId ?? threadInput.providerThread.appThreadId ?? undefined;
          if (appThreadId === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Provider thread ${threadInput.providerThread.id} has no app thread`,
            });
          }
          const lookup = yield* ensureLane({
            appThreadId,
            modelSelection: threadInput.modelSelection ?? sessionInput.modelSelection,
            runtimePolicy: threadInput.runtimePolicy ?? sessionInput.runtimePolicy,
            ...(threadInput.providerThread.nativeThreadRef?.nativeId === null ||
            threadInput.providerThread.nativeThreadRef?.nativeId === undefined
              ? {}
              : {
                  initialNativeThreadId: threadInput.providerThread.nativeThreadRef.nativeId,
                }),
          });
          const providerThread = yield* lookup.lane.runtime
            .resumeThread({
              ...threadInput,
              providerThread: providerThreadForLane(threadInput.providerThread, lookup.lane),
            })
            .pipe(Effect.mapError((error) => rewriteError(error, providerSessionId)));
          const rewritten = sharedThread(providerThread);
          yield* registerProviderThread(lookup.lane, rewritten.id);
          return rewritten;
        }),
        startTurn: Effect.fn("KiroSharedProviderSession.startTurn")(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        ) {
          const lookup = yield* laneForProviderThread({
            providerThread: turnInput.providerThread,
            modelSelection: turnInput.modelSelection,
            runtimePolicy: turnInput.runtimePolicy,
            ...(turnInput.providerThread.nativeThreadRef?.nativeId === null ||
            turnInput.providerThread.nativeThreadRef?.nativeId === undefined
              ? {}
              : {
                  initialNativeThreadId: turnInput.providerThread.nativeThreadRef.nativeId,
                }),
          });
          yield* lookup.lane.runtime
            .startTurn({
              ...turnInput,
              providerThread: providerThreadForLane(turnInput.providerThread, lookup.lane),
            })
            .pipe(Effect.mapError((error) => rewriteError(error, providerSessionId)));
          yield* updateLaneConfiguration(lookup.lane, {
            modelSelection: turnInput.modelSelection,
            runtimePolicy: turnInput.runtimePolicy,
          });
        }),
        compactThread: Effect.fn("KiroSharedProviderSession.compactThread")(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        ) {
          const lookup = yield* laneForProviderThread({
            providerThread: turnInput.providerThread,
            modelSelection: turnInput.modelSelection,
            runtimePolicy: turnInput.runtimePolicy,
          });
          const compactThread = lookup.lane.runtime.compactThread;
          if (compactThread === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "The Kiro lane does not support compaction.",
            });
          }
          yield* compactThread({
            ...turnInput,
            providerThread: providerThreadForLane(turnInput.providerThread, lookup.lane),
          }).pipe(Effect.mapError((error) => rewriteError(error, providerSessionId)));
        }),
        steerTurn: Effect.fn("KiroSharedProviderSession.steerTurn")(function* (steerInput) {
          const lane = yield* findLaneByProviderThread(steerInput.providerThread);
          if (lane === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `No Kiro lane owns provider thread ${steerInput.providerThread.id}`,
            });
          }
          yield* lane.runtime.steerTurn({
            ...steerInput,
            providerThread: providerThreadForLane(steerInput.providerThread, lane),
          });
        }),
        interruptTurn: Effect.fn("KiroSharedProviderSession.interruptTurn")(
          function* (interruptInput) {
            const lane = yield* findLaneByProviderThread(interruptInput.providerThread);
            // Recovery of an abandoned turn can reach a reopened session that never loaded this
            // thread, so no lane means no live turn to stop. Without the restart request, an
            // interrupt for an unowned thread is still a routing bug.
            if (lane === undefined && interruptInput.requestRuntimeRestart === true) return;
            if (lane === undefined) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `No Kiro lane owns provider thread ${interruptInput.providerThread.id}`,
              });
            }
            yield* lane.runtime.interruptTurn({
              ...interruptInput,
              providerThread: providerThreadForLane(interruptInput.providerThread, lane),
            });
          },
        ),
        unloadThread: Effect.fn("KiroSharedProviderSession.unloadThread")(function* (input) {
          yield* laneCreation.withPermit(
            Effect.gen(function* () {
              const lane = yield* findLaneByProviderThread(input.providerThread);
              if (lane === undefined || (yield* Ref.get(lanes)).get(lane.appThreadId) !== lane) {
                return;
              }
              yield* Ref.update(lanes, (current) => {
                const updated = new Map(current);
                updated.delete(lane.appThreadId);
                return updated;
              });
              yield* Ref.update(lanesByProviderThread, (current) => {
                const updated = new Map(current);
                for (const [providerThreadId, candidate] of updated) {
                  if (candidate === lane) updated.delete(providerThreadId);
                }
                return updated;
              });
              yield* Ref.update(runtimeRequestLanes, (current) => {
                const updated = new Map(current);
                for (const [requestId, candidate] of updated) {
                  if (candidate === lane) updated.delete(requestId);
                }
                return updated;
              });
              yield* clearLaneProviderSessionState(lane);
              yield* Scope.close(lane.scope, Exit.void).pipe(Effect.ignore);
            }),
          );
        }),
        respondToRuntimeRequest: (requestInput) =>
          Ref.get(runtimeRequestLanes).pipe(
            Effect.flatMap((current) => {
              const lane = current.get(String(requestInput.requestId));
              return lane === undefined
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                      driver,
                      requestId: requestInput.requestId,
                      cause: "No Kiro lane owns this runtime request.",
                    }),
                  )
                : lane.runtime
                    .respondToRuntimeRequest(requestInput)
                    .pipe(Effect.mapError((error) => rewriteError(error, providerSessionId)));
            }),
          ),
        readThreadSnapshot: Effect.fn("KiroSharedProviderSession.readThreadSnapshot")(
          function* (snapshotInput) {
            const lookup = yield* laneForProviderThread({
              providerThread: snapshotInput.providerThread,
              ...(snapshotInput.providerThread.nativeThreadRef?.nativeId === null ||
              snapshotInput.providerThread.nativeThreadRef?.nativeId === undefined
                ? {}
                : {
                    initialNativeThreadId: snapshotInput.providerThread.nativeThreadRef.nativeId,
                  }),
            });
            const snapshot = yield* lookup.lane.runtime
              .readThreadSnapshot({
                ...snapshotInput,
                providerThread: providerThreadForLane(snapshotInput.providerThread, lookup.lane),
              })
              .pipe(Effect.mapError((error) => rewriteError(error, providerSessionId)));
            const providerThread = sharedThread(snapshot.providerThread);
            yield* registerProviderThread(lookup.lane, providerThread.id);
            yield* rememberRuntimeRequests(lookup.lane, snapshot.runtimeRequests);
            return {
              ...snapshot,
              providerThread,
              runtimeRequests: snapshot.runtimeRequests.map((request) =>
                rewriteRuntimeRequest(request, providerSessionId),
              ),
            };
          },
        ),
        rollbackThread: Effect.fn("KiroSharedProviderSession.rollbackThread")(
          function* (rollbackInput) {
            const lookup = yield* laneForProviderThread({
              providerThread: rollbackInput.providerThread,
              ...(rollbackInput.providerThread.nativeThreadRef?.nativeId === null ||
              rollbackInput.providerThread.nativeThreadRef?.nativeId === undefined
                ? {}
                : {
                    initialNativeThreadId: rollbackInput.providerThread.nativeThreadRef.nativeId,
                  }),
            });
            const snapshot = yield* lookup.lane.runtime
              .rollbackThread({
                ...rollbackInput,
                providerThread: providerThreadForLane(rollbackInput.providerThread, lookup.lane),
              })
              .pipe(Effect.mapError((error) => rewriteError(error, providerSessionId)));
            const providerThread = sharedThread(snapshot.providerThread);
            yield* registerProviderThread(lookup.lane, providerThread.id);
            yield* rememberRuntimeRequests(lookup.lane, snapshot.runtimeRequests);
            return {
              ...snapshot,
              providerThread,
              runtimeRequests: snapshot.runtimeRequests.map((request) =>
                rewriteRuntimeRequest(request, providerSessionId),
              ),
            };
          },
        ),
        forkThread: Effect.fn("KiroSharedProviderSession.forkThread")(function* (forkInput) {
          const sourceLane = yield* findLaneByProviderThread(forkInput.sourceProviderThread);
          if (sourceLane === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `No Kiro lane owns provider thread ${forkInput.sourceProviderThread.id}`,
            });
          }
          const sourceNativeThreadId = forkInput.sourceProviderThread.nativeThreadRef?.nativeId;
          if (
            sourceNativeThreadId === null ||
            sourceNativeThreadId === undefined ||
            sourceNativeThreadId.trim().length === 0
          ) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Provider thread ${forkInput.sourceProviderThread.id} has no native session`,
            });
          }
          const forkMeta = forkFromTurnMeta({
            driver,
            forkInput,
          });
          if (forkMeta === null) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "Kiro can only fork the current session head",
            });
          }
          const currentConnection = yield* connection;
          if (Option.isNone(currentConnection)) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "The shared Kiro process is not running.",
            });
          }
          const sourceConfiguration = yield* Ref.get(sourceLane.configuration);
          const modelSelection = forkInput.modelSelection ?? sourceConfiguration.modelSelection;
          const runtimePolicy = forkInput.runtimePolicy ?? sourceConfiguration.runtimePolicy;
          const forkCwd = runtimePolicy.cwd ?? process.cwd();
          const initializeResult = yield* currentConnection.value.initialize().pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterForkThreadError({
                  driver,
                  providerThreadId: forkInput.sourceProviderThread.id,
                  cause,
                }),
            ),
          );
          const mergedForkMeta = mergeKiroSessionMeta(
            forkMeta,
            kiroSupportsShellEnvironment(initializeResult)
              ? kiroShellEnvironmentSessionMeta({
                  threadId: forkInput.targetThreadId,
                  cwd: forkCwd,
                  ...(runtimePolicy.workspace?.extraRoots === undefined
                    ? {}
                    : { extraRoots: runtimePolicy.workspace.extraRoots }),
                })
              : undefined,
          );
          const forked = yield* currentConnection.value.agent
            .forkSession({
              sessionId: sourceNativeThreadId,
              cwd: forkCwd,
              mcpServers: [],
              ...(mergedForkMeta === undefined ? {} : { _meta: mergedForkMeta }),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver,
                    providerThreadId: forkInput.sourceProviderThread.id,
                    cause,
                  }),
              ),
            );
          const targetLane = yield* createLane({
            appThreadId: forkInput.targetThreadId,
            modelSelection,
            runtimePolicy,
            initialNativeThreadId: forked.sessionId,
          });
          const created = yield* targetLane.runtime
            .ensureThread({
              threadId: forkInput.targetThreadId,
              modelSelection,
              runtimePolicy,
            })
            .pipe(Effect.mapError((error) => rewriteError(error, providerSessionId)));
          if (created.nativeThreadRef?.nativeId !== forked.sessionId) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "Kiro forked session was not loaded into the target lane.",
            });
          }
          const providerThread: OrchestrationV2ProviderThread = {
            ...sharedThread(created),
            ownerNodeId: forkInput.ownerNodeId ?? null,
            forkedFrom: {
              providerThreadId: forkInput.sourceProviderThread.id,
              ...(forkInput.providerTurnId === undefined
                ? {}
                : { providerTurnId: forkInput.providerTurnId }),
            },
          };
          yield* registerProviderThread(targetLane, providerThread.id);
          return providerThread;
        }),
      };

      // Lanes are lazy, so optional delegation appears only after one supports it.
      Object.defineProperties(sessionRuntime, {
        applyModelSelection: {
          enumerable: true,
          get: () => (exposesApplyModelSelection ? applyModelSelectionToLane : undefined),
        },
        applyThreadTitle: {
          enumerable: true,
          get: () => (exposesApplyThreadTitle ? applyThreadTitleToLane : undefined),
        },
      });
      return sessionRuntime;
    }),
  } satisfies ProviderAdapter.ProviderAdapter["Service"];
});
