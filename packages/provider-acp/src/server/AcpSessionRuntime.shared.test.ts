import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type * as AcpError from "effect-acp/errors";
import * as EffectAcpErrors from "effect-acp/errors";

import * as AcpConnection from "./AcpConnection.ts";
import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";

const makeConnectionLayer = (environment: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const packageRoot = path.join(import.meta.dirname, "../..");
    return AcpConnection.layer({
      spawn: {
        command: process.execPath,
        args: [path.join(packageRoot, "test/fixtures/multi-session-acp-peer.ts")],
        cwd: packageRoot,
        env: { ...process.env, ...environment },
      },
      clientInfo: { name: "acp-shared-session-test", version: "1.0.0" },
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        elicitation: { form: {} },
      },
    });
  });

const makeSharedRuntime = (
  connection: AcpConnection.AcpConnection["Service"],
  options: Partial<AcpSessionRuntime.AcpSessionRuntimeOptions> = {},
  callbacks: AcpConnection.AcpConnectionSessionCallbacks = {},
) =>
  AcpSessionRuntime.make({
    spawn: { command: process.execPath, args: [] },
    cwd: process.cwd(),
    clientInfo: { name: "acp-shared-session-test", version: "1.0.0" },
    transport: AcpConnection.makeSessionTransport(connection, callbacks),
    ...options,
  });

const makeResponseLifecycle = () =>
  Effect.gen(function* () {
    const log = yield* Ref.make<ReadonlyArray<string>>([]);
    const requestMethods = new Map<string, string>();
    return {
      log,
      callbacks: {
        onIncomingRequest: (requestId: string, method: string) =>
          Effect.sync(() => requestMethods.set(requestId, method)).pipe(
            Effect.andThen(Ref.update(log, (current) => [...current, `in:${method}`])),
            Effect.asVoid,
          ),
        onOutgoingResponse: (requestId: string) =>
          Effect.sync(() => requestMethods.get(requestId)).pipe(
            Effect.flatMap((method) => {
              requestMethods.delete(requestId);
              return Ref.update(log, (current) => [...current, `out:${method ?? "unknown"}`]);
            }),
            Effect.asVoid,
          ),
        onOutgoingResponseFailure: (requestId: string) =>
          Effect.sync(() => requestMethods.get(requestId)).pipe(
            Effect.flatMap((method) => {
              requestMethods.delete(requestId);
              return Ref.update(log, (current) => [...current, `failure:${method ?? "unknown"}`]);
            }),
            Effect.asVoid,
          ),
      },
    };
  });

type RuntimeEvent = AcpSessionRuntime.AcpSessionRuntimeEvent;

const consumeEvents = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  events: Ref.Ref<ReadonlyArray<RuntimeEvent>>,
  onEvent: (event: RuntimeEvent) => Effect.Effect<void> = () => Effect.void,
) =>
  runtime.getEvents().pipe(
    Stream.runForEach((event) =>
      Ref.update(events, (current) => [...current, event]).pipe(
        Effect.andThen(
          event._tag === "EventStreamBarrier"
            ? Deferred.succeed(event.acknowledge, undefined)
            : onEvent(event),
        ),
      ),
    ),
    Effect.forkChild,
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "AcpSessionRuntime shared connection",
  (it) => {
    it.effect("routes prompts, updates, and cancels to the owning session", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const layer = yield* makeConnectionLayer();
          yield* Effect.gen(function* () {
            const connection = yield* AcpConnection.AcpConnection;
            const alphaHolding = yield* Deferred.make<void>();
            const alphaCancelled = yield* Deferred.make<void>();
            const alphaEvents = yield* Ref.make<ReadonlyArray<RuntimeEvent>>([]);
            const betaEvents = yield* Ref.make<ReadonlyArray<RuntimeEvent>>([]);
            const alpha = yield* makeSharedRuntime(connection);
            const beta = yield* makeSharedRuntime(connection);
            yield* alpha.handleRequestPermission((request) =>
              Effect.succeed({
                outcome: { outcome: "selected", optionId: `allow-${request.sessionId}` },
              } as const),
            );
            yield* beta.handleRequestPermission((request) =>
              Effect.succeed({
                outcome: { outcome: "selected", optionId: `allow-${request.sessionId}` },
              } as const),
            );
            yield* consumeEvents(alpha, alphaEvents, (event) => {
              if (event._tag !== "ContentDelta") return Effect.void;
              if (event.text.startsWith("holding:")) {
                return Deferred.succeed(alphaHolding, undefined).pipe(Effect.asVoid);
              }
              if (event.text.startsWith("cancelled:")) {
                return Deferred.succeed(alphaCancelled, undefined).pipe(Effect.asVoid);
              }
              return Effect.void;
            });
            yield* consumeEvents(beta, betaEvents);

            const alphaStarted = yield* alpha.start();
            const betaStarted = yield* beta.start();
            assert.notEqual(alphaStarted.sessionId, betaStarted.sessionId);

            const alphaPrompt = yield* alpha
              .prompt({ prompt: [{ type: "text", text: "hold" }] })
              .pipe(Effect.forkChild);
            const betaPrompt = yield* beta
              .prompt({ prompt: [{ type: "text", text: "beta" }] })
              .pipe(Effect.forkChild);
            yield* Deferred.await(alphaHolding);
            yield* alpha.cancel;

            const alphaResult = yield* Fiber.join(alphaPrompt);
            const betaResult = yield* Fiber.join(betaPrompt);
            yield* Deferred.await(alphaCancelled);
            assert.equal(alphaResult.stopReason, "cancelled");
            assert.equal(betaResult.stopReason, "end_turn");

            const alphaText = JSON.stringify(yield* Ref.get(alphaEvents));
            const betaText = JSON.stringify(yield* Ref.get(betaEvents));
            assert.include(alphaText, `holding:${alphaStarted.sessionId}`);
            assert.include(alphaText, `cancelled:${alphaStarted.sessionId}`);
            assert.notInclude(alphaText, `reply:${betaStarted.sessionId}`);
            assert.include(betaText, `reply:${betaStarted.sessionId}`);
            assert.notInclude(betaText, `holding:${alphaStarted.sessionId}`);
            assert.notInclude(betaText, `cancelled:${alphaStarted.sessionId}`);
          }).pipe(Effect.provide(layer));
        }),
      ),
    );

    it.effect("reports one process exit to every attached runtime", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const layer = yield* makeConnectionLayer({ T3_ACP_EXIT_ON_PROMPT: "17" });
          yield* Effect.gen(function* () {
            const connection = yield* AcpConnection.AcpConnection;
            const alphaTermination = yield* Deferred.make<AcpError.AcpError>();
            const betaTermination = yield* Deferred.make<AcpError.AcpError>();
            const alpha = yield* makeSharedRuntime(connection, {
              onTermination: (error) =>
                Deferred.succeed(alphaTermination, error).pipe(Effect.asVoid),
            });
            const beta = yield* makeSharedRuntime(connection, {
              onTermination: (error) =>
                Deferred.succeed(betaTermination, error).pipe(Effect.asVoid),
            });
            yield* alpha.start();
            yield* beta.start();

            const promptExit = yield* alpha
              .prompt({ prompt: [{ type: "text", text: "exit" }] })
              .pipe(Effect.exit);
            assert.isTrue(Exit.isFailure(promptExit));

            const alphaError = yield* Deferred.await(alphaTermination);
            const betaError = yield* Deferred.await(betaTermination);
            assert.strictEqual(alphaError, betaError);
            assert.equal(alphaError._tag, "AcpProcessExitedError");
            if (alphaError._tag === "AcpProcessExitedError") {
              assert.equal(alphaError.code, 17);
            }
          }).pipe(Effect.provide(layer));
        }),
      ),
    );

    it.effect("routes workspace, permission, elicitation, file, terminal, and MCP requests", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const layer = yield* makeConnectionLayer();
          yield* Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fileSystem.makeTempDirectoryScoped({
              prefix: "t3-acp-shared-routing-",
            });
            const alphaDirectory = path.join(root, "alpha");
            const betaDirectory = path.join(root, "beta");
            const alphaRoot = path.join(root, "alpha-extra");
            const betaRoot = path.join(root, "beta-extra");
            yield* fileSystem.makeDirectory(alphaDirectory, { recursive: true });
            yield* fileSystem.makeDirectory(betaDirectory, { recursive: true });
            yield* fileSystem.writeFileString(
              path.join(alphaDirectory, "input.txt"),
              "alpha-input",
            );
            yield* fileSystem.writeFileString(path.join(betaDirectory, "input.txt"), "beta-input");
            yield* fileSystem.writeFileString(path.join(root, "secret.txt"), "shared-secret");

            const connection = yield* AcpConnection.AcpConnection;
            const alphaEvents = yield* Ref.make<ReadonlyArray<RuntimeEvent>>([]);
            const betaEvents = yield* Ref.make<ReadonlyArray<RuntimeEvent>>([]);
            const alphaSeen = yield* Ref.make<ReadonlyArray<string>>([]);
            const betaSeen = yield* Ref.make<ReadonlyArray<string>>([]);
            const alphaLifecycle = yield* makeResponseLifecycle();
            const betaLifecycle = yield* makeResponseLifecycle();
            const mcpServer = {
              type: "acp" as const,
              name: "t3-code",
              serverId: "t3-code",
            };
            const handlers = (
              label: string,
              cwd: string,
              seen: Ref.Ref<ReadonlyArray<string>>,
            ) => ({
              onRequestPermission: () =>
                Ref.update(seen, (current) => [...current, "permission"]).pipe(
                  Effect.as({
                    outcome: { outcome: "selected", optionId: "accept" },
                  } as const),
                ),
              onElicitation: () =>
                Ref.update(seen, (current) => [...current, "elicitation"]).pipe(
                  Effect.as({ action: "decline" } as const),
                ),
              onReadTextFile: (request: { readonly path: string }) => {
                const inside = request.path === cwd || request.path.startsWith(`${cwd}/`);
                return Ref.update(seen, (current) => [
                  ...current,
                  `read:${inside ? "in" : "out"}`,
                ]).pipe(
                  Effect.andThen(
                    inside
                      ? fileSystem.readFileString(request.path).pipe(
                          Effect.orDie,
                          Effect.map((content) => ({ content })),
                        )
                      : Effect.fail(
                          EffectAcpErrors.AcpRequestError.internalError(
                            `Path is outside ${label}'s workspace`,
                          ),
                        ),
                  ),
                );
              },
              onWriteTextFile: (request: { readonly path: string; readonly content: string }) => {
                const inside = request.path === cwd || request.path.startsWith(`${cwd}/`);
                return Ref.update(seen, (current) => [
                  ...current,
                  `write:${inside ? "in" : "out"}`,
                ]).pipe(
                  Effect.andThen(
                    inside
                      ? fileSystem.writeFileString(request.path, request.content).pipe(Effect.orDie)
                      : Effect.fail(
                          EffectAcpErrors.AcpRequestError.internalError(
                            `Path is outside ${label}'s workspace`,
                          ),
                        ),
                  ),
                );
              },
              onCreateTerminal: (request: { readonly cwd?: string | null }) =>
                Ref.update(seen, (current) => [...current, "terminal"]).pipe(
                  Effect.as({ terminalId: `${label}:${request.cwd ?? "none"}` }),
                ),
              onTerminalOutput: () =>
                Ref.update(seen, (current) => [...current, "terminal-output"]).pipe(
                  Effect.as({ output: "", truncated: false }),
                ),
              onMcpConnect: (request: { readonly serverId: string }) =>
                Ref.update(seen, (current) => [...current, `mcp-connect:${request.serverId}`]).pipe(
                  Effect.as({ connectionId: `${label}:${request.serverId}` }),
                ),
              onMcpMessage: (request: { readonly connectionId: string }) =>
                Ref.update(seen, (current) => [
                  ...current,
                  `mcp-message:${request.connectionId}`,
                ]).pipe(Effect.as({ label, connectionId: request.connectionId })),
              onMcpNotification: (request: { readonly connectionId: string }) =>
                Ref.update(seen, (current) => [
                  ...current,
                  `mcp-notification:${request.connectionId}`,
                ]),
              onMcpDisconnect: (request: { readonly connectionId: string }) =>
                Ref.update(seen, (current) => [
                  ...current,
                  `mcp-disconnect:${request.connectionId}`,
                ]).pipe(Effect.as({})),
              onUnknownExtRequest: (method: string, params: unknown) =>
                Ref.update(seen, (current) => [...current, `extension:${method}`]).pipe(
                  Effect.as({ label, method, params }),
                ),
              onUnknownExtNotification: (method: string, params: unknown) =>
                Ref.update(seen, (current) => [
                  ...current,
                  `extension-notification:${method}:${JSON.stringify(params)}`,
                ]),
            });
            const alpha = yield* makeSharedRuntime(
              connection,
              {
                cwd: alphaDirectory,
                extraRoots: [alphaRoot],
                mcpServers: [mcpServer],
                clientCapabilities: {
                  fs: { readTextFile: true, writeTextFile: true },
                  terminal: true,
                  elicitation: { form: {} },
                },
              },
              alphaLifecycle.callbacks,
            );
            const beta = yield* makeSharedRuntime(
              connection,
              {
                cwd: betaDirectory,
                extraRoots: [betaRoot],
                mcpServers: [mcpServer],
                clientCapabilities: {
                  fs: { readTextFile: true, writeTextFile: true },
                  terminal: true,
                  elicitation: { form: {} },
                },
              },
              betaLifecycle.callbacks,
            );
            const alphaHandlers = handlers("alpha", alphaDirectory, alphaSeen);
            const betaHandlers = handlers("beta", betaDirectory, betaSeen);
            yield* alpha.handleRequestPermission(alphaHandlers.onRequestPermission);
            yield* beta.handleRequestPermission(betaHandlers.onRequestPermission);
            yield* alpha.handleElicitation(alphaHandlers.onElicitation);
            yield* beta.handleElicitation(betaHandlers.onElicitation);
            yield* alpha.handleReadTextFile(alphaHandlers.onReadTextFile);
            yield* beta.handleReadTextFile(betaHandlers.onReadTextFile);
            yield* alpha.handleWriteTextFile(alphaHandlers.onWriteTextFile);
            yield* beta.handleWriteTextFile(betaHandlers.onWriteTextFile);
            yield* alpha.handleCreateTerminal(alphaHandlers.onCreateTerminal);
            yield* beta.handleCreateTerminal(betaHandlers.onCreateTerminal);
            yield* alpha.handleTerminalOutput(alphaHandlers.onTerminalOutput);
            yield* beta.handleTerminalOutput(betaHandlers.onTerminalOutput);
            yield* alpha.handleMcpConnect(alphaHandlers.onMcpConnect);
            yield* beta.handleMcpConnect(betaHandlers.onMcpConnect);
            yield* alpha.handleMcpMessage(alphaHandlers.onMcpMessage);
            yield* beta.handleMcpMessage(betaHandlers.onMcpMessage);
            yield* alpha.handleMcpNotification(alphaHandlers.onMcpNotification);
            yield* beta.handleMcpNotification(betaHandlers.onMcpNotification);
            yield* alpha.handleMcpDisconnect(alphaHandlers.onMcpDisconnect);
            yield* beta.handleMcpDisconnect(betaHandlers.onMcpDisconnect);
            yield* alpha.handleUnknownExtRequest(alphaHandlers.onUnknownExtRequest);
            yield* beta.handleUnknownExtRequest(betaHandlers.onUnknownExtRequest);
            yield* alpha.handleUnknownExtNotification(alphaHandlers.onUnknownExtNotification);
            yield* beta.handleUnknownExtNotification(betaHandlers.onUnknownExtNotification);

            yield* consumeEvents(alpha, alphaEvents);
            yield* consumeEvents(beta, betaEvents);
            const alphaStarted = yield* alpha.start();
            const betaStarted = yield* beta.start();
            assert.notEqual(alphaStarted.sessionId, betaStarted.sessionId);
            yield* Effect.all(
              [
                alpha.prompt({ prompt: [{ type: "text", text: "security" }] }),
                beta.prompt({ prompt: [{ type: "text", text: "security" }] }),
              ],
              { concurrency: "unbounded" },
            );
            yield* alpha.drainEvents;
            yield* beta.drainEvents;

            const alphaText = JSON.stringify(yield* Ref.get(alphaEvents));
            const betaText = JSON.stringify(yield* Ref.get(betaEvents));
            assert.include(alphaText, `workspace:${alphaDirectory}`);
            assert.include(alphaText, `roots:${alphaRoot}`);
            assert.include(alphaText, "permission:accept");
            assert.include(alphaText, "elicitation:decline");
            assert.include(alphaText, "read:alpha-input");
            assert.include(alphaText, "deniedRead:true");
            assert.include(alphaText, "unknownRead:true");
            assert.include(alphaText, "unknownPermission:true");
            assert.include(alphaText, "unknownElicitation:true");
            assert.include(alphaText, "ambiguousElicitation:true");
            assert.include(alphaText, `extension:{\\"label\\":\\"alpha\\"`);
            assert.include(alphaText, "unknownExtension:true");
            assert.include(alphaText, "ambiguousExtension:true");
            assert.include(alphaText, "mcpConnect:true");
            assert.include(alphaText, "unknownMcpServer:true");
            assert.include(alphaText, "mcpDisconnect:true");
            assert.notInclude(alphaText, `workspace:${betaDirectory}`);
            assert.notInclude(alphaText, `roots:${betaRoot}`);
            assert.notInclude(alphaText, betaStarted.sessionId);

            assert.include(betaText, `workspace:${betaDirectory}`);
            assert.include(betaText, `roots:${betaRoot}`);
            assert.include(betaText, "permission:accept");
            assert.include(betaText, "elicitation:decline");
            assert.include(betaText, "read:beta-input");
            assert.include(betaText, "deniedRead:true");
            assert.include(betaText, "unknownRead:true");
            assert.include(betaText, "unknownPermission:true");
            assert.include(betaText, "unknownElicitation:true");
            assert.include(betaText, "ambiguousElicitation:true");
            assert.include(betaText, `extension:{\\"label\\":\\"beta\\"`);
            assert.include(betaText, "unknownExtension:true");
            assert.include(betaText, "ambiguousExtension:true");
            assert.include(betaText, "mcpConnect:true");
            assert.include(betaText, "unknownMcpServer:true");
            assert.include(betaText, "mcpDisconnect:true");
            assert.notInclude(betaText, `workspace:${alphaDirectory}`);
            assert.notInclude(betaText, `roots:${alphaRoot}`);
            assert.notInclude(betaText, alphaStarted.sessionId);

            const alphaLog = yield* Ref.get(alphaSeen);
            const betaLog = yield* Ref.get(betaSeen);
            assert.include(alphaLog, "permission");
            assert.include(alphaLog, "elicitation");
            assert.include(alphaLog, "read:in");
            assert.include(alphaLog, "read:out");
            assert.include(alphaLog, "write:in");
            assert.include(alphaLog, "terminal");
            assert.include(alphaLog, "terminal-output");
            assert.include(alphaLog, "mcp-connect:t3-code");
            assert.include(alphaLog, "mcp-message:alpha:t3-code");
            assert.include(alphaLog, "mcp-notification:alpha:t3-code");
            assert.include(alphaLog, "mcp-disconnect:alpha:t3-code");
            assert.include(alphaLog, "extension:_kiro/security/check");
            assert.include(
              alphaLog,
              `extension-notification:_kiro/security/notification:${JSON.stringify({
                sessionId: alphaStarted.sessionId,
                value: alphaStarted.sessionId,
              })}`,
            );
            const alphaNotifications = alphaLog.filter((entry) =>
              entry.startsWith("extension-notification:"),
            );
            const betaNotifications = betaLog.filter((entry) =>
              entry.startsWith("extension-notification:"),
            );
            assert.lengthOf(alphaNotifications, 1);
            assert.lengthOf(betaNotifications, 1);
            assert.include(alphaNotifications[0], alphaStarted.sessionId);
            assert.include(betaNotifications[0], betaStarted.sessionId);
            assert.include(betaLog, "mcp-connect:t3-code");
            assert.include(betaLog, "mcp-message:beta:t3-code");
            assert.include(betaLog, "mcp-notification:beta:t3-code");
            assert.include(betaLog, "mcp-disconnect:beta:t3-code");
            assert.include(betaLog, "extension:_kiro/security/check");

            const alphaResponseLog = yield* Ref.get(alphaLifecycle.log);
            const betaResponseLog = yield* Ref.get(betaLifecycle.log);
            assert.include(alphaResponseLog, "in:mcp/connect");
            assert.include(alphaResponseLog, "out:mcp/connect");
            assert.include(alphaResponseLog, "in:mcp/message");
            assert.include(alphaResponseLog, "out:mcp/message");
            assert.include(alphaResponseLog, "in:mcp/disconnect");
            assert.include(alphaResponseLog, "out:mcp/disconnect");
            assert.include(alphaResponseLog, "in:_kiro/security/check");
            assert.include(alphaResponseLog, "out:_kiro/security/check");
            assert.include(betaResponseLog, "in:mcp/connect");
            assert.include(betaResponseLog, "out:mcp/connect");
            assert.include(betaResponseLog, "in:mcp/message");
            assert.include(betaResponseLog, "out:mcp/message");
            assert.include(betaResponseLog, "in:mcp/disconnect");
            assert.include(betaResponseLog, "out:mcp/disconnect");
            assert.include(betaResponseLog, "in:_kiro/security/check");
            assert.include(betaResponseLog, "out:_kiro/security/check");

            assert.equal(
              yield* fileSystem.readFileString(path.join(alphaDirectory, "output.txt")),
              `written:${alphaStarted.sessionId}`,
            );
            assert.equal(
              yield* fileSystem.readFileString(path.join(betaDirectory, "output.txt")),
              `written:${betaStarted.sessionId}`,
            );
            assert.equal(
              yield* fileSystem.readFileString(path.join(root, "secret.txt")),
              "shared-secret",
            );
          }).pipe(Effect.provide(layer));
        }),
      ),
    );
  },
);
