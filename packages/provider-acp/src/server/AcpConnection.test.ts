import * as Path from "effect/Path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";

import * as AcpConnection from "./AcpConnection.ts";
import type * as AcpError from "effect-acp/errors";

interface LoggedRequest {
  readonly method: string;
  readonly status: "started" | "succeeded" | "failed";
}

interface ConnectionTestOptions {
  readonly env?: Record<string, string>;
}

const makeConnectionLayer = (
  logs: Ref.Ref<ReadonlyArray<LoggedRequest>>,
  options: ConnectionTestOptions = {},
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const packageRoot = path.join(import.meta.dirname, "../..");
    return AcpConnection.layer({
      spawn: {
        command: process.execPath,
        args: [path.join(packageRoot, "test/fixtures/multi-session-acp-peer.ts")],
        cwd: packageRoot,
        ...(options.env === undefined
          ? {}
          : { env: { ...process.env, ...options.env }, extendEnv: true }),
      },
      clientInfo: { name: "acp-connection-test", version: "1.0.0" },
      clientCapabilities: { elicitation: { form: {} } },
      requestLogger: (event) =>
        Ref.update(logs, (current) => [...current, { method: event.method, status: event.status }]),
    });
  });

it.layer(NodeServices.layer)("AcpConnection", (it) => {
  it.effect("initializes once and routes two sessions without cross-talk", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const logs = yield* Ref.make<ReadonlyArray<LoggedRequest>>([]);
        const layer = yield* makeConnectionLayer(logs);
        yield* Effect.gen(function* () {
          const connection = yield* AcpConnection.AcpConnection;

          const firstInitialize = yield* connection.initialize();
          const secondInitialize = yield* connection.initialize();
          assert.strictEqual(firstInitialize, secondInitialize);

          const alpha = yield* connection.agent.createSession({
            cwd: "/tmp/alpha",
            mcpServers: [],
          });
          const beta = yield* connection.agent.createSession({
            cwd: "/tmp/beta",
            mcpServers: [],
          });
          assert.notEqual(alpha.sessionId, beta.sessionId);

          const alphaText = yield* Deferred.make<string>();
          const betaText = yield* Deferred.make<string>();
          const alphaPermission = yield* Deferred.make<string>();
          const betaPermission = yield* Deferred.make<string>();

          yield* connection.registerSession(alpha.sessionId, {
            onSessionUpdate: (notification) =>
              notification.sessionId === alpha.sessionId
                ? Deferred.succeed(
                    alphaText,
                    notification.update.sessionUpdate === "agent_message_chunk"
                      ? notification.update.content.type === "text"
                        ? notification.update.content.text
                        : ""
                      : "",
                  ).pipe(Effect.asVoid)
                : Effect.die("alpha handler received another session"),
            onRequestPermission: (request) =>
              Deferred.succeed(alphaPermission, request.sessionId).pipe(
                Effect.as({
                  outcome: { outcome: "selected", optionId: `allow-${request.sessionId}` },
                }),
              ),
          });
          yield* connection.registerSession(beta.sessionId, {
            onSessionUpdate: (notification) =>
              notification.sessionId === beta.sessionId
                ? Deferred.succeed(
                    betaText,
                    notification.update.sessionUpdate === "agent_message_chunk"
                      ? notification.update.content.type === "text"
                        ? notification.update.content.text
                        : ""
                      : "",
                  ).pipe(Effect.asVoid)
                : Effect.die("beta handler received another session"),
            onRequestPermission: (request) =>
              Deferred.succeed(betaPermission, request.sessionId).pipe(
                Effect.as({
                  outcome: { outcome: "selected", optionId: `allow-${request.sessionId}` },
                }),
              ),
          });

          const [alphaResult, betaResult] = yield* Effect.all(
            [
              connection.agent.prompt({
                sessionId: alpha.sessionId,
                prompt: [{ type: "text", text: "alpha" }],
              }),
              connection.agent.prompt({
                sessionId: beta.sessionId,
                prompt: [{ type: "text", text: "beta" }],
              }),
            ],
            { concurrency: "unbounded" },
          );
          assert.equal(alphaResult.stopReason, "end_turn");
          assert.equal(betaResult.stopReason, "end_turn");
          assert.equal(yield* Deferred.await(alphaText), `reply:${alpha.sessionId}`);
          assert.equal(yield* Deferred.await(betaText), `reply:${beta.sessionId}`);
          assert.equal(yield* Deferred.await(alphaPermission), alpha.sessionId);
          assert.equal(yield* Deferred.await(betaPermission), beta.sessionId);

          yield* connection.agent.closeSession({ sessionId: alpha.sessionId });
          yield* connection.unregisterSession(alpha.sessionId);
          const betaAfterSiblingClose = yield* connection.agent.prompt({
            sessionId: beta.sessionId,
            prompt: [{ type: "text", text: "still here" }],
          });
          assert.equal(betaAfterSiblingClose.stopReason, "end_turn");

          const initializeStarts = (yield* Ref.get(logs)).filter(
            (event) => event.method === "initialize" && event.status === "started",
          );
          assert.equal(initializeStarts.length, 1);
        }).pipe(Effect.provide(layer));
      }),
    ),
  );

  it.effect("fails an unknown session instead of routing to a registered one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const logs = yield* Ref.make<ReadonlyArray<LoggedRequest>>([]);
        const layer = yield* makeConnectionLayer(logs);
        yield* Effect.gen(function* () {
          const connection = yield* AcpConnection.AcpConnection;
          const session = yield* connection.agent.createSession({
            cwd: "/tmp/known",
            mcpServers: [],
          });
          let permissionCalls = 0;
          yield* connection.registerSession(session.sessionId, {
            onRequestPermission: () =>
              Effect.sync(() => {
                permissionCalls += 1;
                return { outcome: { outcome: "selected", optionId: "allow" } } as const;
              }),
          });

          const result = yield* connection.agent
            .prompt({
              sessionId: "sess-missing",
              prompt: [{ type: "text", text: "unknown" }],
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(result));
          assert.equal(permissionCalls, 0);
        }).pipe(Effect.provide(layer));
      }),
    ),
  );

  it.effect("routes a request-scoped elicitation to the only registered session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const logs = yield* Ref.make<ReadonlyArray<LoggedRequest>>([]);
        const layer = yield* makeConnectionLayer(logs, {
          env: { T3_ACP_ELICIT_ON_PROMPT: "1" },
        });
        yield* Effect.gen(function* () {
          const connection = yield* AcpConnection.AcpConnection;
          const session = yield* connection.agent.createSession({
            cwd: "/tmp/known",
            mcpServers: [],
          });
          let elicited = false;
          yield* connection.registerSession(session.sessionId, {
            onElicitation: (request) =>
              Effect.sync(() => {
                elicited = true;
                assert.notProperty(request, "sessionId");
                return { action: "decline" } as const;
              }),
            onRequestPermission: (request) =>
              Effect.succeed({
                outcome: { outcome: "selected", optionId: `allow-${request.sessionId}` },
              } as const),
          });

          const result = yield* connection.agent.prompt({
            sessionId: session.sessionId,
            prompt: [{ type: "text", text: "elicit" }],
          });
          assert.equal(result.stopReason, "end_turn");
          assert.isTrue(elicited);
        }).pipe(Effect.provide(layer));
      }),
    ),
  );

  it.effect("reports one termination to every registered session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const logs = yield* Ref.make<ReadonlyArray<LoggedRequest>>([]);
        const layer = yield* makeConnectionLayer(logs);
        yield* Effect.gen(function* () {
          const connection = yield* AcpConnection.AcpConnection;
          const alpha = yield* connection.agent.createSession({
            cwd: "/tmp/alpha",
            mcpServers: [],
          });
          const beta = yield* connection.agent.createSession({
            cwd: "/tmp/beta",
            mcpServers: [],
          });
          const alphaTermination = yield* Deferred.make<AcpError.AcpError>();
          const betaTermination = yield* Deferred.make<AcpError.AcpError>();
          yield* connection.registerSession(alpha.sessionId, {
            onTermination: (error) => Deferred.succeed(alphaTermination, error).pipe(Effect.asVoid),
          });
          yield* connection.registerSession(beta.sessionId, {
            onTermination: (error) => Deferred.succeed(betaTermination, error).pipe(Effect.asVoid),
          });

          yield* connection.terminate();
          const alphaError = yield* Deferred.await(alphaTermination);
          const betaError = yield* Deferred.await(betaTermination);
          assert.strictEqual(alphaError, betaError);
        }).pipe(Effect.provide(layer));
      }),
    ),
  );

  it.effect.each([0, 17])("reports process exit code %s to every registered session", (exitCode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const logs = yield* Ref.make<ReadonlyArray<LoggedRequest>>([]);
        const layer = yield* makeConnectionLayer(logs, {
          env: { T3_ACP_EXIT_ON_PROMPT: String(exitCode) },
        });
        yield* Effect.gen(function* () {
          const connection = yield* AcpConnection.AcpConnection;
          const alpha = yield* connection.agent.createSession({
            cwd: "/tmp/alpha",
            mcpServers: [],
          });
          const beta = yield* connection.agent.createSession({
            cwd: "/tmp/beta",
            mcpServers: [],
          });
          const alphaTermination = yield* Deferred.make<AcpError.AcpError>();
          const betaTermination = yield* Deferred.make<AcpError.AcpError>();
          yield* connection.registerSession(alpha.sessionId, {
            onTermination: (error) => Deferred.succeed(alphaTermination, error).pipe(Effect.asVoid),
          });
          yield* connection.registerSession(beta.sessionId, {
            onTermination: (error) => Deferred.succeed(betaTermination, error).pipe(Effect.asVoid),
          });

          const promptExit = yield* connection.agent
            .prompt({
              sessionId: alpha.sessionId,
              prompt: [{ type: "text", text: "exit" }],
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(promptExit));

          const alphaError = yield* Deferred.await(alphaTermination);
          const betaError = yield* Deferred.await(betaTermination);
          assert.strictEqual(alphaError, betaError);
          assert.equal(alphaError._tag, "AcpProcessExitedError");
          if (alphaError._tag === "AcpProcessExitedError") {
            assert.equal(alphaError.code, exitCode);
          }
        }).pipe(Effect.provide(layer));
      }),
    ),
  );
});
