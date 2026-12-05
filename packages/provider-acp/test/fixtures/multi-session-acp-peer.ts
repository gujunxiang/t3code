import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";

import * as AcpAgent from "../../../effect-acp/src/agent.ts";

const sessions = new Map<string, { readonly cwd: string }>();
const heldPrompts = new Map<string, Deferred.Deferred<void>>();
let nextSession = 1;
const exitOnPrompt = process.env.T3_ACP_EXIT_ON_PROMPT;
const elicitOnPrompt = process.env.T3_ACP_ELICIT_ON_PROMPT === "1";

const program = Effect.gen(function* () {
  const agent = yield* AcpAgent.AcpAgent;

  yield* agent.handleInitialize(() => {
    return Effect.succeed({
      protocolVersion: 2,
      capabilities: { session: {} },
      info: { name: "multi-session-peer", version: "1.0.0" },
      authMethods: [],
    });
  });

  yield* agent.handleCreateSession((request) => {
    const sessionId = `sess-${nextSession++}`;
    sessions.set(sessionId, { cwd: request.cwd });
    return Effect.succeed({ sessionId });
  });

  yield* agent.handleLoadSession((request) => {
    sessions.set(request.sessionId, { cwd: request.cwd });
    return Effect.succeed({});
  });

  yield* agent.handleCloseSession((request) => {
    sessions.delete(request.sessionId);
    return Effect.succeed({});
  });

  yield* agent.handleCancel((request) =>
    Effect.gen(function* () {
      const held = heldPrompts.get(request.sessionId);
      if (held === undefined) return;
      yield* agent.client.sessionUpdate({
        sessionId: request.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `cancelled:${request.sessionId}` },
        },
      });
      yield* Deferred.succeed(held, undefined);
    }),
  );

  yield* agent.handlePrompt((request) =>
    Effect.gen(function* () {
      if (exitOnPrompt !== undefined) {
        process.exit(Number(exitOnPrompt));
      }
      const promptText = request.prompt.flatMap((block) =>
        block.type === "text" ? [block.text] : [],
      );
      if (promptText.some((text) => text.includes("hold"))) {
        const released = yield* Deferred.make<void>();
        heldPrompts.set(request.sessionId, released);
        yield* agent.client.sessionUpdate({
          sessionId: request.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `holding:${request.sessionId}` },
          },
        });
        yield* Deferred.await(released);
        heldPrompts.delete(request.sessionId);
        return { stopReason: "cancelled" };
      }
      if (elicitOnPrompt) {
        yield* agent.raw.request("elicitation/create", {
          message: "Input required",
          mode: "form",
          requestId: `elicit-${request.sessionId}`,
          requestedSchema: { type: "object", properties: {} },
        });
      }
      yield* agent.client.sessionUpdate({
        sessionId: request.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `reply:${request.sessionId}` },
        },
      });
      const permission = yield* agent.client.requestPermission({
        sessionId: request.sessionId,
        title: `Approve ${request.sessionId}`,
        toolCall: { toolCallId: `tool-${request.sessionId}`, title: "Test tool" },
        options: [
          { optionId: `allow-${request.sessionId}`, name: "Allow", kind: "allow_once" },
          { optionId: `reject-${request.sessionId}`, name: "Reject", kind: "reject_once" },
        ],
      });
      const selected = permission.outcome.outcome === "selected" ? permission.outcome.optionId : "";
      if (selected !== `allow-${request.sessionId}`) {
        yield* agent.client.sessionUpdate({
          sessionId: request.sessionId,
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" },
        });
        return { stopReason: "cancelled" };
      }
      yield* agent.client.sessionUpdate({
        sessionId: request.sessionId,
        update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
      });
      return { stopReason: "end_turn" };
    }),
  );

  return yield* Effect.never;
});

program.pipe(
  Effect.provide(Layer.provide(AcpAgent.layerStdio(), NodeServices.layer)),
  NodeRuntime.runMain,
);
