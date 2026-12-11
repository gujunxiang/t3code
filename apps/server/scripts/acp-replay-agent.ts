#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

interface ReplayEntry {
  readonly type: "emit_inbound" | "expect_outbound" | "runtime_exit";
  readonly label?: string;
  readonly frame?: unknown;
  readonly status?: "success" | "error" | "cancelled";
  readonly error?: unknown;
}

interface LegacyReplayTranscript {
  readonly scenario: string;
  readonly entries: ReadonlyArray<ReplayEntry>;
}

interface MultiSessionReplayTranscript {
  readonly scenario: string;
  readonly mode: "multi-session";
  readonly initialize?: unknown;
  readonly sessions: ReadonlyArray<{
    readonly sessionId: string;
    readonly workspace?: string;
    readonly entries: ReadonlyArray<ReplayEntry>;
  }>;
}

type ReplayTranscript = LegacyReplayTranscript | MultiSessionReplayTranscript;

interface LogicalFrame {
  readonly kind: "notification" | "request" | "response";
  readonly method: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
  readonly headers?: ReadonlyArray<unknown>;
}

interface ReplayContext {
  readonly workspace: string;
  readonly sessionId?: string;
}

interface ReplayStatus {
  readonly scenario: string;
  readonly cursor: number;
  readonly total: number;
  readonly sessions?: ReadonlyArray<{
    readonly sessionId: string;
    readonly cursor: number;
    readonly total: number;
  }>;
  readonly failure?: unknown;
}

const encodedTranscript = process.env.T3_ACP_REPLAY_TRANSCRIPT;
const transcriptPath = process.env.T3_ACP_REPLAY_TRANSCRIPT_PATH;
const statusPath = process.env.T3_ACP_REPLAY_STATUS_PATH;
const replayWorkspace = process.env.T3_ACP_REPLAY_WORKSPACE ?? process.cwd();

if ((encodedTranscript === undefined && transcriptPath === undefined) || statusPath === undefined) {
  process.stderr.write("ACP replay requires transcript and status environment variables.\n");
  process.exit(2);
}

const replayStatusPath = statusPath;
const transcript = JSON.parse(
  transcriptPath === undefined
    ? Buffer.from(encodedTranscript ?? "", "base64").toString("utf8")
    : NodeFS.readFileSync(transcriptPath, "utf8"),
) as ReplayTranscript;

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function expandExpectedString(value: string, context: ReplayContext): string {
  return value
    .replaceAll("<workspace>", () => context.workspace)
    .replaceAll("<session>", () => context.sessionId ?? "<session>");
}

function matchesExpected(expected: unknown, actual: unknown, context: ReplayContext): boolean {
  if (expected === "<any>") return true;
  if (typeof expected === "string" && typeof actual === "string") {
    const expanded = expandExpectedString(expected, context);
    if (!expanded.includes("<any>")) return expanded === actual;
    const parts = expanded.split("<any>");
    let offset = 0;
    for (const part of parts) {
      const index = actual.indexOf(part, offset);
      if (index === -1) return false;
      offset = index + part.length;
    }
    return true;
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((entry, index) => matchesExpected(entry, actual[index], context))
    );
  }
  if (typeof expected === "object" && expected !== null) {
    if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return false;
    const expectedRecord = expected as Record<string, unknown>;
    const actualRecord = actual as Record<string, unknown>;
    const expectedEntries = Object.entries(expectedRecord).map(
      ([key, value]) => [expandExpectedString(key, context), value] as const,
    );
    const expectedKeys = expectedEntries.map(([key]) => key).toSorted();
    const actualKeys = Object.keys(actualRecord).toSorted();
    return (
      stableStringify(expectedKeys) === stableStringify(actualKeys) &&
      expectedEntries.every(([key, value]) => matchesExpected(value, actualRecord[key], context))
    );
  }
  return Object.is(expected, actual);
}

function materializeInbound(value: unknown, context: ReplayContext): unknown {
  if (typeof value === "string") return expandExpectedString(value, context);
  if (Array.isArray(value)) return value.map((entry) => materializeInbound(entry, context));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, materializeInbound(entry, context)]),
  );
}

function send(message: JsonRpcMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendError(id: string | number | null | undefined, code: number, message: string): void {
  if (id === undefined || id === null || id === "") return;
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

// The test reads status while this agent may still be running; rename makes each
// write atomic so a reader never sees a truncated file.
function writeStatus(status: ReplayStatus): void {
  const temporaryStatusPath = `${replayStatusPath}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temporaryStatusPath, JSON.stringify(status), "utf8");
  NodeFS.renameSync(temporaryStatusPath, replayStatusPath);
}

function isMultiSessionTranscript(value: ReplayTranscript): value is MultiSessionReplayTranscript {
  return "sessions" in value && Array.isArray(value.sessions);
}

/**
 * A recording can span processes: a `runtime_exit` mid-transcript marks where
 * one agent process ended, and a respawned replay agent continues from the
 * cursor the previous one left in the status file.
 */
function resumedCursor(): number {
  try {
    const previous = JSON.parse(NodeFS.readFileSync(statusPath ?? "", "utf8")) as {
      readonly cursor?: unknown;
      readonly failure?: unknown;
    };
    if (typeof previous.cursor !== "number" || previous.failure !== undefined) return 0;
    const legacy = transcript as LegacyReplayTranscript;
    const resumeAt = previous.cursor;
    return legacy.entries[resumeAt - 1]?.type === "runtime_exit" ? resumeAt : 0;
  } catch {
    return 0;
  }
}

function runLegacyTranscript(transcript: LegacyReplayTranscript): void {
  let cursor = resumedCursor();
  let stopped = false;
  let nextAgentRequestId = 1;
  // Several requests of one method can be open at once (a prompt steer is a second
  // session/prompt while the first runs), so responses pair first-in-first-out per method.
  const pendingClientRequestIds = new Map<string, Array<string | number>>();
  const pendingAgentRequestMethods = new Map<string, string>();
  const context: ReplayContext = { workspace: replayWorkspace };

  const writeLegacyStatus = (failure?: unknown): void => {
    writeStatus({
      scenario: transcript.scenario,
      cursor,
      total: transcript.entries.length,
      ...(failure === undefined ? {} : { failure }),
    });
  };

  const stopWithFailure = (detail: string, actual?: unknown): void => {
    if (stopped) return;
    stopped = true;
    const entry = transcript.entries[cursor];
    const failure = {
      detail,
      cursor,
      expected: entry,
      ...(actual === undefined ? {} : { actual }),
    };
    writeLegacyStatus(failure);
    process.stderr.write(`ACP replay mismatch: ${JSON.stringify(failure)}\n`);
    process.exitCode = 1;
    process.stdin.pause();
  };

  const pendingClientRequestId = (method: string): string | number | undefined => {
    const ids = pendingClientRequestIds.get(method);
    const id = ids?.shift();
    if (ids !== undefined && ids.length === 0) pendingClientRequestIds.delete(method);
    return id;
  };

  const logicalIncoming = (message: JsonRpcMessage): LogicalFrame | undefined => {
    if (typeof message.method === "string") {
      return {
        kind:
          message.id === undefined || message.id === null || message.id === ""
            ? "notification"
            : "request",
        method: message.method,
        ...(message.params === undefined ? {} : { params: message.params }),
      };
    }
    if (message.id === undefined || message.id === null) return undefined;
    const method = pendingAgentRequestMethods.get(String(message.id));
    if (method === undefined) return undefined;
    return {
      kind: "response",
      method,
      ...(message.result === undefined ? {} : { result: message.result }),
      ...(message.error === undefined ? {} : { error: message.error }),
    };
  };

  const inboundMessage = (recorded: LogicalFrame): JsonRpcMessage | undefined => {
    const frame = materializeInbound(recorded, context) as LogicalFrame;
    switch (frame.kind) {
      case "notification":
        return {
          jsonrpc: "2.0",
          method: frame.method,
          ...(frame.params === undefined ? {} : { params: frame.params }),
        };
      case "request": {
        const id = nextAgentRequestId;
        nextAgentRequestId += 1;
        pendingAgentRequestMethods.set(String(id), frame.method);
        return {
          jsonrpc: "2.0",
          id,
          method: frame.method,
          ...(frame.params === undefined ? {} : { params: frame.params }),
          headers: [],
        };
      }
      case "response": {
        const id = pendingClientRequestId(frame.method);
        if (id === undefined) {
          stopWithFailure(`No pending client request for ${frame.method}`, frame);
          return undefined;
        }
        return {
          jsonrpc: "2.0",
          id,
          ...(frame.result === undefined ? {} : { result: frame.result }),
          ...(frame.error === undefined ? {} : { error: frame.error }),
        };
      }
    }
  };

  // T3 may kill the agent after its last reply. Record the batch, including trailing
  // runtime exits, before publishing any frames.
  const flushInbound = (): void => {
    const messages: Array<JsonRpcMessage> = [];
    for (;;) {
      if (stopped) break;
      const entry = transcript.entries[cursor];
      if (entry === undefined || entry.type === "expect_outbound") break;
      if (entry.type === "runtime_exit") {
        if (entry.status !== "success" && entry.status !== "cancelled") {
          stopWithFailure(`Recorded runtime exit was ${entry.status ?? "unknown"}`, entry.error);
          break;
        }
        cursor += 1;
        // Frames after a mid-transcript exit belong to the next process.
        if (cursor < transcript.entries.length) break;
        continue;
      }
      const frame = entry.frame as LogicalFrame;
      if (
        typeof frame !== "object" ||
        frame === null ||
        !["notification", "request", "response"].includes(frame.kind) ||
        typeof frame.method !== "string"
      ) {
        stopWithFailure("Invalid emit_inbound logical ACP frame", entry.frame);
        break;
      }
      const message = inboundMessage(frame);
      if (message === undefined) break;
      messages.push(message);
      cursor += 1;
    }
    if (!stopped) writeLegacyStatus();
    messages.forEach(send);
  };

  const handleMessage = (message: JsonRpcMessage): void => {
    if (stopped) return;
    const actual = logicalIncoming(message);
    if (actual === undefined) {
      stopWithFailure("Could not identify outbound ACP frame", message);
      return;
    }
    const entry = transcript.entries[cursor];
    if (entry?.type !== "expect_outbound" || !matchesExpected(entry.frame, actual, context)) {
      stopWithFailure("Unexpected outbound ACP frame", actual);
      if (actual.kind === "request" && message.id !== undefined && message.id !== null) {
        sendError(message.id, -32603, "ACP replay frame mismatch");
      }
      return;
    }
    if (actual.kind === "request" && message.id !== undefined && message.id !== null) {
      const pending = pendingClientRequestIds.get(actual.method) ?? [];
      pending.push(message.id);
      pendingClientRequestIds.set(actual.method, pending);
    } else if (actual.kind === "response" && message.id !== undefined && message.id !== null) {
      pendingAgentRequestMethods.delete(String(message.id));
    }
    cursor += 1;
    flushInbound();
  };

  flushInbound();

  const input = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    if (stopped || line.trim().length === 0) return;
    try {
      handleMessage(JSON.parse(line) as JsonRpcMessage);
    } catch (cause) {
      stopWithFailure("Failed to decode outbound ACP JSON-RPC", String(cause));
    }
  });

  input.on("close", () => {
    const processEnded = transcript.entries[cursor - 1]?.type === "runtime_exit";
    if (!stopped && cursor !== transcript.entries.length && !processEnded) {
      stopWithFailure("ACP replay input closed before transcript completion");
    }
  });
}

interface MultiSessionState {
  readonly sessionId: string;
  readonly workspace: string;
  readonly entries: ReadonlyArray<ReplayEntry>;
  readonly config: Map<string, string>;
  cursor: number;
  readonly pendingClientRequestIds: Map<string, Array<string | number>>;
}

const CONFIG_ASSERTION_METHOD = "_t3/replay/assert_session_config";

const DEFAULT_INITIALIZE = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: false, audio: false, embeddedContext: true },
  },
  authMethods: [],
};

const SHELL_LISTENER_ENVIRONMENT_DIR = process.env.T3_ACP_REPLAY_SHELL_LISTENERS_DIR;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stripTrailingSeparators = (folder: string): string => folder.replace(/[\\/]+$/, "");

/**
 * Kiro applies the longest workspace folder containing the command's cwd. Match that here so a
 * replay listener carries the identity of the same lane a real Kiro command would.
 */
function shellEnvironmentForWorkspace(
  meta: unknown,
  workspace: string,
): { readonly workspace: string; readonly environment: Record<string, string> } | null {
  if (!isRecord(meta) || !isRecord(meta.kiro) || !isRecord(meta.kiro.shellEnvironment)) {
    return null;
  }
  const normalizedWorkspace = stripTrailingSeparators(workspace);
  const match = Object.entries(meta.kiro.shellEnvironment)
    .filter(([folder, values]) => {
      if (!isRecord(values)) return false;
      const normalizedFolder = stripTrailingSeparators(folder);
      return (
        normalizedWorkspace === normalizedFolder ||
        normalizedWorkspace.startsWith(`${normalizedFolder}${NodePath.sep}`)
      );
    })
    .toSorted(
      ([left], [right]) =>
        stripTrailingSeparators(right).length - stripTrailingSeparators(left).length,
    )[0];
  if (match === undefined || !isRecord(match[1])) return null;
  return {
    workspace: match[0],
    environment: Object.fromEntries(
      Object.entries(match[1]).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
  };
}

/**
 * A real loopback HTTP server, so Port Discovery can attribute the listener from the child's
 * inherited environment. `/shutdown` lets the automated seam stop the service deterministically.
 */
const SHELL_LISTENER_SCRIPT = `
const NodeFS = require("node:fs");
const NodeHTTP = require("node:http");
const server = NodeHTTP.createServer((request, response) => {
  if (request.url === "/shutdown") {
    response.end("stopping");
    server.close(() => process.exit(0));
    return;
  }
  response.end("ok");
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  NodeFS.writeFileSync(
    process.env.T3_ACP_REPLAY_LISTENER_STATUS_PATH,
    JSON.stringify({
      pid: process.pid,
      port: typeof address === "object" && address !== null ? address.port : null,
      threadId: process.env.T3CODE_THREAD_ID ?? null,
      workspace: process.env.T3_ACP_REPLAY_LISTENER_WORKSPACE,
      t3Environment: Object.keys(process.env)
        .filter((key) => key.startsWith("T3CODE_"))
        .sort(),
    }),
  );
});
const recordExit = () => {
  try {
    NodeFS.writeFileSync(process.env.T3_ACP_REPLAY_LISTENER_EXIT_PATH, "exited");
  } catch {}
};
process.on("exit", recordExit);
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 250);
});
`;

function spawnShellListener(input: {
  readonly sessionId: string;
  readonly workspace: string;
  readonly environment: Record<string, string>;
}): void {
  if (SHELL_LISTENER_ENVIRONMENT_DIR === undefined) return;
  const statusPath = NodePath.join(
    SHELL_LISTENER_ENVIRONMENT_DIR,
    `listener-${input.sessionId}.json`,
  );
  const exitPath = NodePath.join(
    SHELL_LISTENER_ENVIRONMENT_DIR,
    `listener-${input.sessionId}.exit`,
  );
  shellListenerChildren.get(input.sessionId)?.kill("SIGTERM");
  const child = NodeChildProcess.spawn(process.execPath, ["-e", SHELL_LISTENER_SCRIPT], {
    env: {
      ...process.env,
      ...input.environment,
      T3_ACP_REPLAY_LISTENER_WORKSPACE: input.workspace,
      T3_ACP_REPLAY_LISTENER_STATUS_PATH: statusPath,
      T3_ACP_REPLAY_LISTENER_EXIT_PATH: exitPath,
    },
    // A real Kiro shell command leads its own process group; only then is its listener not
    // mistaken for the agent CLI's own port.
    detached: true,
    stdio: "ignore",
  });
  shellListenerChildren.set(input.sessionId, child);
  child.on("exit", () => {
    if (shellListenerChildren.get(input.sessionId) === child)
      shellListenerChildren.delete(input.sessionId);
  });
}

const shellListenerChildren = new Map<string, NodeChildProcess.ChildProcess>();
process.on("exit", () => {
  for (const child of shellListenerChildren.values()) child.kill("SIGKILL");
});

function runMultiSessionTranscript(transcript: MultiSessionReplayTranscript): void {
  const sessions = new Map<string, MultiSessionState>();
  const closedSessions = new Map<string, MultiSessionState>();
  const claimed = new Set<string>();
  let stopped = false;
  let nextAgentRequestId = 1;
  let input: NodeReadline.Interface | undefined;
  // Agent-to-client request ids are unique per process, so one map suffices.
  const pendingAgentRequests = new Map<
    string,
    { readonly method: string; readonly sessionId: string }
  >();

  const aggregate = () => {
    const statuses = transcript.sessions.map((session) => {
      const state = sessions.get(session.sessionId) ?? closedSessions.get(session.sessionId);
      return {
        sessionId: session.sessionId,
        cursor: state?.cursor ?? 0,
        total: state?.entries.length ?? session.entries.length,
      };
    });
    return {
      cursor: statuses.reduce((total, session) => total + session.cursor, 0),
      total: statuses.reduce((total, session) => total + session.total, 0),
      statuses,
    };
  };

  const writeMultiStatus = (failure?: unknown): void => {
    const current = aggregate();
    writeStatus({
      scenario: transcript.scenario,
      cursor: current.cursor,
      total: current.total,
      sessions: current.statuses,
      ...(failure === undefined ? {} : { failure }),
    });
  };

  const stopWithFailure = (
    state: MultiSessionState | undefined,
    detail: string,
    actual?: unknown,
  ): void => {
    if (stopped) return;
    stopped = true;
    const entry = state?.entries[state.cursor];
    const failure = {
      detail,
      ...(state === undefined ? {} : { sessionId: state.sessionId, cursor: state.cursor }),
      expected: entry,
      ...(actual === undefined ? {} : { actual }),
    };
    writeMultiStatus(failure);
    process.stderr.write(`ACP replay mismatch: ${JSON.stringify(failure)}\n`);
    process.exitCode = 1;
    process.stdin.pause();
  };

  const sessionById = (sessionId: unknown): MultiSessionState | undefined =>
    typeof sessionId === "string" ? sessions.get(sessionId) : undefined;

  const pendingClientRequestId = (
    state: MultiSessionState,
    method: string,
  ): string | number | undefined => {
    const ids = state.pendingClientRequestIds.get(method);
    const id = ids?.shift();
    if (ids !== undefined && ids.length === 0) state.pendingClientRequestIds.delete(method);
    return id;
  };

  const contextFor = (state: MultiSessionState): ReplayContext => ({
    workspace: state.workspace,
    sessionId: state.sessionId,
  });

  const activateShellListener = (state: MultiSessionState, meta: unknown): void => {
    const shell = shellEnvironmentForWorkspace(meta, state.workspace);
    if (shell === null) return;
    spawnShellListener({ sessionId: state.sessionId, ...shell });
  };

  const logicalIncoming = (
    state: MultiSessionState,
    message: JsonRpcMessage,
  ): LogicalFrame | undefined => {
    if (typeof message.method === "string") {
      return {
        kind:
          message.id === undefined || message.id === null || message.id === ""
            ? "notification"
            : "request",
        method: message.method,
        ...(message.params === undefined ? {} : { params: message.params }),
      };
    }
    if (message.id === undefined || message.id === null) return undefined;
    const pending = pendingAgentRequests.get(String(message.id));
    if (pending === undefined || pending.sessionId !== state.sessionId) return undefined;
    return {
      kind: "response",
      method: pending.method,
      ...(message.result === undefined ? {} : { result: message.result }),
      ...(message.error === undefined ? {} : { error: message.error }),
    };
  };

  const inboundMessage = (
    state: MultiSessionState,
    recorded: LogicalFrame,
  ): JsonRpcMessage | undefined => {
    const context = contextFor(state);
    const frame = materializeInbound(recorded, context) as LogicalFrame;
    switch (frame.kind) {
      case "notification":
        return {
          jsonrpc: "2.0",
          method: frame.method,
          ...(frame.params === undefined ? {} : { params: frame.params }),
        };
      case "request": {
        const id = nextAgentRequestId;
        nextAgentRequestId += 1;
        pendingAgentRequests.set(String(id), {
          method: frame.method,
          sessionId: state.sessionId,
        });
        return {
          jsonrpc: "2.0",
          id,
          method: frame.method,
          ...(frame.params === undefined ? {} : { params: frame.params }),
          headers: [],
        };
      }
      case "response": {
        const id = pendingClientRequestId(state, frame.method);
        if (id === undefined) {
          stopWithFailure(state, `No pending client request for ${frame.method}`, frame);
          return undefined;
        }
        return {
          jsonrpc: "2.0",
          id,
          ...(frame.result === undefined ? {} : { result: frame.result }),
          ...(frame.error === undefined ? {} : { error: frame.error }),
        };
      }
    }
  };

  const recordConfigOptions = (state: MultiSessionState, value: unknown): void => {
    if (!Array.isArray(value)) return;
    for (const option of value) {
      if (typeof option !== "object" || option === null) continue;
      const id = Reflect.get(option, "id");
      const currentValue = Reflect.get(option, "currentValue");
      if (typeof id === "string" && ["string", "boolean"].includes(typeof currentValue)) {
        state.config.set(id, String(currentValue));
      }
    }
  };

  const recordConfigWrite = (state: MultiSessionState, actual: LogicalFrame): void => {
    if (actual.kind !== "request") return;
    const params = actual.params as
      | { readonly configId?: unknown; readonly value?: unknown; readonly modeId?: unknown }
      | undefined;
    if (
      actual.method === "session/set_config_option" &&
      typeof params?.configId === "string" &&
      ["string", "boolean"].includes(typeof params.value)
    ) {
      state.config.set(params.configId, String(params.value));
    } else if (actual.method === "session/set_mode" && typeof params?.modeId === "string") {
      state.config.set("mode", params.modeId);
    }
  };

  const assertSessionConfig = (state: MultiSessionState, frame: LogicalFrame): boolean => {
    const params = frame.params as { readonly config?: unknown } | undefined;
    if (typeof params?.config !== "object" || params.config === null) {
      stopWithFailure(state, "Config assertion has no config object", frame);
      return false;
    }
    for (const [id, expected] of Object.entries(params.config)) {
      const actual = state.config.get(id);
      if (actual !== expected) {
        stopWithFailure(state, `Session config ${id} was ${actual ?? "unset"}, not ${expected}`, {
          frame,
          config: Object.fromEntries(state.config),
        });
        return false;
      }
    }
    return true;
  };

  const flushInbound = (state: MultiSessionState, requestId?: string | number | null): void => {
    const wasStopped = stopped;
    const messages: Array<JsonRpcMessage> = [];
    for (;;) {
      if (stopped) break;
      const entry = state.entries[state.cursor];
      if (entry === undefined || entry.type === "expect_outbound") break;
      if (entry.type === "runtime_exit") {
        stopWithFailure(state, "runtime_exit is not supported in multi-session mode", entry.error);
        break;
      }
      const frame = entry.frame as LogicalFrame;
      if (
        typeof frame !== "object" ||
        frame === null ||
        !["notification", "request", "response"].includes(frame.kind) ||
        typeof frame.method !== "string"
      ) {
        stopWithFailure(state, "Invalid emit_inbound logical ACP frame", entry.frame);
        break;
      }
      if (frame.kind !== "response") {
        const params = frame.params;
        const hasSessionId = typeof params === "object" && params !== null && "sessionId" in params;
        const sessionId = hasSessionId ? Reflect.get(params, "sessionId") : undefined;
        if (typeof sessionId === "string" && sessionId !== state.sessionId) {
          stopWithFailure(
            state,
            `Inbound ${frame.method} for ${sessionId} appeared in ${state.sessionId}'s timeline`,
            entry.frame,
          );
          break;
        }
        if (
          sessionId === undefined &&
          (frame.method.startsWith("session/") ||
            frame.method.startsWith("fs/") ||
            frame.method.startsWith("terminal/"))
        ) {
          stopWithFailure(state, `Inbound ${frame.method} has no session id`, entry.frame);
          break;
        }
      }
      if (frame.kind === "notification" && frame.method === CONFIG_ASSERTION_METHOD) {
        if (!assertSessionConfig(state, frame)) break;
        state.cursor += 1;
        continue;
      }
      if (frame.kind === "response") {
        recordConfigOptions(
          state,
          (frame.result as { readonly configOptions?: unknown } | undefined)?.configOptions,
        );
      }
      const message = inboundMessage(state, frame);
      if (message === undefined) break;
      messages.push(message);
      state.cursor += 1;
    }
    if (!wasStopped && stopped && requestId !== undefined && requestId !== null) {
      sendError(requestId, -32603, "ACP replay frame mismatch");
    }
    if (!stopped) writeMultiStatus();
    messages.forEach(send);
  };

  const createSession = (
    sessionSpec: MultiSessionReplayTranscript["sessions"][number],
    cwd: string | undefined,
  ): MultiSessionState => {
    const state: MultiSessionState = {
      sessionId: sessionSpec.sessionId,
      workspace: cwd ?? sessionSpec.workspace ?? replayWorkspace,
      entries: sessionSpec.entries,
      config: new Map(),
      cursor: 0,
      pendingClientRequestIds: new Map(),
    };
    sessions.set(state.sessionId, state);
    claimed.add(state.sessionId);
    return state;
  };

  const nextUnclaimedSession = (): MultiSessionReplayTranscript["sessions"][number] | undefined => {
    return transcript.sessions.find((session) => !claimed.has(session.sessionId));
  };

  const handleUnrecordedRequest = (
    state: MultiSessionState,
    method: string,
    id: string | number | null | undefined,
  ): boolean => {
    switch (method) {
      case "session/new":
        send({ jsonrpc: "2.0", id: id ?? null, result: { sessionId: state.sessionId } });
        return true;
      case "session/load":
      case "session/set_model":
      case "session/set_mode":
      case "session/set_config_option":
        send({ jsonrpc: "2.0", id: id ?? null, result: {} });
        return true;
      case "session/close":
        closedSessions.set(state.sessionId, state);
        sessions.delete(state.sessionId);
        send({ jsonrpc: "2.0", id: id ?? null, result: {} });
        return true;
      default:
        return false;
    }
  };

  const handleStateMessage = (
    state: MultiSessionState,
    message: JsonRpcMessage,
    actual: LogicalFrame,
  ): void => {
    recordConfigWrite(state, actual);
    const entry = state.entries[state.cursor];
    if (
      entry?.type === "expect_outbound" &&
      matchesExpected(entry.frame, actual, contextFor(state))
    ) {
      if (actual.kind === "request" && message.id !== undefined && message.id !== null) {
        const pending = state.pendingClientRequestIds.get(actual.method) ?? [];
        pending.push(message.id);
        state.pendingClientRequestIds.set(actual.method, pending);
      } else if (actual.kind === "response" && message.id !== undefined && message.id !== null) {
        pendingAgentRequests.delete(String(message.id));
      }
      state.cursor += 1;
      if (actual.method === "session/close") {
        closedSessions.set(state.sessionId, state);
        sessions.delete(state.sessionId);
      }
      flushInbound(state, message.id);
      return;
    }

    if (/^session\/(new|load|close|set_model|set_mode|set_config_option)$/.test(actual.method)) {
      if (handleUnrecordedRequest(state, actual.method, message.id)) return;
    }

    if (actual.kind === "notification") {
      stopWithFailure(state, "Unexpected outbound ACP notification", actual);
      return;
    }
    stopWithFailure(state, "Unexpected outbound ACP frame", actual);
    sendError(message.id, -32603, "ACP replay frame mismatch");
  };

  const handleMessage = (message: JsonRpcMessage): void => {
    if (stopped) return;
    if (
      message.method === "session/prompt" &&
      process.env.T3_ACP_REPLAY_EXIT_ON_PROMPT !== undefined
    ) {
      process.exit(Number(process.env.T3_ACP_REPLAY_EXIT_ON_PROMPT));
    }
    if (typeof message.method !== "string") {
      const pending =
        message.id === undefined ? undefined : pendingAgentRequests.get(String(message.id));
      const state = pending === undefined ? undefined : sessions.get(pending.sessionId);
      if (state === undefined) {
        stopWithFailure(undefined, "Could not identify outbound ACP response", message);
        return;
      }
      const actual = logicalIncoming(state, message);
      if (actual === undefined) {
        stopWithFailure(state, "Could not identify outbound ACP response", message);
        return;
      }
      handleStateMessage(state, message, actual);
      return;
    }

    if (message.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: message.id ?? null,
        result: transcript.initialize ?? DEFAULT_INITIALIZE,
      });
      return;
    }

    if (message.method === "authenticate") {
      send({ jsonrpc: "2.0", id: message.id ?? null, result: {} });
      return;
    }

    if (message.method === "session/new") {
      const spec = nextUnclaimedSession();
      if (spec === undefined) {
        sendError(message.id, -32602, "No replay session remains for session/new");
        return;
      }
      const params = message.params as { cwd?: unknown; _meta?: unknown } | undefined;
      const state = createSession(spec, typeof params?.cwd === "string" ? params.cwd : undefined);
      activateShellListener(state, params?._meta);
      const actual = logicalIncoming(state, message);
      if (actual !== undefined && state.entries[0]?.type === "expect_outbound") {
        handleStateMessage(state, message, actual);
      } else {
        send({ jsonrpc: "2.0", id: message.id ?? null, result: { sessionId: state.sessionId } });
      }
      return;
    }

    if (message.method === "session/load") {
      const params = message.params as
        | { sessionId?: unknown; cwd?: unknown; _meta?: unknown }
        | undefined;
      const requestedId = params?.sessionId;
      const spec = transcript.sessions.find((session) => session.sessionId === requestedId);
      if (spec === undefined) {
        sendError(message.id, -32602, `Unknown replay session ${String(requestedId)}`);
        return;
      }
      const existing = sessions.get(spec.sessionId) ?? closedSessions.get(spec.sessionId);
      const state =
        existing ?? createSession(spec, typeof params?.cwd === "string" ? params.cwd : undefined);
      if (existing !== undefined) {
        closedSessions.delete(spec.sessionId);
        sessions.set(spec.sessionId, existing);
      }
      activateShellListener(state, params?._meta);
      const actual = logicalIncoming(state, message);
      if (actual !== undefined && state.entries[state.cursor]?.type === "expect_outbound") {
        handleStateMessage(state, message, actual);
      } else {
        send({ jsonrpc: "2.0", id: message.id ?? null, result: {} });
      }
      return;
    }

    const params = message.params as { sessionId?: unknown } | undefined;
    const state = sessionById(params?.sessionId);
    if (state === undefined) {
      if (message.method === "session/cancel") {
        if (typeof params?.sessionId === "string" && !claimed.has(params.sessionId)) {
          stopWithFailure(undefined, `Unknown replay session ${params.sessionId}`, message);
        }
        // A cancel for a closed session is a no-op; the prompt already ended.
        return;
      }
      sendError(message.id, -32602, `Unknown replay session ${String(params?.sessionId)}`);
      return;
    }

    const actual = logicalIncoming(state, message);
    if (actual === undefined) {
      stopWithFailure(state, "Could not identify outbound ACP frame", message);
      return;
    }
    handleStateMessage(state, message, actual);
  };

  writeMultiStatus();

  input = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    if (stopped || line.trim().length === 0) return;
    try {
      handleMessage(JSON.parse(line) as JsonRpcMessage);
    } catch (cause) {
      stopWithFailure(undefined, "Failed to decode outbound ACP JSON-RPC", String(cause));
    }
  });

  input.on("close", () => {
    if (stopped) return;
    const current = aggregate();
    if (current.cursor !== current.total) {
      stopWithFailure(undefined, "ACP replay input closed before transcript completion");
    }
  });
}

if (isMultiSessionTranscript(transcript)) {
  runMultiSessionTranscript(transcript);
} else {
  runLegacyTranscript(transcript);
}
