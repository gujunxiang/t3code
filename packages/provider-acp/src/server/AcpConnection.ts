// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { appendAcpStderrTail, sanitizeAcpStderrExcerpt } from "./stderr.ts";
import type { AcpSessionRequestLogEvent, AcpSpawnInput } from "./AcpSessionRuntime.ts";

type AcpClientService = EffectAcpClient.AcpClient["Service"];
type RequestPermissionHandler = Parameters<AcpClientService["handleRequestPermission"]>[0];
type ElicitationHandler = Parameters<AcpClientService["handleElicitation"]>[0];
type McpConnectHandler = Parameters<AcpClientService["handleMcpConnect"]>[0];
type McpMessageHandler = Parameters<AcpClientService["handleMcpMessage"]>[0];
type McpDisconnectHandler = Parameters<AcpClientService["handleMcpDisconnect"]>[0];
type McpNotificationHandler = Parameters<AcpClientService["handleMcpNotification"]>[0];
type ReadTextFileHandler = Parameters<AcpClientService["handleReadTextFile"]>[0];
type WriteTextFileHandler = Parameters<AcpClientService["handleWriteTextFile"]>[0];
type CreateTerminalHandler = Parameters<AcpClientService["handleCreateTerminal"]>[0];
type TerminalOutputHandler = Parameters<AcpClientService["handleTerminalOutput"]>[0];
type TerminalWaitForExitHandler = Parameters<AcpClientService["handleTerminalWaitForExit"]>[0];
type TerminalKillHandler = Parameters<AcpClientService["handleTerminalKill"]>[0];
type TerminalReleaseHandler = Parameters<AcpClientService["handleTerminalRelease"]>[0];
type SessionUpdateHandler = Parameters<Parameters<AcpClientService["handleSessionUpdate"]>[0]>[0];
type SessionUpdateCallback = (
  notification: SessionUpdateHandler,
) => Effect.Effect<void, EffectAcpErrors.AcpError>;
type ElicitationCompleteHandler = Parameters<AcpClientService["handleElicitationComplete"]>[0];
type UnknownExtRequestHandler = Parameters<AcpClientService["handleUnknownExtRequest"]>[0];
type UnknownExtNotificationHandler = Parameters<
  AcpClientService["handleUnknownExtNotification"]
>[0];
type IncomingRequestHandler = NonNullable<EffectAcpClient.AcpClientOptions["onIncomingRequest"]>;
type OutgoingResponseHandler = NonNullable<EffectAcpClient.AcpClientOptions["onOutgoingResponse"]>;
type OutgoingResponseFailureHandler = NonNullable<
  EffectAcpClient.AcpClientOptions["onOutgoingResponseFailure"]
>;

/**
 * Per-provider-thread client handlers. The connection registers one raw ACP
 * handler per method and dispatches by native session id, so two sessions can
 * share one child process without leaking permissions or updates.
 */
export interface AcpConnectionSessionHandlers {
  readonly onSessionUpdate?: (
    notification: SessionUpdateHandler,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly onRequestPermission?: RequestPermissionHandler;
  readonly onElicitation?: ElicitationHandler;
  readonly onMcpConnect?: McpConnectHandler;
  readonly onMcpMessage?: McpMessageHandler;
  readonly onMcpDisconnect?: McpDisconnectHandler;
  readonly onMcpNotification?: McpNotificationHandler;
  readonly onReadTextFile?: ReadTextFileHandler;
  readonly onWriteTextFile?: WriteTextFileHandler;
  readonly onCreateTerminal?: CreateTerminalHandler;
  readonly onTerminalOutput?: TerminalOutputHandler;
  readonly onTerminalWaitForExit?: TerminalWaitForExitHandler;
  readonly onTerminalKill?: TerminalKillHandler;
  readonly onTerminalRelease?: TerminalReleaseHandler;
  readonly onElicitationComplete?: ElicitationCompleteHandler;
  readonly onUnknownExtRequest?: UnknownExtRequestHandler;
  readonly onUnknownExtNotification?: UnknownExtNotificationHandler;
  readonly onIncomingRequest?: IncomingRequestHandler;
  readonly onOutgoingResponse?: OutgoingResponseHandler;
  readonly onOutgoingResponseFailure?: OutgoingResponseFailureHandler;
  /** Called once when the shared process ends; every attached session receives the same error. */
  readonly onTermination?: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
}

export interface AcpConnectionMcpServerBinding {
  /** The unique id sent to the agent for this session. */
  readonly serverId: string;
  /** The id the session's MCP bridge expects. */
  readonly upstreamServerId: string;
}

export interface AcpConnectionOptions {
  readonly spawn: AcpSpawnInput;
  readonly clientInfo: {
    readonly name: string;
    readonly title?: string;
    readonly version: string;
  };
  readonly clientCapabilities?: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  readonly initializeMeta?: EffectAcpSchema.InitializeRequest["_meta"];
  readonly transformStdout?: EffectAcpClient.AcpClientOptions["transformStdout"];
  readonly transformSessionUpdate?: EffectAcpClient.AcpClientOptions["transformSessionUpdate"];
  readonly protocolLogging?: {
    readonly logIncoming?: boolean;
    readonly logOutgoing?: boolean;
    readonly logger?: (
      event: import("effect-acp/protocol").AcpProtocolLogEvent,
    ) => Effect.Effect<void, never>;
  };
  readonly onStderr?: (text: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly onTermination?: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
  readonly onIncomingRequest?: EffectAcpClient.AcpClientOptions["onIncomingRequest"];
  readonly onOutgoingResponseFailure?: EffectAcpClient.AcpClientOptions["onOutgoingResponseFailure"];
  readonly onOutgoingResponse?: EffectAcpClient.AcpClientOptions["onOutgoingResponse"];
  readonly onUndecodableNotification?: EffectAcpClient.AcpClientOptions["onUndecodableNotification"];
  readonly requestLogger?: (event: AcpSessionRequestLogEvent) => Effect.Effect<void, never>;
}

const maxStderrChunkLength = 32_768;
const maxBufferedSessionUpdates = 32;

const unknownSessionError = (sessionId: string) =>
  new EffectAcpErrors.AcpRequestError({
    code: -32602,
    errorMessage: `Unknown ACP session ${sessionId}`,
  });

const requestSessionId = (params: unknown): string | undefined => {
  if (typeof params !== "object" || params === null || !("sessionId" in params)) return undefined;
  const sessionId = Reflect.get(params, "sessionId");
  return typeof sessionId === "string" ? sessionId : undefined;
};

export class AcpConnection extends Context.Service<
  AcpConnection,
  {
    readonly initialize: () => Effect.Effect<
      EffectAcpSchema.InitializeResponse,
      EffectAcpErrors.AcpError
    >;
    readonly agent: AcpClientService["agent"];
    readonly request: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
    readonly notify: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    readonly registerSession: (
      sessionId: string,
      handlers: AcpConnectionSessionHandlers,
    ) => Effect.Effect<void>;
    readonly unregisterSession: (sessionId: string) => Effect.Effect<void>;
    readonly registerSessionMcpServers: (
      bindings: ReadonlyArray<AcpConnectionMcpServerBinding>,
      handlers: AcpConnectionSessionHandlers,
      sessionId?: string,
    ) => Effect.Effect<void>;
    readonly unregisterSessionMcpServers: (serverIds: ReadonlyArray<string>) => Effect.Effect<void>;
    readonly terminate: () => Effect.Effect<void>;
    /** Resolves with the first termination error, including for late waiters. */
    readonly termination: Effect.Effect<EffectAcpErrors.AcpError>;
    readonly isTerminated: Effect.Effect<boolean>;
  }
>()("@t3tools/provider-acp/server/AcpConnection") {}

/** A per-provider-session view of a shared connection. */
export interface AcpConnectionSessionTransport {
  readonly client: AcpClientService;
  readonly termination: Effect.Effect<EffectAcpErrors.AcpError>;
  readonly release: Effect.Effect<void>;
}

export interface AcpConnectionSessionCallbacks {
  readonly onIncomingRequest?: IncomingRequestHandler;
  readonly onOutgoingResponse?: OutgoingResponseHandler;
  readonly onOutgoingResponseFailure?: OutgoingResponseFailureHandler;
}

const make = Effect.fn("AcpConnection.make")(function* (
  options: AcpConnectionOptions,
): Effect.fn.Return<
  AcpConnection["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const runtimeScope = yield* Scope.fork(yield* Scope.Scope);
  const sessions = yield* Ref.make(new Map<string, AcpConnectionSessionHandlers>());
  const mcpServerHandlers = yield* Ref.make(
    new Map<
      string,
      {
        readonly upstreamServerId: string;
        readonly handlers: AcpConnectionSessionHandlers;
        readonly sessionId?: string;
      }
    >(),
  );
  const mcpConnectionHandlers = yield* Ref.make(
    new Map<
      string,
      {
        readonly handlers: AcpConnectionSessionHandlers;
        readonly sessionId: string;
        readonly serverId: string;
      }
    >(),
  );
  const seenSessionIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  const sharedSessionsSeen = yield* Ref.make(false);
  const bufferedSessionUpdates = yield* Ref.make(
    new Map<string, ReadonlyArray<SessionUpdateHandler>>(),
  );
  const responseSessionIds = yield* Ref.make(new Map<string, string>());
  const elicitationSessions = yield* Ref.make(new Map<string, string | null>());
  const stderrTail = yield* Ref.make("");
  const stderrDrained = yield* Deferred.make<void>();
  const stderrFailure = yield* Deferred.make<never, EffectAcpErrors.AcpError>();
  const termination = yield* Deferred.make<EffectAcpErrors.AcpError>();
  const terminationError = yield* Ref.make<Option.Option<EffectAcpErrors.AcpError>>(Option.none());

  const spawnCommand =
    options.spawn.shell === false
      ? { command: options.spawn.command, args: options.spawn.args, shell: false }
      : yield* resolveSpawnCommand(options.spawn.command, options.spawn.args, {
          ...(options.spawn.env ? { env: options.spawn.env } : {}),
          extendEnv: options.spawn.extendEnv ?? options.spawn.env === undefined,
        });
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.spawn.cwd ? { cwd: options.spawn.cwd } : {}),
        ...(options.spawn.env ? { env: options.spawn.env } : {}),
        extendEnv: options.spawn.extendEnv ?? options.spawn.env === undefined,
        shell: spawnCommand.shell,
      }),
    )
    .pipe(
      Effect.provideService(Scope.Scope, runtimeScope),
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpSpawnError({
            command: options.spawn.command,
            cause,
          }),
      ),
    );

  const closeChild = Effect.uninterruptible(
    child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore),
  );
  yield* Scope.addFinalizer(runtimeScope, closeChild);

  const logRequest = (event: AcpSessionRequestLogEvent) =>
    options.requestLogger ? options.requestLogger(event) : Effect.void;

  const runLoggedRequest = <A>(
    method: string,
    payload: unknown,
    effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
  ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
    logRequest({ method, payload, status: "started" }).pipe(
      Effect.flatMap(() =>
        (options.onStderr ? Effect.raceFirst(effect, Deferred.await(stderrFailure)) : effect).pipe(
          Effect.tap((result) => logRequest({ method, payload, status: "succeeded", result })),
          Effect.onError((cause) => logRequest({ method, payload, status: "failed", cause })),
        ),
      ),
    );

  const enrichProcessExitWithStderr = (
    error: EffectAcpErrors.AcpError,
  ): Effect.Effect<EffectAcpErrors.AcpError> =>
    error._tag !== "AcpProcessExitedError" || (error.stderr?.trim().length ?? 0) > 0
      ? Effect.succeed(error)
      : Deferred.await(stderrDrained).pipe(
          Effect.timeout("250 millis"),
          Effect.ignore,
          Effect.andThen(Ref.get(stderrTail)),
          Effect.map((tail) => {
            const stderr = sanitizeAcpStderrExcerpt(tail, homeDirectory);
            return stderr.length === 0
              ? error
              : new EffectAcpErrors.AcpProcessExitedError({
                  ...(error.code !== undefined ? { code: error.code } : {}),
                  ...(error.signal !== undefined ? { signal: error.signal } : {}),
                  ...(error.pid !== undefined ? { pid: error.pid } : {}),
                  stderr,
                  ...(error.cause !== undefined ? { cause: error.cause } : {}),
                });
          }),
        );

  const recordTermination = Effect.fn("AcpConnection.recordTermination")(function* (
    error: EffectAcpErrors.AcpError,
  ) {
    const recorded = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const first = yield* Ref.modify(terminationError, (current) =>
          Option.isSome(current)
            ? ([false, current] as const)
            : ([true, Option.some(error)] as const),
        );
        if (!first) {
          return { first: false as const, error: yield* Deferred.await(termination) };
        }
        const enriched = yield* enrichProcessExitWithStderr(error);
        yield* Deferred.succeed(termination, enriched);
        return { first: true as const, error: enriched };
      }),
    );
    if (!recorded.first) return;

    yield* (options.onTermination?.(recorded.error) ?? Effect.void).pipe(
      Effect.ignoreCause({ log: true }),
    );
    const attached = [...(yield* Ref.get(sessions)).values()];
    yield* Effect.forEach(
      attached,
      (handlers) =>
        (handlers.onTermination?.(recorded.error) ?? Effect.void).pipe(
          Effect.ignoreCause({ log: true }),
        ),
      { discard: true },
    );
  });

  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Ref.update(stderrTail, (current) => appendAcpStderrTail(current, chunk)).pipe(
        Effect.andThen(
          options.onStderr ? options.onStderr(chunk.slice(-maxStderrChunkLength)) : Effect.void,
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* recordTermination(error);
            yield* Deferred.fail(stderrFailure, error);
            yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
          }),
        ),
      ),
    ),
    Effect.ensuring(Deferred.succeed(stderrDrained, undefined)),
    Effect.ignore,
    Effect.forkIn(runtimeScope),
  );

  const clientContext = yield* Layer.build(
    EffectAcpClient.layerChildProcess(child, {
      ...(options.transformStdout ? { transformStdout: options.transformStdout } : {}),
      ...(options.transformSessionUpdate
        ? { transformSessionUpdate: options.transformSessionUpdate }
        : {}),
      ...(options.protocolLogging?.logIncoming !== undefined
        ? { logIncoming: options.protocolLogging.logIncoming }
        : {}),
      ...(options.protocolLogging?.logOutgoing !== undefined
        ? { logOutgoing: options.protocolLogging.logOutgoing }
        : {}),
      ...(options.protocolLogging?.logger ? { logger: options.protocolLogging.logger } : {}),
      ...(options.onIncomingRequest ? { onIncomingRequest: options.onIncomingRequest } : {}),
      onTermination: (error) =>
        recordTermination(error).pipe(
          Effect.ensuring(
            Scope.close(runtimeScope, Exit.fail(error)).pipe(Effect.forkDetach, Effect.asVoid),
          ),
        ),
      onOutgoingResponseFailure: (requestId, error) => routeOutgoingResponse(requestId, error),
      onOutgoingResponse: (requestId) => routeOutgoingResponse(requestId),
      ...(options.onUndecodableNotification
        ? { onUndecodableNotification: options.onUndecodableNotification }
        : {}),
    }),
  ).pipe(Effect.provideService(Scope.Scope, runtimeScope));
  const client = yield* Effect.service(EffectAcpClient.AcpClient).pipe(
    Effect.provide(clientContext),
  );

  const handlersFor = (sessionId: string) =>
    Ref.get(sessions).pipe(
      Effect.flatMap((current) => {
        const handlers = current.get(sessionId);
        return handlers === undefined
          ? Effect.fail(unknownSessionError(sessionId))
          : Effect.succeed(handlers);
      }),
    );

  const onlySessionEntry = Effect.gen(function* () {
    const current = yield* Ref.get(sessions);
    const shared = yield* Ref.get(sharedSessionsSeen);
    const entries = [...current];
    if (shared) {
      return yield* new EffectAcpErrors.AcpRequestError({
        code: -32602,
        errorMessage:
          "ACP request without a session id cannot be routed after the connection served multiple sessions",
      });
    }
    if (entries.length === 1) return entries[0]!;
    return yield* new EffectAcpErrors.AcpRequestError({
      code: -32602,
      errorMessage: `ACP connection-scoped request requires exactly one session, found ${entries.length}`,
    });
  });
  const onlySession = onlySessionEntry.pipe(Effect.map(([, handlers]) => handlers));

  const mcpServerFor = (serverId: string) =>
    Ref.get(mcpServerHandlers).pipe(
      Effect.flatMap((current) => {
        const entry = current.get(serverId);
        return entry === undefined
          ? Effect.fail(
              new EffectAcpErrors.AcpRequestError({
                code: -32602,
                errorMessage: `Unknown ACP MCP server ${serverId}`,
              }),
            )
          : Effect.succeed(entry);
      }),
    );

  const mcpSessionFor = (serverId: string) =>
    mcpServerFor(serverId).pipe(
      Effect.flatMap((entry) =>
        entry.sessionId === undefined
          ? Effect.fail(
              new EffectAcpErrors.AcpRequestError({
                code: -32602,
                errorMessage: `ACP MCP server ${serverId} is not bound to a session`,
              }),
            )
          : Effect.succeed({ ...entry, sessionId: entry.sessionId }),
      ),
    );

  const mcpConnectionFor = (connectionId: string) =>
    Ref.get(mcpConnectionHandlers).pipe(
      Effect.flatMap((current) => {
        const entry = current.get(connectionId);
        return entry === undefined
          ? Effect.fail(
              new EffectAcpErrors.AcpRequestError({
                code: -32602,
                errorMessage: `Unknown MCP connection ${connectionId}`,
              }),
            )
          : Effect.succeed(entry);
      }),
    );

  // Responses carry only their request id, so remember which session sent the request.
  const observeSessionRequest = (
    sessionId: string,
    handlers: AcpConnectionSessionHandlers,
    context: { readonly requestId: string; readonly method: string },
    payload: unknown,
  ) =>
    Ref.update(responseSessionIds, (current) =>
      new Map(current).set(context.requestId, sessionId),
    ).pipe(
      Effect.andThen(
        handlers.onIncomingRequest?.(context.requestId, context.method, payload) ?? Effect.void,
      ),
    );

  const routeSession = <A>(
    sessionId: string,
    context: { readonly requestId: string; readonly method: string },
    payload: unknown,
    run: (handlers: AcpConnectionSessionHandlers) => Effect.Effect<A, EffectAcpErrors.AcpError>,
  ) =>
    handlersFor(sessionId).pipe(
      Effect.flatMap((handlers) =>
        observeSessionRequest(sessionId, handlers, context, payload).pipe(
          Effect.andThen(run(handlers)),
        ),
      ),
    );

  const routeMaybeSession = <A>(
    params: unknown,
    context: { readonly requestId: string; readonly method: string },
    run: (handlers: AcpConnectionSessionHandlers) => Effect.Effect<A, EffectAcpErrors.AcpError>,
  ) => {
    const sessionId = requestSessionId(params);
    return sessionId === undefined
      ? onlySessionEntry.pipe(
          Effect.flatMap(([ownerSessionId, handlers]) =>
            observeSessionRequest(ownerSessionId, handlers, context, params).pipe(
              Effect.andThen(run(handlers)),
            ),
          ),
        )
      : routeSession(sessionId, context, params, run);
  };

  const routeNotificationMaybeSession = <A>(
    params: unknown,
    run: (handlers: AcpConnectionSessionHandlers) => Effect.Effect<A, EffectAcpErrors.AcpError>,
  ) => {
    const sessionId = requestSessionId(params);
    return sessionId === undefined
      ? onlySession.pipe(Effect.flatMap(run))
      : handlersFor(sessionId).pipe(Effect.flatMap(run));
  };

  const routeOutgoingResponse = (
    requestId: string,
    failure?: EffectAcpErrors.AcpError,
  ): Effect.Effect<void> =>
    Ref.modify(responseSessionIds, (current) => {
      const sessionId = current.get(requestId);
      if (sessionId === undefined) return [undefined, current] as const;
      const next = new Map(current);
      next.delete(requestId);
      return [sessionId, next] as const;
    }).pipe(
      Effect.flatMap((sessionId) =>
        sessionId === undefined
          ? ((failure === undefined
              ? options.onOutgoingResponse?.(requestId)
              : options.onOutgoingResponseFailure?.(requestId, failure)) ?? Effect.void)
          : Ref.get(sessions).pipe(
              Effect.flatMap((current) => {
                const handlers = current.get(sessionId);
                return (
                  (failure === undefined
                    ? handlers?.onOutgoingResponse?.(requestId)
                    : handlers?.onOutgoingResponseFailure?.(requestId, failure)) ??
                  (failure === undefined
                    ? options.onOutgoingResponse?.(requestId)
                    : options.onOutgoingResponseFailure?.(requestId, failure)) ??
                  Effect.void
                );
              }),
            ),
      ),
    );

  yield* client.handleSessionUpdate((notification) =>
    Ref.get(sessions).pipe(
      Effect.flatMap((current) => {
        const handlers = current.get(notification.sessionId);
        if (handlers !== undefined) {
          return handlers.onSessionUpdate?.(notification) ?? Effect.void;
        }
        return Ref.update(bufferedSessionUpdates, (buffered) => {
          const next = new Map(buffered);
          next.set(
            notification.sessionId,
            [...(buffered.get(notification.sessionId) ?? []), notification].slice(
              -maxBufferedSessionUpdates,
            ),
          );
          return next;
        });
      }),
    ),
  );
  yield* client.handleRequestPermission((request, context) =>
    handlersFor(request.sessionId).pipe(
      Effect.flatMap((handlers) =>
        observeSessionRequest(request.sessionId, handlers, context, request).pipe(
          Effect.andThen(
            handlers.onRequestPermission?.(request, context) ??
              Effect.succeed({ outcome: { outcome: "cancelled" } } as const),
          ),
        ),
      ),
    ),
  );
  yield* client.handleElicitation((request, context) => {
    const explicitSessionId =
      "sessionId" in request && typeof request.sessionId === "string"
        ? request.sessionId
        : undefined;
    return (
      explicitSessionId === undefined
        ? onlySessionEntry
        : handlersFor(explicitSessionId).pipe(
            Effect.map((handlers) => [explicitSessionId, handlers] as const),
          )
    ).pipe(
      Effect.tap(([sessionId]) =>
        Ref.update(elicitationSessions, (current) => {
          const next = new Map(current);
          if ("elicitationId" in request && typeof request.elicitationId === "string") {
            next.set(request.elicitationId, sessionId);
          }
          return next;
        }),
      ),
      Effect.flatMap(([sessionId, handlers]) =>
        observeSessionRequest(sessionId, handlers, context, request).pipe(
          Effect.andThen(
            handlers.onElicitation
              ? handlers.onElicitation(request, context)
              : Effect.fail(unknownSessionError(sessionId)),
          ),
        ),
      ),
    );
  });
  yield* client.handleReadTextFile((request, context) =>
    routeSession(request.sessionId, context, request, (handlers) =>
      handlers.onReadTextFile
        ? handlers.onReadTextFile(request, context)
        : Effect.fail(unknownSessionError(request.sessionId)),
    ),
  );
  yield* client.handleWriteTextFile((request, context) =>
    routeSession(request.sessionId, context, request, (handlers) =>
      handlers.onWriteTextFile
        ? handlers.onWriteTextFile(request, context)
        : Effect.fail(unknownSessionError(request.sessionId)),
    ),
  );
  yield* client.handleCreateTerminal((request, context) =>
    routeSession(request.sessionId, context, request, (handlers) =>
      handlers.onCreateTerminal
        ? handlers.onCreateTerminal(request, context)
        : Effect.fail(unknownSessionError(request.sessionId)),
    ),
  );
  yield* client.handleTerminalOutput((request, context) =>
    routeSession(request.sessionId, context, request, (handlers) =>
      handlers.onTerminalOutput
        ? handlers.onTerminalOutput(request, context)
        : Effect.fail(unknownSessionError(request.sessionId)),
    ),
  );
  yield* client.handleTerminalWaitForExit((request, context) =>
    routeSession(request.sessionId, context, request, (handlers) =>
      handlers.onTerminalWaitForExit
        ? handlers.onTerminalWaitForExit(request, context)
        : Effect.fail(unknownSessionError(request.sessionId)),
    ),
  );
  yield* client.handleTerminalKill((request, context) =>
    routeSession(request.sessionId, context, request, (handlers) =>
      handlers.onTerminalKill
        ? handlers.onTerminalKill(request, context)
        : Effect.fail(unknownSessionError(request.sessionId)),
    ),
  );
  yield* client.handleTerminalRelease((request, context) =>
    routeSession(request.sessionId, context, request, (handlers) =>
      handlers.onTerminalRelease
        ? handlers.onTerminalRelease(request, context)
        : Effect.fail(unknownSessionError(request.sessionId)),
    ),
  );
  yield* client.handleElicitationComplete((notification) =>
    Ref.get(elicitationSessions).pipe(
      Effect.flatMap((current) => {
        const owner = current.get(notification.elicitationId);
        if (owner === undefined) return Effect.succeedNone;
        return owner === null ? Effect.succeedNone : handlersFor(owner).pipe(Effect.asSome);
      }),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (handlers) =>
            handlers.onElicitationComplete
              ? handlers.onElicitationComplete(notification)
              : Effect.void,
        }),
      ),
    ),
  );
  yield* client.handleMcpConnect((request, context) =>
    mcpSessionFor(request.serverId).pipe(
      Effect.flatMap(({ upstreamServerId, handlers, sessionId }) =>
        observeSessionRequest(sessionId, handlers, context, request).pipe(
          Effect.andThen(
            handlers.onMcpConnect
              ? handlers.onMcpConnect({ ...request, serverId: upstreamServerId }, context)
              : Effect.fail(
                  new EffectAcpErrors.AcpRequestError({
                    code: -32601,
                    errorMessage: "The ACP session does not handle MCP connections",
                  }),
                ),
          ),
          Effect.tap((response) =>
            Ref.update(mcpConnectionHandlers, (current) =>
              new Map(current).set(response.connectionId, {
                handlers,
                sessionId,
                serverId: request.serverId,
              }),
            ),
          ),
        ),
      ),
    ),
  );
  yield* client.handleMcpMessage((request, context) =>
    mcpConnectionFor(request.connectionId).pipe(
      Effect.flatMap(({ handlers, sessionId }) =>
        observeSessionRequest(sessionId, handlers, context, request).pipe(
          Effect.andThen(
            handlers.onMcpMessage
              ? handlers.onMcpMessage(request, context)
              : Effect.fail(
                  new EffectAcpErrors.AcpRequestError({
                    code: -32601,
                    errorMessage: "The ACP session does not handle MCP messages",
                  }),
                ),
          ),
        ),
      ),
    ),
  );
  yield* client.handleMcpDisconnect((request, context) =>
    mcpConnectionFor(request.connectionId).pipe(
      Effect.flatMap(({ handlers, sessionId }) =>
        observeSessionRequest(sessionId, handlers, context, request).pipe(
          Effect.andThen(
            handlers.onMcpDisconnect
              ? handlers.onMcpDisconnect(request, context)
              : Effect.fail(
                  new EffectAcpErrors.AcpRequestError({
                    code: -32601,
                    errorMessage: "The ACP session does not handle MCP disconnects",
                  }),
                ),
          ),
          Effect.tap(() =>
            Ref.update(mcpConnectionHandlers, (current) => {
              const next = new Map(current);
              next.delete(request.connectionId);
              return next;
            }),
          ),
        ),
      ),
    ),
  );
  yield* client.handleMcpNotification((notification) =>
    mcpConnectionFor(notification.connectionId).pipe(
      Effect.flatMap(({ handlers }) =>
        handlers.onMcpNotification
          ? handlers.onMcpNotification(notification)
          : Effect.fail(
              new EffectAcpErrors.AcpRequestError({
                code: -32601,
                errorMessage: "The ACP session does not handle MCP notifications",
              }),
            ),
      ),
    ),
  );
  yield* client.handleUnknownExtRequest((method, params, context) =>
    routeMaybeSession(params, context, (handlers) =>
      handlers.onUnknownExtRequest
        ? handlers.onUnknownExtRequest(method, params, context)
        : Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound(method)),
    ),
  );
  yield* client.handleUnknownExtNotification((method, params) =>
    routeNotificationMaybeSession(params, (handlers) =>
      handlers.onUnknownExtNotification
        ? handlers.onUnknownExtNotification(method, params)
        : Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound(method)),
    ),
  );

  const initializeClientCapabilities = {
    fs: {
      readTextFile: false,
      writeTextFile: false,
      ...options.clientCapabilities?.fs,
    },
    terminal: options.clientCapabilities?.terminal ?? false,
    session: { ...options.clientCapabilities?.session, notices: {}, compaction: {} },
    ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
    ...(options.clientCapabilities?.elicitation
      ? { elicitation: options.clientCapabilities.elicitation }
      : {}),
    ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
  } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;
  const initializePayload = {
    protocolVersion: 2,
    clientCapabilities: initializeClientCapabilities,
    clientInfo: options.clientInfo,
    ...(options.initializeMeta === undefined ? {} : { _meta: options.initializeMeta }),
  } satisfies EffectAcpSchema.InitializeRequest;
  const cachedInitialize = yield* Effect.cached(
    runLoggedRequest("initialize", initializePayload, client.agent.initialize(initializePayload)),
  );

  const terminate = Effect.fn("AcpConnection.terminate")(function* () {
    yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
    yield* recordTermination(
      new EffectAcpErrors.AcpTransportError({
        detail: "The ACP connection was closed.",
        cause: undefined,
      }),
    );
  });

  return {
    initialize: Effect.fn("AcpConnection.initialize")(function* () {
      return yield* cachedInitialize;
    }),
    agent: client.agent,
    request: Effect.fn("AcpConnection.request")(function* (method, payload) {
      return yield* runLoggedRequest(method, payload, client.raw.request(method, payload));
    }),
    notify: Effect.fn("AcpConnection.notify")(function* (method, payload) {
      return yield* client.raw.notify(method, payload);
    }),
    registerSession: Effect.fn("AcpConnection.registerSession")(function* (sessionId, handlers) {
      yield* Effect.gen(function* () {
        const firstOfSeveral = yield* Ref.modify(seenSessionIds, (seen) => {
          const alreadySeen = seen.has(sessionId);
          return [
            seen.size > 0 && !alreadySeen,
            alreadySeen ? seen : new Set(seen).add(sessionId),
          ] as const;
        });
        if (firstOfSeveral) {
          yield* Ref.set(sharedSessionsSeen, true);
        }
        yield* Ref.update(sessions, (sessions) => {
          const next = new Map(sessions);
          next.set(sessionId, handlers);
          return next;
        });
      });
      const pending = yield* Ref.modify(bufferedSessionUpdates, (current) => {
        const updates = current.get(sessionId);
        if (updates === undefined) return [[] as ReadonlyArray<SessionUpdateHandler>, current];
        const next = new Map(current);
        next.delete(sessionId);
        return [updates, next] as const;
      });
      if (handlers.onSessionUpdate !== undefined) {
        yield* Effect.forEach(
          pending,
          (notification) =>
            handlers.onSessionUpdate!(notification).pipe(Effect.ignoreCause({ log: true })),
          { discard: true },
        );
      }
    }),
    registerSessionMcpServers: Effect.fn("AcpConnection.registerSessionMcpServers")(
      function* (bindings, handlers, sessionId) {
        yield* Ref.update(mcpServerHandlers, (current) => {
          const next = new Map(current);
          for (const binding of bindings) {
            next.set(binding.serverId, {
              upstreamServerId: binding.upstreamServerId,
              handlers,
              ...(sessionId === undefined ? {} : { sessionId }),
            });
          }
          return next;
        });
      },
    ),
    unregisterSessionMcpServers: Effect.fn("AcpConnection.unregisterSessionMcpServers")(
      function* (serverIds) {
        const removed = new Set<string>();
        yield* Ref.update(mcpServerHandlers, (current) => {
          const next = new Map(current);
          for (const serverId of serverIds) {
            if (next.delete(serverId)) removed.add(serverId);
          }
          return next;
        });
        yield* Ref.update(mcpConnectionHandlers, (current) => {
          const next = new Map(current);
          for (const [connectionId, entry] of next) {
            if (removed.has(entry.serverId)) next.delete(connectionId);
          }
          return next;
        });
      },
    ),
    unregisterSession: Effect.fn("AcpConnection.unregisterSession")(function* (sessionId) {
      yield* Ref.update(sessions, (current) => {
        const next = new Map(current);
        next.delete(sessionId);
        return next;
      });
      yield* Ref.update(responseSessionIds, (current) => {
        const next = new Map(current);
        for (const [requestId, ownerSessionId] of next) {
          if (ownerSessionId === sessionId) next.delete(requestId);
        }
        return next;
      });
      yield* Ref.update(mcpConnectionHandlers, (current) => {
        const next = new Map(current);
        for (const [connectionId, entry] of next) {
          if (entry.sessionId === sessionId) next.delete(connectionId);
        }
        return next;
      });
      yield* Ref.update(elicitationSessions, (current) => {
        const next = new Map(current);
        for (const [elicitationId, owner] of next) {
          if (owner === sessionId) next.set(elicitationId, null);
        }
        return next;
      });
    }),
    terminate,
    termination: Deferred.await(termination),
    isTerminated: Deferred.isDone(termination),
  } satisfies AcpConnection["Service"];
});

export const layer = (
  options: AcpConnectionOptions,
): Layer.Layer<
  AcpConnection,
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> => Layer.effect(AcpConnection, make(options));

const scopeMcpServers = <A extends { readonly mcpServers?: unknown }>(
  payload: A,
): {
  readonly payload: A;
  readonly bindings: ReadonlyArray<AcpConnectionMcpServerBinding>;
} => {
  if (!Array.isArray(payload.mcpServers)) {
    return { payload, bindings: [] };
  }
  const scope = NodeCrypto.randomUUID();
  const bindings: Array<AcpConnectionMcpServerBinding> = [];
  const mcpServers = payload.mcpServers.map((server: unknown) => {
    if (typeof server !== "object" || server === null) return server;
    const record = server as { readonly type?: unknown; readonly serverId?: unknown };
    if (record.type !== "acp" || typeof record.serverId !== "string") return server;
    const serverId = `${record.serverId}:t3-session:${scope}`;
    bindings.push({ serverId, upstreamServerId: record.serverId });
    return { ...record, serverId };
  });
  return {
    payload: { ...payload, mcpServers } as A,
    bindings,
  };
};

export const makeSessionTransport = (
  connection: AcpConnection["Service"],
  callbacks: AcpConnectionSessionCallbacks = {},
): AcpConnectionSessionTransport => {
  const sessionUpdateHandlers: Array<SessionUpdateCallback> = [];
  const elicitationCompleteHandlers: Array<ElicitationCompleteHandler> = [];
  let requestPermission: RequestPermissionHandler | undefined;
  let elicitation: ElicitationHandler | undefined;
  let mcpConnect: McpConnectHandler | undefined;
  let mcpMessage: McpMessageHandler | undefined;
  let mcpDisconnect: McpDisconnectHandler | undefined;
  let mcpNotification: McpNotificationHandler | undefined;
  let readTextFile: ReadTextFileHandler | undefined;
  let writeTextFile: WriteTextFileHandler | undefined;
  let createTerminal: CreateTerminalHandler | undefined;
  let terminalOutput: TerminalOutputHandler | undefined;
  let terminalWaitForExit: TerminalWaitForExitHandler | undefined;
  let terminalKill: TerminalKillHandler | undefined;
  let terminalRelease: TerminalReleaseHandler | undefined;
  let unknownExtRequest: UnknownExtRequestHandler | undefined;
  let unknownExtNotification: UnknownExtNotificationHandler | undefined;
  interface BoundSession {
    readonly sessionId: string;
    readonly mcpBindings: ReadonlyArray<AcpConnectionMcpServerBinding>;
  }
  let boundSession: BoundSession | undefined;

  const methodNotHandled = (method: string) =>
    Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound(method));

  const sessionHandlers: AcpConnectionSessionHandlers = {
    onSessionUpdate: (notification) =>
      Effect.forEach(sessionUpdateHandlers, (handler) => handler(notification), {
        discard: true,
      }),
    onRequestPermission: (request, context) =>
      requestPermission === undefined
        ? Effect.succeed({ outcome: { outcome: "cancelled" } } as const)
        : requestPermission(request, context),
    onElicitation: (request, context) =>
      elicitation === undefined
        ? methodNotHandled("session/elicitation")
        : elicitation(request, context),
    onMcpConnect: (request, context) =>
      mcpConnect === undefined ? methodNotHandled("mcp/connect") : mcpConnect(request, context),
    onMcpMessage: (request, context) =>
      mcpMessage === undefined ? methodNotHandled("mcp/message") : mcpMessage(request, context),
    onMcpDisconnect: (request, context) =>
      mcpDisconnect === undefined
        ? methodNotHandled("mcp/disconnect")
        : mcpDisconnect(request, context),
    onMcpNotification: (notification) =>
      mcpNotification === undefined
        ? methodNotHandled("mcp/notification")
        : mcpNotification(notification),
    onReadTextFile: (request, context) =>
      readTextFile === undefined
        ? methodNotHandled("fs/read_text_file")
        : readTextFile(request, context),
    onWriteTextFile: (request, context) =>
      writeTextFile === undefined
        ? methodNotHandled("fs/write_text_file")
        : writeTextFile(request, context),
    onCreateTerminal: (request, context) =>
      createTerminal === undefined
        ? methodNotHandled("terminal/create")
        : createTerminal(request, context),
    onTerminalOutput: (request, context) =>
      terminalOutput === undefined
        ? methodNotHandled("terminal/output")
        : terminalOutput(request, context),
    onTerminalWaitForExit: (request, context) =>
      terminalWaitForExit === undefined
        ? methodNotHandled("terminal/wait_for_exit")
        : terminalWaitForExit(request, context),
    onTerminalKill: (request, context) =>
      terminalKill === undefined
        ? methodNotHandled("terminal/kill")
        : terminalKill(request, context),
    onTerminalRelease: (request, context) =>
      terminalRelease === undefined
        ? methodNotHandled("terminal/release")
        : terminalRelease(request, context),
    onElicitationComplete: (notification) =>
      Effect.forEach(elicitationCompleteHandlers, (handler) => handler(notification), {
        discard: true,
      }),
    onUnknownExtRequest: (method, params, context) =>
      unknownExtRequest === undefined
        ? methodNotHandled(method)
        : unknownExtRequest(method, params, context),
    onUnknownExtNotification: (method, params) =>
      unknownExtNotification === undefined
        ? methodNotHandled(method)
        : unknownExtNotification(method, params),
    ...(callbacks.onIncomingRequest === undefined
      ? {}
      : { onIncomingRequest: callbacks.onIncomingRequest }),
    ...(callbacks.onOutgoingResponse === undefined
      ? {}
      : { onOutgoingResponse: callbacks.onOutgoingResponse }),
    ...(callbacks.onOutgoingResponseFailure === undefined
      ? {}
      : { onOutgoingResponseFailure: callbacks.onOutgoingResponseFailure }),
  };

  const mcpServerIds = (session: BoundSession) =>
    session.mcpBindings.map((binding) => binding.serverId);

  const registerMcpBindings = (
    bindings: ReadonlyArray<AcpConnectionMcpServerBinding>,
    sessionId?: string,
  ) =>
    bindings.length === 0
      ? Effect.void
      : connection.registerSessionMcpServers(bindings, sessionHandlers, sessionId);

  const unregisterMcpBindings = (bindings: ReadonlyArray<AcpConnectionMcpServerBinding>) =>
    bindings.length === 0
      ? Effect.void
      : connection.unregisterSessionMcpServers(bindings.map((binding) => binding.serverId));

  const activateSession = Effect.fn("AcpConnectionSessionTransport.activateSession")(function* (
    next: BoundSession,
  ) {
    const previous = boundSession;
    boundSession = next;
    yield* connection.registerSession(next.sessionId, sessionHandlers);
    yield* registerMcpBindings(next.mcpBindings, next.sessionId);
    if (previous === undefined) return;
    if (previous.sessionId !== next.sessionId) {
      yield* connection.unregisterSession(previous.sessionId);
    }
    const nextMcpServerIds = new Set(mcpServerIds(next));
    yield* unregisterMcpBindings(
      previous.mcpBindings.filter((binding) => !nextMcpServerIds.has(binding.serverId)),
    );
  });

  const unbindSession = Effect.fn("AcpConnectionSessionTransport.unbindSession")(function* (
    sessionId?: string,
  ) {
    if (boundSession === undefined) return;
    if (sessionId !== undefined && boundSession.sessionId !== sessionId) return;
    const previous = boundSession;
    boundSession = undefined;
    yield* connection.unregisterSession(previous.sessionId);
    yield* unregisterMcpBindings(previous.mcpBindings);
  });

  const setHandler = <A>(name: string, apply: (value: A) => void) =>
    Effect.fn(name)(function* (value: A) {
      yield* Effect.sync(() => apply(value));
    });

  const client = EffectAcpClient.AcpClient.of({
    raw: {
      notifications: Stream.empty,
      request: connection.request,
      notify: connection.notify,
    },
    agent: {
      ...connection.agent,
      initialize: () => connection.initialize(),
      createSession: (payload) => {
        const prepared = scopeMcpServers(payload);
        return registerMcpBindings(prepared.bindings).pipe(
          Effect.andThen(connection.agent.createSession(prepared.payload)),
          Effect.tap((response) =>
            activateSession({
              sessionId: response.sessionId,
              mcpBindings: prepared.bindings,
            }),
          ),
          Effect.onError(() => unregisterMcpBindings(prepared.bindings)),
        );
      },
      loadSession: (payload) => {
        const prepared = scopeMcpServers(payload);
        const previous = boundSession;
        return activateSession({
          sessionId: payload.sessionId,
          mcpBindings: prepared.bindings,
        }).pipe(
          Effect.andThen(connection.agent.loadSession(prepared.payload)),
          Effect.onError(() =>
            previous === undefined ? unbindSession(payload.sessionId) : activateSession(previous),
          ),
        );
      },
      resumeSession: (payload) => {
        const prepared = scopeMcpServers(payload);
        const previous = boundSession;
        return activateSession({
          sessionId: payload.sessionId,
          mcpBindings: prepared.bindings,
        }).pipe(
          Effect.andThen(connection.agent.resumeSession(prepared.payload)),
          Effect.onError(() =>
            previous === undefined ? unbindSession(payload.sessionId) : activateSession(previous),
          ),
        );
      },
      forkSession: (payload) => {
        const prepared = scopeMcpServers(payload);
        return registerMcpBindings(prepared.bindings).pipe(
          Effect.andThen(connection.agent.forkSession(prepared.payload)),
          Effect.tap((response) =>
            activateSession({
              sessionId: response.sessionId,
              mcpBindings: prepared.bindings,
            }),
          ),
          Effect.onError(() => unregisterMcpBindings(prepared.bindings)),
        );
      },
      closeSession: (payload) =>
        connection.agent
          .closeSession(payload)
          .pipe(Effect.tap(() => unbindSession(payload.sessionId))),
      deleteSession: (payload) =>
        connection.agent
          .deleteSession(payload)
          .pipe(Effect.tap(() => unbindSession(payload.sessionId))),
    },
    handleRequestPermission: setHandler(
      "AcpConnectionSessionTransport.handleRequestPermission",
      (handler) => {
        requestPermission = handler;
      },
    ),
    handleElicitation: setHandler("AcpConnectionSessionTransport.handleElicitation", (handler) => {
      elicitation = handler;
    }),
    handleMcpConnect: setHandler("AcpConnectionSessionTransport.handleMcpConnect", (handler) => {
      mcpConnect = handler;
    }),
    handleMcpMessage: setHandler("AcpConnectionSessionTransport.handleMcpMessage", (handler) => {
      mcpMessage = handler;
    }),
    handleMcpDisconnect: setHandler(
      "AcpConnectionSessionTransport.handleMcpDisconnect",
      (handler) => {
        mcpDisconnect = handler;
      },
    ),
    handleMcpNotification: setHandler(
      "AcpConnectionSessionTransport.handleMcpNotification",
      (handler) => {
        mcpNotification = handler;
      },
    ),
    handleReadTextFile: setHandler(
      "AcpConnectionSessionTransport.handleReadTextFile",
      (handler) => {
        readTextFile = handler;
      },
    ),
    handleWriteTextFile: setHandler(
      "AcpConnectionSessionTransport.handleWriteTextFile",
      (handler) => {
        writeTextFile = handler;
      },
    ),
    handleCreateTerminal: setHandler(
      "AcpConnectionSessionTransport.handleCreateTerminal",
      (handler) => {
        createTerminal = handler;
      },
    ),
    handleTerminalOutput: setHandler(
      "AcpConnectionSessionTransport.handleTerminalOutput",
      (handler) => {
        terminalOutput = handler;
      },
    ),
    handleTerminalWaitForExit: setHandler(
      "AcpConnectionSessionTransport.handleTerminalWaitForExit",
      (handler) => {
        terminalWaitForExit = handler;
      },
    ),
    handleTerminalKill: setHandler(
      "AcpConnectionSessionTransport.handleTerminalKill",
      (handler) => {
        terminalKill = handler;
      },
    ),
    handleTerminalRelease: setHandler(
      "AcpConnectionSessionTransport.handleTerminalRelease",
      (handler) => {
        terminalRelease = handler;
      },
    ),
    handleSessionUpdate: setHandler(
      "AcpConnectionSessionTransport.handleSessionUpdate",
      (handler) => {
        sessionUpdateHandlers.push(handler);
      },
    ),
    handleElicitationComplete: setHandler(
      "AcpConnectionSessionTransport.handleElicitationComplete",
      (handler) => {
        elicitationCompleteHandlers.push(handler);
      },
    ),
    handleUnknownExtRequest: setHandler(
      "AcpConnectionSessionTransport.handleUnknownExtRequest",
      (handler) => {
        unknownExtRequest = handler;
      },
    ),
    handleUnknownExtNotification: setHandler(
      "AcpConnectionSessionTransport.handleUnknownExtNotification",
      (handler) => {
        unknownExtNotification = handler;
      },
    ),
    handleExtRequest: Effect.fn("AcpConnectionSessionTransport.handleExtRequest")(function* () {
      yield* Effect.void;
    }),
    handleExtNotification: Effect.fn("AcpConnectionSessionTransport.handleExtNotification")(
      function* () {
        yield* Effect.void;
      },
    ),
  });

  return {
    client,
    termination: connection.termination,
    release: unbindSession(),
  };
};
