// @effect-diagnostics nodeBuiltinImport:off
// A minimal Kiro ACP peer that answers `initialize` and `session/list` the way
// kiro-cli 3.8.2 does; remote (cloud sandbox) sessions need `_meta.kiro` dispatch fields.
import * as NodeReadline from "node:readline";

const advertiseRemote = process.env.KIRO_PEER_NO_REMOTE !== "1";
const localPageSize = Number(process.env.KIRO_PEER_LOCAL_PAGE_SIZE ?? 100);

const localSessions = [
  { sessionId: "sess_local_1", cwd: "/work/project", title: "Local one" },
  { sessionId: "sess_local_2", cwd: "/work/project", title: "Local two" },
  { sessionId: "sess_other", cwd: "/work/other", title: "Other project" },
].map((session) => ({
  ...session,
  updatedAt: "2026-12-01T00:00:00.000Z",
  _meta: { kiro: { source: "local", executionTarget: { kind: "local" } } },
}));

const remoteSessions = [
  { sessionId: "cloud-1", title: "Remote session cloud-1" },
  { sessionId: "cloud-2", title: "codex" },
].map((session) => ({
  ...session,
  cwd: "",
  updatedAt: "2026-12-04T01:21:10.600Z",
  _meta: {
    kiro: { source: "remote", executionTarget: { kind: "cloud-sandbox" }, status: "idle" },
  },
}));

const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

const listSessions = (params: {
  readonly cwd?: string | null;
  readonly cursor?: string | null;
  readonly _meta?: {
    readonly kiro?: { readonly sessionSource?: string; readonly listScope?: string };
  };
}) => {
  const kiro = params._meta?.kiro;
  if (kiro?.sessionSource === "remote") {
    return kiro.listScope === "user" && advertiseRemote
      ? { sessions: remoteSessions }
      : { sessions: [] };
  }
  const matching = localSessions.filter(
    (session) => params.cwd == null || session.cwd === params.cwd,
  );
  const start = params.cursor == null ? 0 : Number(params.cursor);
  const page = matching.slice(start, start + localPageSize);
  return start + localPageSize < matching.length
    ? { sessions: page, nextCursor: String(start + localPageSize) }
    : { sessions: page };
};

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const request = JSON.parse(line) as { id?: number; method: string; params?: never };
  if (request.id === undefined) return;
  switch (request.method) {
    case "initialize":
      write({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { list: {} },
            _meta: {
              kiro: {
                sessionSources: advertiseRemote ? ["local", "remote"] : ["local"],
                sessionListScopes: advertiseRemote ? ["workspace", "user"] : ["workspace"],
                executionTargets: advertiseRemote ? ["local", "cloud-sandbox"] : ["local"],
              },
            },
          },
          authMethods: [],
        },
      });
      return;
    case "session/list":
      write({ jsonrpc: "2.0", id: request.id, result: listSessions(request.params ?? {}) });
      return;
    default:
      write({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: `Method not found: ${request.method}` },
      });
  }
});
