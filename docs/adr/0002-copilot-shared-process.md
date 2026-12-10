---
status: accepted
---

# Copilot shared process behind a per-instance process mode

Copilot will gain an opt-in shared **Process mode** for one provider instance. Existing instances keep the per-thread path and default behavior. Stage 1 shares only the Copilot process and ACP connection; every **Thread** still opens its own provider session and native ACP session.

## Context

Copilot's idle cost is dominated by its CLI process. In three controlled runs on Linux aarch64 with Copilot CLI 1.0.121 and `claude-haiku-4.5`, one open thread used one provider root, two OS processes, 300.36 MB RSS, and 262.99 MB PSS. Three idle threads used three roots, six processes, 905.24 MB RSS, and 482.96 MB PSS. Each additional idle thread cost about 110 MB PSS and 302 MB RSS.

A raw ACP probe against the same Copilot version hosted two native sessions in one process. Their prompts ran concurrently, their text streams, cwd, model selection, close, and load behavior stayed separate, and an unknown native session ID failed. T3 already routes session-scoped ACP traffic by native session ID in its shared connection layer.

## Decision

- Add `processMode: "per-thread" | "shared"` to ACP registry provider settings, defaulting to `per-thread`. Honor it only for Copilot in this change.
- Keep the setting hidden from provider settings forms until the shared path passes the isolation and memory gate. Other ACP agents keep one process per provider session.
- Extract process and connection ownership from the Kiro adapter into a reusable ACP connection helper. Kiro and Copilot compose the same helper with their own spawn builders.
- In shared mode, resolve the Copilot executable once for the instance's shared connection and route every provider session through it. Each provider session still creates its own native ACP session.
- Use the first attached lane's cwd for the process spawn. Send each lane's cwd, additional roots, and MCP servers on its own session setup.
- Strip thread-scoped environment variables from the shared process. Instance environment, Copilot home, login, and process-level settings remain connection-scoped.
- Do not set `supportsMultipleProviderThreadsPerSession`. Orchestration attach, unload, provider-session identity, and crash recovery keep the existing per-thread semantics.
- Close only the owning native session on unload. Keep the process warm briefly after the last provider session unloads, then terminate it. A new lane during the warm period reuses the connection.
- A shared process exit fails every attached lane. The next turn may open a fresh process. Do not auto-restart or fall back to per-thread mode.
- Route permissions, elicitation, file, terminal, MCP, subagent, and compaction traffic by native session ID. Fail closed for an unknown native session ID.
- Copilot CLI 1.0.124 and newer exposes the active native session as
  `COPILOT_AGENT_SESSION_ID` to shell children. In shared mode, register that opaque value with the
  owning Thread only after ACP session activation and release it with the lane or shared process
  generation. The shared root also receives an opaque process-generation marker. Listener
  discovery keeps terminal ownership authoritative, then prefers an explicit T3 Thread marker
  over the live provider-native alias.
- Unknown, missing, or released aliases do not establish ownership. Ambiguity can only defer cleanup
  for a candidate lane of the same active provider-process instance; it never assigns an arbitrary
  Thread. Older or unknown Copilot versions do not claim precise alias ownership.
- Windows has no process-group boundary between a shared root's runtime children and user shells,
  so process-only ambiguity is not used there. An explicit T3 Thread marker or precise native
  alias still establishes ownership.

## Gate

Run the same workload before and after with three projects, the same model, prompts, provider settings, and sampling schedule. At three idle threads, require one provider root, two OS processes, no new root when threads two and three start, and no cross-session text, cwd, model, permission, MCP, subagent, or compaction contamination.

Pass at PSS at or below 70% of the per-thread three-thread median; target 65%, with 300 MiB as a stretch target. The one-root fixed cost makes a 55% target unattainable. Keep warm-turn median latency within 1.25x and cold server-ready time within 1.5x of the per-thread baseline. Record active-turn peak but do not hard-gate it.

The shared path passed the three-thread gate on Copilot CLI 1.0.121: one provider root, two OS processes, and 281.84 MB PSS median, 58.4% of the per-thread baseline. A cold-start `session/load` restored a closed session's conversation, and a subagent file-write permission request carried the root native session ID. The setting is visible for the registry Copilot instance and hidden for other ACP agents. Local `copilot` installs keep it hidden because the local ACP form has no per-agent visibility; they can still set it through provider configuration.

## Security boundary

Sharing a process does not add a sandbox. With the normal Copilot home, Copilot's own saved trust and allow rules can run tools without asking T3, including outside the current workspace. `approval-required` governs only requests Copilot delegates to T3 and is not a security boundary. Different accounts or process-level settings require different provider instances.

The native session alias is process-discovery attribution, not authentication or authorization.
It does not place `T3CODE_THREAD_ID`, a T3 MCP endpoint, or T3 MCP authorization on the shared root
process. The process-generation marker is also attribution-only. This is distinct from Kiro's
metadata-based per-session shell environment: Copilot executes shell commands itself, and its native
session environment supplies the precise attribution signal.

## Consequences

Shared mode removes the per-thread process baseline while keeping provider-session and orchestration semantics unchanged. A crash has a larger blast radius, and shared mode cannot guarantee concurrent prompts if Copilot serializes native sessions. The per-thread path remains the default and the compatibility baseline.
