import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

import * as AcpConnection from "./AcpConnection.ts";
import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import type { AcpAdapterV2RuntimeInput } from "./adapter.ts";

export const SHARED_ACP_CONNECTION_WARM_TIMEOUT: Duration.Input = "60 seconds";

const THREAD_SCOPED_ENVIRONMENT_KEYS = new Set([
  "T3CODE_THREAD_ID",
  "T3_ACP_MCP_ENDPOINT",
  "T3_ACP_MCP_AUTHORIZATION",
  "T3_ACP_MCP_TOOL_EXPOSURE",
  "T3_ACP_MCP_NODE",
  "T3_ACP_MCP_ENTRYPOINT",
  "T3_ACP_MCP_CALL",
]);

/** A shared child has no single thread; never inherit one lane's T3 MCP credentials. */
export const withoutThreadScopedEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(environment).filter(
      ([key]) => !THREAD_SCOPED_ENVIRONMENT_KEYS.has(key.toUpperCase()),
    ),
  );

export interface SharedAcpConnectionOptions {
  readonly spawn: (
    input: AcpAdapterV2RuntimeInput,
    environment: NodeJS.ProcessEnv,
  ) => Effect.Effect<AcpSessionRuntime.AcpSpawnInput, EffectAcpErrors.AcpError, Scope.Scope>;
  readonly environment: NodeJS.ProcessEnv;
  readonly markProviderProcess?: boolean;
  readonly warmTimeout?: Duration.Input;
  readonly runtimeOptions?: Partial<
    Pick<AcpSessionRuntime.AcpSessionRuntimeOptions, "authMethodId" | "customModels">
  >;
}

/**
 * Owns one ACP child process for a provider instance. Each provider session still creates its
 * own native session and runtime; only the process, connection, and transport are shared.
 */
export const makeSharedAcpConnectionAccess = Effect.fn("SharedAcpConnection.makeAccess")(function* (
  options: SharedAcpConnectionOptions,
) {
  const sharedScope = yield* Scope.fork(yield* Scope.Scope);
  const random = yield* SecureRandom.SecureRandom;
  interface ConnectionEntry {
    readonly connection: AcpConnection.AcpConnection["Service"];
    readonly scope: Scope.Closeable;
    readonly spawn: AcpSessionRuntime.AcpSpawnInput;
    readonly processGeneration: string;
  }
  const connectionRef = yield* Ref.make<Option.Option<ConnectionEntry>>(Option.none());
  const activeLaneCountRef = yield* Ref.make(0);
  const idleFiberRef = yield* Ref.make<Option.Option<Fiber.Fiber<void, never>>>(Option.none());
  const buildPermit = yield* Semaphore.make(1);

  const cancelIdleTimer = Effect.gen(function* () {
    const idleFiber = yield* Ref.getAndSet(idleFiberRef, Option.none());
    if (Option.isSome(idleFiber)) {
      yield* Fiber.interrupt(idleFiber.value).pipe(Effect.ignore);
    }
  });

  const closeConnectionScope = (scope: Scope.Closeable) =>
    Scope.close(scope, Exit.void).pipe(Effect.ignore);

  const scheduleIdleClose = Effect.gen(function* () {
    if ((yield* Ref.get(activeLaneCountRef)) !== 0) return;
    const current = yield* Ref.get(connectionRef);
    if (Option.isNone(current)) return;
    const entry = current.value;
    yield* cancelIdleTimer;
    const idleFiber = yield* Effect.gen(function* () {
      yield* Effect.sleep(options.warmTimeout ?? SHARED_ACP_CONNECTION_WARM_TIMEOUT);
      yield* buildPermit.withPermit(
        Effect.gen(function* () {
          if ((yield* Ref.get(activeLaneCountRef)) !== 0) return;
          const latest = yield* Ref.get(connectionRef);
          if (Option.isNone(latest) || latest.value.connection !== entry.connection) {
            return;
          }
          yield* Ref.set(connectionRef, Option.none());
          yield* entry.connection.terminate().pipe(Effect.ignore);
          yield* closeConnectionScope(entry.scope);
        }),
      );
    }).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(sharedScope));
    yield* Ref.set(idleFiberRef, Option.some(idleFiber));
  }).pipe(buildPermit.withPermit);

  const markActive = buildPermit.withPermit(
    Effect.gen(function* () {
      yield* Ref.update(activeLaneCountRef, (count) => count + 1);
      yield* cancelIdleTimer;
    }),
  );

  const markIdle = Effect.gen(function* () {
    const remaining = yield* Ref.updateAndGet(activeLaneCountRef, (count) =>
      Math.max(0, count - 1),
    );
    if (remaining === 0) {
      yield* scheduleIdleClose;
    } else {
      yield* cancelIdleTimer;
    }
  });

  const getConnection = (input: AcpAdapterV2RuntimeInput) =>
    buildPermit.withPermit(
      Effect.gen(function* () {
        yield* cancelIdleTimer;
        const existing = yield* Ref.get(connectionRef);
        if (Option.isSome(existing)) {
          if (!(yield* existing.value.connection.isTerminated)) {
            return existing.value;
          }
          yield* Ref.set(connectionRef, Option.none());
          yield* closeConnectionScope(existing.value.scope);
        }
        const processGeneration = yield* random.uuidV4();
        const environment = withoutThreadScopedEnvironment({
          ...options.environment,
          ...input.processEnvironment,
          ...(options.markProviderProcess
            ? {
                [ProviderHost.PROVIDER_NATIVE_PROCESS_ENVIRONMENT_KEY]: processGeneration,
              }
            : {}),
        });
        const connectionScope = yield* Scope.make();
        yield* Scope.addFinalizer(sharedScope, closeConnectionScope(connectionScope));
        const spawn = yield* options
          .spawn(input, environment)
          .pipe(Effect.provideService(Scope.Scope, connectionScope));
        const context = yield* Layer.buildWithScope(
          AcpConnection.layer({
            spawn,
            clientInfo: input.clientInfo,
            clientCapabilities: input.clientCapabilities,
            protocolLogging: input.protocolLogging,
            ...(input.requestLogger === undefined ? {} : { requestLogger: input.requestLogger }),
            ...(input.onUndecodableNotification === undefined
              ? {}
              : { onUndecodableNotification: input.onUndecodableNotification }),
          }),
          connectionScope,
        );
        const connection = yield* Effect.service(AcpConnection.AcpConnection).pipe(
          Effect.provide(context),
        );
        const entry: ConnectionEntry = {
          connection,
          scope: connectionScope,
          spawn,
          processGeneration,
        };
        yield* Ref.set(connectionRef, Option.some(entry));
        yield* connection.termination.pipe(
          Effect.tap(() =>
            Ref.modify(connectionRef, (current) =>
              Option.isSome(current) && current.value.connection === connection
                ? ([true, Option.none<ConnectionEntry>()] as const)
                : ([false, current] as const),
            ).pipe(
              Effect.flatMap((removed) =>
                removed
                  ? cancelIdleTimer.pipe(Effect.andThen(closeConnectionScope(entry.scope)))
                  : Effect.void,
              ),
            ),
          ),
          Effect.forkIn(sharedScope),
        );
        return entry;
      }),
    );

  const makeRuntime = (
    input: AcpAdapterV2RuntimeInput,
  ): Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  > =>
    getConnection(input).pipe(
      Effect.flatMap(({ connection, spawn, processGeneration }) => {
        const {
          runtimePolicy: _runtimePolicy,
          processEnvironment: _processEnvironment,
          ...runtimeInput
        } = input;
        return AcpSessionRuntime.make({
          ...runtimeInput,
          ...options.runtimeOptions,
          processGeneration,
          spawn,
          transport: AcpConnection.makeSessionTransport(connection, {
            ...(runtimeInput.onIncomingRequest === undefined
              ? {}
              : { onIncomingRequest: runtimeInput.onIncomingRequest }),
            ...(runtimeInput.onOutgoingResponseFailure === undefined
              ? {}
              : { onOutgoingResponseFailure: runtimeInput.onOutgoingResponseFailure }),
            ...(runtimeInput.onOutgoingResponse === undefined
              ? {}
              : { onOutgoingResponse: runtimeInput.onOutgoingResponse }),
          }),
        });
      }),
    );

  return {
    makeRuntime,
    connection: Ref.get(connectionRef).pipe(Effect.map(Option.map((entry) => entry.connection))),
    onActive: markActive,
    onIdle: markIdle,
  };
});
