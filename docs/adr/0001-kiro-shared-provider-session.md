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
- In shared mode, one provider session and one Kiro process host multiple provider threads. Model, runtime mode, workspace, MCP context, permissions, and checkpoints remain provider-thread-scoped.
- Keep the shared path behind hidden internal flags until a real three-thread spike proves routing isolation and the memory gate. Only then expose the public setting.
- Fail closed on unknown native session IDs. A process exit fails every attached provider thread; the next turn may start a fresh process. Do not auto-fallback to per-thread mode.
- After the last provider thread unloads, keep the process warm briefly, then close it. Do not close the process when an individual lane unloads.

## Consequences

Shared mode reduces idle memory and process count, but a crash has a larger blast radius and shared mode does not guarantee parallel prompt execution if Kiro serializes sessions. The per-thread path remains the safer default and the compatibility baseline.
