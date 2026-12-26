// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-json-in-effect -- Peer fixture spawns a detached listener process and prints raw JSON payloads in diagnostics.
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";

import * as AcpAgent from "../../../effect-acp/src/agent.ts";

interface PeerSession {
  readonly cwd: string;
  readonly additionalDirectories: ReadonlyArray<string>;
  readonly mcpServerId?: string;
}

const sessions = new Map<string, PeerSession>();
const heldPrompts = new Map<string, Deferred.Deferred<void>>();
const listeners = new Map<string, NodeChildProcess.ChildProcess>();
let nextSession = 1;
const exitOnPrompt = process.env.T3_ACP_EXIT_ON_PROMPT;
const elicitOnPrompt = process.env.T3_ACP_ELICIT_ON_PROMPT === "1";

const sessionMcpServerId = (servers: unknown): string | undefined => {
  if (!Array.isArray(servers)) return undefined;
  for (const server of servers) {
    if (typeof server !== "object" || server === null) continue;
    const record = server as { readonly type?: unknown; readonly serverId?: unknown };
    if (record.type === "acp" && typeof record.serverId === "string") return record.serverId;
  }
  return undefined;
};

const peerSession = (
  cwd: string,
  additionalDirectories: ReadonlyArray<string> | undefined,
  mcpServers: unknown,
): PeerSession => {
  const mcpServerId = sessionMcpServerId(mcpServers);
  return {
    cwd,
    additionalDirectories: additionalDirectories ?? [],
    ...(mcpServerId === undefined ? {} : { mcpServerId }),
  };
};

const startSessionListener = (sessionId: string) =>
  Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [
            "-e",
            [
              'const net = require("node:net");',
              "const server = net.createServer((socket) => socket.end('ok'));",
              'server.listen(0, "127.0.0.1", () => {',
              "  console.log(JSON.stringify({ port: server.address().port, alias: process.env.COPILOT_AGENT_SESSION_ID, t3Thread: process.env.T3CODE_THREAD_ID ?? null }));",
              "});",
            ].join(""),
          ],
          {
            detached: true,
            env: {
              ...Object.fromEntries(
                Object.entries(process.env).filter(([key]) => key !== "T3CODE_THREAD_ID"),
              ),
              COPILOT_AGENT_SESSION_ID: sessionId,
            },
            stdio: ["ignore", "pipe", "inherit"],
          },
        );
        listeners.set(sessionId, child);
        let stdout = "";
        child.stdout!.on("data", (chunk) => {
          stdout += String(chunk);
          const newline = stdout.indexOf("\n");
          if (newline < 0) return;
          const payload = JSON.parse(stdout.slice(0, newline)) as {
            readonly port: number;
            readonly alias: string;
            readonly t3Thread: string | null;
          };
          child.stdout!.destroy();
          child.unref();
          if (payload.alias !== sessionId || payload.t3Thread !== null) {
            reject(new Error(`Unexpected listener environment: ${JSON.stringify(payload)}`));
            return;
          }
          resolve(payload.port);
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          if (child.stdout !== null && child.stdout.readable) {
            reject(new Error(`Listener exited before readiness (code ${code})`));
          }
        });
      }),
  );

const program = Effect.gen(function* () {
  const agent = yield* AcpAgent.AcpAgent;

  yield* agent.handleInitialize(() => {
    return Effect.succeed({
      protocolVersion: 2,
      capabilities: { session: { additionalDirectories: {} } },
      info: {
        name: "multi-session-peer",
        version: process.env.T3_ACP_PEER_VERSION ?? "1.0.124",
      },
      authMethods: [],
    });
  });

  yield* agent.handleCreateSession((request) => {
    const sessionId = `sess-${nextSession++}`;
    sessions.set(
      sessionId,
      peerSession(request.cwd, request.additionalDirectories, request.mcpServers),
    );
    return Effect.succeed({ sessionId });
  });

  yield* agent.handleLoadSession((request) => {
    sessions.set(
      request.sessionId,
      peerSession(request.cwd, request.additionalDirectories, request.mcpServers),
    );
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
        block.type === "text" && typeof block.text === "string" ? [block.text] : [],
      );
      if (promptText.some((text) => text.includes("crash"))) {
        process.exit(17);
      }
      if (promptText.some((text) => text.includes("security"))) {
        const session = sessions.get(request.sessionId);
        if (session === undefined) return {};
        const checks: string[] = [
          `workspace:${session.cwd}`,
          `roots:${session.additionalDirectories.join(",")}`,
          ...(session.mcpServerId === undefined ? [] : [`mcpServer:${session.mcpServerId}`]),
        ];
        const permission = yield* agent.client.requestPermission({
          sessionId: request.sessionId,
          title: `Security ${request.sessionId}`,
          subject: {
            type: "tool_call",
            toolCall: {
              toolCallId: `security-${request.sessionId}`,
              title: "Security check",
              kind: "edit",
            },
          },
          options: [
            { optionId: "accept", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Deny", kind: "reject_once" },
          ],
        });
        checks.push(
          `permission:${permission.outcome.outcome === "selected" ? permission.outcome.optionId : permission.outcome.outcome}`,
        );

        const elicitation = yield* agent.client.elicit({
          sessionId: request.sessionId,
          message: "Security input",
          mode: "form",
          requestedSchema: { type: "object", properties: {} },
        });
        checks.push(`elicitation:${elicitation.action}`);

        const read = yield* agent.raw.request("fs/read_text_file", {
          sessionId: request.sessionId,
          path: NodePath.join(session.cwd, "input.txt"),
        });
        checks.push(
          `read:${typeof read === "object" && read !== null && "content" in read ? String(read.content) : ""}`,
        );
        yield* agent.raw.request("fs/write_text_file", {
          sessionId: request.sessionId,
          path: NodePath.join(session.cwd, "output.txt"),
          content: `written:${request.sessionId}`,
        });
        checks.push("write:true");

        const terminal = yield* agent.raw.request("terminal/create", {
          sessionId: request.sessionId,
          command: "echo",
          args: [request.sessionId],
          cwd: session.cwd,
        });
        const terminalId =
          typeof terminal === "object" &&
          terminal !== null &&
          "terminalId" in terminal &&
          typeof terminal.terminalId === "string"
            ? terminal.terminalId
            : "missing";
        checks.push(`terminal:${terminalId}`);
        const terminalOutput = yield* agent.raw.request("terminal/output", {
          sessionId: request.sessionId,
          terminalId,
        });
        checks.push(
          `terminalOutput:${typeof terminalOutput === "object" && terminalOutput !== null && "output" in terminalOutput ? String(terminalOutput.output) : ""}`,
        );

        const deniedRead = yield* Effect.exit(
          agent.raw.request("fs/read_text_file", {
            sessionId: request.sessionId,
            path: NodePath.join(session.cwd, "..", "secret.txt"),
          }),
        );
        checks.push(`deniedRead:${Exit.isFailure(deniedRead)}`);

        const unknownRead = yield* Effect.exit(
          agent.raw.request("fs/read_text_file", {
            sessionId: "sess-missing",
            path: NodePath.join(session.cwd, "input.txt"),
          }),
        );
        checks.push(`unknownRead:${Exit.isFailure(unknownRead)}`);

        const unknownPermission = yield* Effect.exit(
          agent.client.requestPermission({
            sessionId: "sess-missing",
            title: "Unknown session",
            subject: {
              type: "tool_call",
              toolCall: { toolCallId: "unknown-session", title: "Unknown session" },
            },
            options: [{ optionId: "accept", name: "Allow", kind: "allow_once" }],
          }),
        );
        checks.push(`unknownPermission:${Exit.isFailure(unknownPermission)}`);

        const unknownElicitation = yield* Effect.exit(
          agent.client.elicit({
            sessionId: "sess-missing",
            message: "Unknown session",
            mode: "form",
            requestedSchema: { type: "object", properties: {} },
          }),
        );
        checks.push(`unknownElicitation:${Exit.isFailure(unknownElicitation)}`);
        const ambiguousElicitation = yield* Effect.exit(
          agent.raw.request("elicitation/create", {
            requestId: "elicitation-without-session",
            message: "Which session?",
            mode: "form",
            requestedSchema: { type: "object", properties: {} },
          }),
        );
        checks.push(`ambiguousElicitation:${Exit.isFailure(ambiguousElicitation)}`);

        const extension = yield* agent.raw.request("_kiro/security/check", {
          sessionId: request.sessionId,
          value: request.sessionId,
        });
        checks.push(`extension:${JSON.stringify(extension)}`);
        const unknownExtension = yield* Effect.exit(
          agent.raw.request("_kiro/security/check", {
            sessionId: "sess-missing",
            value: "unknown",
          }),
        );
        checks.push(`unknownExtension:${Exit.isFailure(unknownExtension)}`);
        const ambiguousExtension = yield* Effect.exit(
          agent.raw.request("_kiro/security/check", { value: "ambiguous" }),
        );
        checks.push(`ambiguousExtension:${Exit.isFailure(ambiguousExtension)}`);
        yield* agent.raw.notify("_kiro/security/notification", {
          sessionId: request.sessionId,
          value: request.sessionId,
        });
        yield* agent.raw.notify("_kiro/security/notification", {
          sessionId: "sess-missing",
          value: "unknown",
        });
        yield* agent.raw.notify("_kiro/security/notification", { value: "ambiguous" });

        if (session.mcpServerId !== undefined) {
          const unknownServer = yield* Effect.exit(
            agent.client.connectMcp({ serverId: "missing-server" }),
          );
          checks.push(`unknownMcpServer:${Exit.isFailure(unknownServer)}`);
          const connected = yield* agent.client.connectMcp({ serverId: session.mcpServerId });
          checks.push(`mcpConnect:${connected.connectionId.length > 0}`);
          const message = yield* agent.client.messageMcp({
            connectionId: connected.connectionId,
            method: "tools/list",
            params: {},
          });
          checks.push(`mcpMessage:${JSON.stringify(message)}`);
          yield* agent.client.notifyMcp({
            connectionId: connected.connectionId,
            method: "notifications/message",
            params: { level: "info", data: request.sessionId },
          });
          const unknownMcp = yield* Effect.exit(
            agent.client.messageMcp({
              connectionId: "missing-connection",
              method: "tools/list",
              params: {},
            }),
          );
          checks.push(`unknownMcp:${Exit.isFailure(unknownMcp)}`);
          yield* agent.client.disconnectMcp({ connectionId: connected.connectionId });
          checks.push("mcpDisconnect:true");
        }

        yield* agent.client.sessionUpdate({
          sessionId: request.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `security:${request.sessionId}:${checks.join("|")}` },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: request.sessionId,
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
        });
        return {};
      }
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
        return {};
      }
      if (promptText.some((text) => text.includes("close-listener"))) {
        const target = promptText
          .find((text) => text.includes("close-listener"))
          ?.replace("close-listener:", "");
        const child = target === undefined ? undefined : listeners.get(target);
        const closed = child?.kill() === true;
        if (target !== undefined) listeners.delete(target);
        yield* agent.client.sessionUpdate({
          sessionId: request.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `listener-closed:${target ?? "none"}:${closed}` },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: request.sessionId,
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
        });
        return {};
      }
      if (promptText.some((text) => text.includes("listener"))) {
        const port = yield* startSessionListener(request.sessionId);
        yield* agent.client.sessionUpdate({
          sessionId: request.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `listener:${request.sessionId}:alias=${request.sessionId}:t3Thread=unset:port=${port}`,
            },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: request.sessionId,
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
        });
        return {};
      }
      if (promptText.some((text) => text.includes("session-count"))) {
        yield* agent.client.sessionUpdate({
          sessionId: request.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `sessions:${sessions.size}` },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: request.sessionId,
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
        });
        return {};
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
        subject: {
          type: "tool_call",
          toolCall: { toolCallId: `tool-${request.sessionId}`, title: "Test tool" },
        },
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
        return {};
      }
      yield* agent.client.sessionUpdate({
        sessionId: request.sessionId,
        update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
      });
      return {};
    }),
  );

  return yield* Effect.never;
});

program.pipe(
  Effect.provide(Layer.provide(AcpAgent.layerStdio(), NodeServices.layer)),
  NodeRuntime.runMain,
);
