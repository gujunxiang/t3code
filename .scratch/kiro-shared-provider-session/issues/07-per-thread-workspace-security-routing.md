# 07: Per-thread workspace and request routing

**What to build:** Every shared provider thread gets its own working directory, additional workspace roots, MCP server configuration and credentials, permission posture, and filesystem and terminal context. Permission, elicitation, file, terminal, MCP, and extension requests that Kiro delegates to T3 route to the thread that owns the native session. Unknown sessions fail closed. Background tasks, subagents, and startup or MCP-authentication status stay attributed to the originating thread. This ticket does not claim a hard boundary against Kiro's own saved allow rules.

**Blocked by:** 05.

**Status:** resolved

**Resolution:** Implemented in `2c86c65a9d`. Shared lanes now create ACP sessions with their own cwd, additional roots, MCP endpoint/credentials, and permission posture. ACP requests route by native session ID and fail closed for unknown sessions; MCP bridge server/connection IDs are session-scoped. Kiro `_kiro/mcp/status` is surfaced as thread-attributed extension status, and clients filter statuses to the current thread. Two-lane replay covers T3-routed workspace context, MCP credentials, permission/subagent routing, and status attribution. Global allow bypass is documented separately in the spec and Ticket 09.

- [ ] Each ACP session is created with its thread's working directory, additional roots, and MCP context; T3-routed file and terminal requests use the owning thread's context.
- [ ] Permission and elicitation requests appear on the owning thread and never on a sibling.
- [ ] File read/write, terminal, MCP connect/message/disconnect, and unknown extension requests route by native session ID to the owning thread.
- [ ] A request with an unknown native session ID is rejected with a clear error and never falls back to another thread.
- [ ] Background tasks and subagents report results and status to the thread that started them.
- [ ] Startup phases and MCP authentication status name the correct thread.
- [ ] Tests cover two threads with different workspaces and different MCP credentials, including a denied cross-workspace request when Kiro delegates the request to T3.
