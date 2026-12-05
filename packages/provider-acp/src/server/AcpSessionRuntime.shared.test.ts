import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type * as AcpError from "effect-acp/errors";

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
    });
  });

const makeSharedRuntime = (
  connection: AcpConnection.AcpConnection["Service"],
  options: Partial<AcpSessionRuntime.AcpSessionRuntimeOptions> = {},
) =>
  AcpSessionRuntime.make({
    spawn: { command: process.execPath, args: [] },
    cwd: process.cwd(),
    clientInfo: { name: "acp-shared-session-test", version: "1.0.0" },
    transport: AcpConnection.makeSessionTransport(connection),
    ...options,
  });

type RuntimeEvent = AcpSessionRuntime.AcpSessionRuntimeEvent;

const consumeEvents = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  events: Ref.Ref<ReadonlyArray<RuntimeEvent>>,
  onEvent: (event: RuntimeEvent) => Effect.Effect<void> = () => Effect.void,
) =>
  runtime.getEvents().pipe(
    Stream.runForEach((event) =>
      Ref.update(events, (current) => [...current, event]).pipe(Effect.andThen(onEvent(event))),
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
  },
);
