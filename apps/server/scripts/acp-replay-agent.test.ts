// oxlint-disable effecttsgo/node-builtin-import -- Spawns the replay agent as a real subprocess.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { describe, expect, it } from "@effect/vitest";

interface AgentMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code?: number; readonly message?: string };
}

interface ReplayEntry {
  readonly type: "emit_inbound" | "expect_outbound" | "runtime_exit";
  readonly label?: string;
  readonly frame?: unknown;
}

interface MultiSessionTranscript {
  readonly scenario: string;
  readonly mode: "multi-session";
  readonly initialize: Record<string, unknown>;
  readonly sessions: ReadonlyArray<{
    readonly sessionId: string;
    readonly workspace?: string;
    readonly entries: ReadonlyArray<ReplayEntry>;
  }>;
}

interface ReplayStatus {
  readonly failure?: { readonly detail?: string };
}

const outbound = (method: string, params: unknown): ReplayEntry => ({
  type: "expect_outbound",
  label: method,
  frame: { kind: "request", method, params },
});

const update = (sessionId: string, text: string): ReplayEntry => ({
  type: "emit_inbound",
  frame: {
    kind: "notification",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  },
});

const toolCall = (sessionId: string): ReplayEntry => ({
  type: "emit_inbound",
  frame: {
    kind: "notification",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: `tool-${sessionId}`,
        title: `Tool for ${sessionId}`,
        kind: "other",
        status: "pending",
      },
    },
  },
});

const permissionRequest = (sessionId: string): ReplayEntry => ({
  type: "emit_inbound",
  frame: {
    kind: "request",
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId: `tool-${sessionId}`, title: `Tool for ${sessionId}` },
      options: [
        { optionId: `allow-${sessionId}`, name: "Allow", kind: "allow_once" },
        { optionId: `reject-${sessionId}`, name: "Reject", kind: "reject_once" },
      ],
    },
  },
});

const permissionResponse = (sessionId: string): ReplayEntry => ({
  type: "expect_outbound",
  label: "permission.response",
  frame: {
    kind: "response",
    method: "session/request_permission",
    result: { outcome: { outcome: "selected", optionId: `allow-${sessionId}` } },
  },
});

const promptResult = (): ReplayEntry => ({
  type: "emit_inbound",
  frame: {
    kind: "response",
    method: "session/prompt",
    result: { stopReason: "end_turn" },
  },
  label: "prompt.result",
});

class ReplayAgentClient {
  private readonly child: NodeChildProcess.ChildProcess;
  private readonly statusPath: string;
  private readonly messages: Array<AgentMessage> = [];
  private readonly waiters: Array<{
    readonly predicate: (message: AgentMessage) => boolean;
    readonly resolve: (message: AgentMessage) => void;
  }> = [];
  private nextRequestId = 1;

  constructor(transcript: MultiSessionTranscript) {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-acp-replay-"));
    const transcriptPath = NodePath.join(directory, "transcript.json");
    const statusPath = NodePath.join(directory, "status.json");
    this.statusPath = statusPath;
    NodeFS.writeFileSync(transcriptPath, JSON.stringify(transcript), "utf8");
    this.child = NodeChildProcess.spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        NodeURL.fileURLToPath(new URL("./acp-replay-agent.ts", import.meta.url)),
      ],
      {
        env: {
          ...process.env,
          T3_ACP_REPLAY_TRANSCRIPT_PATH: transcriptPath,
          T3_ACP_REPLAY_STATUS_PATH: statusPath,
          T3_ACP_REPLAY_WORKSPACE: "/tmp/replay-workspace",
        },
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    const lines = NodeReadline.createInterface({ input: this.child.stdout! });
    lines.on("line", (line) => this.accept(JSON.parse(line) as AgentMessage));
  }

  private accept(message: AgentMessage): void {
    this.messages.push(message);
    for (const [index, waiter] of this.waiters.entries()) {
      if (!waiter.predicate(message)) continue;
      this.waiters.splice(index, 1);
      waiter.resolve(message);
      return;
    }
  }

  private waitFor(predicate: (message: AgentMessage) => boolean): Promise<AgentMessage> {
    const existing = this.messages.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve) => this.waiters.push({ predicate, resolve }));
  }

  request(method: string, params: Record<string, unknown>): Promise<AgentMessage> {
    const id = this.nextRequestId++;
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return this.waitFor((message) => message.id === id && message.method === undefined);
  }

  updateText(sessionId: string, text: string): Promise<AgentMessage> {
    return this.waitFor(
      (message) =>
        message.method === "session/update" &&
        message.params?.sessionId === sessionId &&
        (message.params.update as { content?: { text?: string } } | undefined)?.content?.text ===
          text,
    );
  }

  agentRequest(method: string, sessionId: string): Promise<AgentMessage> {
    return this.waitFor(
      (message) =>
        message.method === method &&
        message.id !== undefined &&
        message.params?.sessionId === sessionId,
    );
  }

  agentToolCall(sessionId: string): Promise<AgentMessage> {
    return this.waitFor(
      (message) =>
        message.method === "session/update" &&
        message.params?.sessionId === sessionId &&
        (message.params.update as { sessionUpdate?: string; toolCallId?: string } | undefined)
          ?.toolCallId === `tool-${sessionId}`,
    );
  }

  respond(id: number, result: Record<string, unknown>): void {
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  readStatus(): ReplayStatus | undefined {
    try {
      return JSON.parse(NodeFS.readFileSync(this.statusPath, "utf8")) as ReplayStatus;
    } catch {
      return undefined;
    }
  }

  hasMessage(method: string): boolean {
    return this.messages.some((message) => message.method === method);
  }

  close(): void {
    this.child.kill();
  }
}

const TWO_SESSION_TRANSCRIPT: MultiSessionTranscript = {
  scenario: "two-session-routing",
  mode: "multi-session",
  initialize: {
    protocolVersion: 1,
    agentCapabilities: { loadSession: true },
    authMethods: [],
  },
  sessions: [
    {
      sessionId: "sess_alpha",
      entries: [
        outbound("session/prompt", {
          sessionId: "sess_alpha",
          prompt: [{ type: "text", text: "alpha prompt" }],
        }),
        update("sess_alpha", "alpha reply"),
        toolCall("sess_alpha"),
        permissionRequest("sess_alpha"),
        permissionResponse("sess_alpha"),
        promptResult(),
      ],
    },
    {
      sessionId: "sess_beta",
      entries: [
        outbound("session/prompt", {
          sessionId: "sess_beta",
          prompt: [{ type: "text", text: "beta prompt" }],
        }),
        update("sess_beta", "beta reply"),
        toolCall("sess_beta"),
        permissionRequest("sess_beta"),
        permissionResponse("sess_beta"),
        promptResult(),
      ],
    },
  ],
};

const SINGLE_SESSION_TRANSCRIPT: MultiSessionTranscript = {
  scenario: "unknown-session-routing",
  mode: "multi-session",
  initialize: {
    protocolVersion: 1,
    agentCapabilities: { loadSession: true },
    authMethods: [],
  },
  sessions: [
    {
      sessionId: "sess_alpha",
      entries: [
        outbound("session/prompt", {
          sessionId: "sess_alpha",
          prompt: [{ type: "text", text: "alpha prompt" }],
        }),
        update("sess_alpha", "alpha reply"),
        promptResult(),
      ],
    },
  ],
};

const CROSS_SESSION_TRANSCRIPT: MultiSessionTranscript = {
  scenario: "cross-session-inbound",
  mode: "multi-session",
  initialize: {
    protocolVersion: 1,
    agentCapabilities: { loadSession: true },
    authMethods: [],
  },
  sessions: [
    {
      sessionId: "sess_alpha",
      entries: [
        outbound("session/prompt", {
          sessionId: "sess_alpha",
          prompt: [{ type: "text", text: "alpha prompt" }],
        }),
        update("sess_beta", "leaked reply"),
      ],
    },
    { sessionId: "sess_beta", entries: [] },
  ],
};

describe("ACP replay agent multi-session mode", () => {
  it("routes two concurrent sessions in one process without cross-talk", async () => {
    const client = new ReplayAgentClient(TWO_SESSION_TRANSCRIPT);
    try {
      const initialized = await client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      expect(initialized.result?.protocolVersion).toBe(1);

      const alpha = await client.request("session/new", { cwd: "/tmp/alpha" });
      const beta = await client.request("session/new", { cwd: "/tmp/beta" });
      expect(alpha.result?.sessionId).toBe("sess_alpha");
      expect(beta.result?.sessionId).toBe("sess_beta");

      const alphaPromptPromise = client.request("session/prompt", {
        sessionId: "sess_alpha",
        prompt: [{ type: "text", text: "alpha prompt" }],
      });
      const betaPromptPromise = client.request("session/prompt", {
        sessionId: "sess_beta",
        prompt: [{ type: "text", text: "beta prompt" }],
      });
      const [alphaTool, betaTool, alphaPermission, betaPermission] = await Promise.all([
        client.agentToolCall("sess_alpha"),
        client.agentToolCall("sess_beta"),
        client.agentRequest("session/request_permission", "sess_alpha"),
        client.agentRequest("session/request_permission", "sess_beta"),
      ]);
      expect(alphaTool.params?.sessionId).toBe("sess_alpha");
      expect(betaTool.params?.sessionId).toBe("sess_beta");
      expect(alphaPermission.id).not.toBe(betaPermission.id);
      client.respond(alphaPermission.id!, {
        outcome: { outcome: "selected", optionId: "allow-sess_alpha" },
      });
      client.respond(betaPermission.id!, {
        outcome: { outcome: "selected", optionId: "allow-sess_beta" },
      });

      const [alphaPrompt, betaPrompt] = await Promise.all([alphaPromptPromise, betaPromptPromise]);
      expect(alphaPrompt.result?.stopReason).toBe("end_turn");
      expect(betaPrompt.result?.stopReason).toBe("end_turn");

      await client.updateText("sess_alpha", "alpha reply");
      await client.updateText("sess_beta", "beta reply");
    } finally {
      client.close();
    }
  });

  it("rejects an unknown session without consuming another session's frames", async () => {
    const client = new ReplayAgentClient(SINGLE_SESSION_TRANSCRIPT);
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await client.request("session/new", { cwd: "/tmp/alpha" });

      const unknown = await client.request("session/prompt", {
        sessionId: "sess_missing",
        prompt: [{ type: "text", text: "wrong session" }],
      });
      expect(unknown.error?.code).toBe(-32602);

      const alphaPrompt = await client.request("session/prompt", {
        sessionId: "sess_alpha",
        prompt: [{ type: "text", text: "alpha prompt" }],
      });
      expect(alphaPrompt.result?.stopReason).toBe("end_turn");
      await client.updateText("sess_alpha", "alpha reply");
    } finally {
      client.close();
    }
  });

  it("removes a closed session so later traffic fails closed", async () => {
    const client = new ReplayAgentClient(SINGLE_SESSION_TRANSCRIPT);
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await client.request("session/new", { cwd: "/tmp/alpha" });
      await client.request("session/prompt", {
        sessionId: "sess_alpha",
        prompt: [{ type: "text", text: "alpha prompt" }],
      });

      const closed = await client.request("session/close", { sessionId: "sess_alpha" });
      expect(closed.result).toEqual({});

      const afterClose = await client.request("session/prompt", {
        sessionId: "sess_alpha",
        prompt: [{ type: "text", text: "after close" }],
      });
      expect(afterClose.error?.code).toBe(-32602);
    } finally {
      client.close();
    }
  });

  it("rejects inbound traffic addressed to another session", async () => {
    const client = new ReplayAgentClient(CROSS_SESSION_TRANSCRIPT);
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await client.request("session/new", { cwd: "/tmp/alpha" });

      const prompt = await client.request("session/prompt", {
        sessionId: "sess_alpha",
        prompt: [{ type: "text", text: "alpha prompt" }],
      });
      expect(prompt.error?.code).toBe(-32603);
      expect(client.readStatus()?.failure?.detail).toContain(
        "Inbound session/update for sess_beta appeared in sess_alpha's timeline",
      );
      expect(client.hasMessage("session/update")).toBe(false);
    } finally {
      client.close();
    }
  });
});
