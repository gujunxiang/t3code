---
status: accepted
---

# Kiro shared provider session behind a per-instance process mode

Kiro will gain an opt-in shared **Session** so one Kiro process can host several **Provider threads**. Existing Kiro **Provider instances** keep the per-thread path and default behavior; the shared path is selected per instance. Kiro's memory cost is per process, and a shared process changes failure and unload semantics, so the two paths stay independently selectable.

## Context

Kiro's idle cost is dominated by the CLI/ACP process, not by conversation size. A per-thread instance therefore pays roughly the same baseline for every open thread. Kiro's ACP server already supports several native sessions in one process, and T3's shared connection layer can route session-scoped traffic by native session ID.

Sharing a process also couples the threads: a crash affects every attached provider thread, unload must close only the owning native session, and provider configuration must be applied per native session. These are different failure and lifecycle semantics from the existing path, so enabling them under an already-public setting would be a surprise.

## Decision

- Keep `per-thread` as the default for every existing and new Kiro instance.
- Add `shared` as an opt-in per-instance process mode. Both modes can run side by side, with separate processes and credentials.
- In shared mode, one provider session and one Kiro process host multiple provider threads. Model, runtime mode, workspace, MCP context, T3-routed permission requests, and checkpoints remain provider-thread-scoped.
- Give each native Kiro session a `_meta.kiro.shellEnvironment` mapping from its workspace roots
  to `T3CODE_THREAD_ID`. Kiro applies that identity to shell children, so listener discovery can
  attribute a development server without putting one thread's identity on the shared process.
- Compose shared provider-session behavior around the existing ACP adapter rather than forking it. The connection routes by native session ID; other ACP providers keep their single-session behavior.
- Keep the shared path behind hidden internal flags until a real three-thread spike proves routing isolation and the memory gate. The gate passed against `kiro-cli` 3.8.2, so the per-instance `processMode` setting is now public.
- Fail closed on unknown native session IDs. A process exit fails every attached provider thread; the next turn may start a fresh process. Do not auto-fallback to per-thread mode.
- After the last provider thread unloads, keep the process warm briefly, then close it. Do not close the process when an individual lane unloads.

## Security boundary

T3 does not replace Kiro's permission store. With the normal `KIRO_HOME`, Kiro consults `~/.kiro/settings/permissions.yaml` and any trusted workspace or agent rules before it decides whether to send a permission request to T3. A matching global, workspace, or agent `allow` rule can execute a command, write a file, or call an MCP tool without T3 seeing a request.

`approval-required` therefore applies only to requests Kiro delegates to T3. It is a request policy, not a security boundary, and shared mode adds neither OS-level sandboxing nor hard workspace isolation. The initial release accepts this limitation to preserve the user's existing Kiro login, agents, hooks, and MCP configuration. A separate Kiro profile is required for a hard boundary.

The shell environment is attribution data, not a boundary. T3 inserts only the app Thread ID.
T3 MCP endpoints, authorization, and bridge credentials stay on the per-lane MCP configuration.
Kiro 3.10.1 is the minimum version recorded as recognizing `_meta.kiro.shellEnvironment`, and a
live T3 shared-mode spike verified that a shell child receives the per-session Thread ID while the
shared process remains unmarked. A parsed older version leaves the extension out and keeps the
previous behavior; unknown versions keep sending the additive field.

## Consequences

Shared mode reduces idle memory and process count, but a crash has a larger blast radius and shared mode does not guarantee parallel prompt execution if Kiro serializes sessions. The per-thread path remains the safer default and the compatibility baseline. Neither mode changes Kiro's own trust boundary: saved allow rules can still run tools without a T3 request.
