Status: ready-for-agent

## Problem Statement

Kiro threads are expensive because every thread starts its own `kiro-cli acp` process and Node ACP server. A single idle Kiro thread costs about 331 MB RSS and 199 MB footprint; three threads cost about 1 GB RSS and 600 MB footprint, and an active turn can push the group to roughly 1.5 GB. The cost is per process, not per conversation, so opening another Kiro thread repeats the same large baseline.

Kiro's ACP server exposes multi-session protocol primitives, but T3's ACP adapter currently models one provider session as one provider thread. Users want a Codex-style shared Kiro session: one process that serves several threads, with each thread keeping its own conversation, model, runtime mode, workspace, MCP credentials, and background work. They also want the existing per-thread Kiro path to remain usable, unchanged, and selectable.

## Solution

Add an opt-in **Kiro process mode** to each Kiro provider instance:

- `per-thread` (default): the existing behavior, one Kiro process per thread.
- `shared`: one Kiro provider session and one Kiro process serve multiple provider threads.

The mode is a per-provider-instance setting, not a new driver. A user can keep an existing per-thread Kiro instance and add a second shared Kiro instance; both can run at the same time and use the same or different credentials.

Shared mode is delivered in two stages. Stage one builds and validates the shared ACP connection layer while keeping the one-provider-session-per-thread model and the multi-thread-session capability off. Stage two turns on the shared provider session for Kiro and makes the mode public. The staged path prevents a semantic change under an already-public setting.

## Security Boundary

T3 does not replace Kiro's permission storage and does not override the user's Kiro trust configuration. With the normal `KIRO_HOME`, Kiro loads `~/.kiro/settings/permissions.yaml` (and any workspace or agent rules it trusts) before it decides whether to send a permission request to T3.

Consequently, Kiro's `approval-required` is a request policy, not a hard security boundary. A matching global, workspace, or agent `allow` rule can execute a command, write a file, or call an MCP tool without T3 seeing a request. T3 can enforce policy only for requests Kiro delegates to it; it must not claim OS-level sandboxing, workspace isolation, or the ability to override saved trust.

The initial shared release accepts this limitation to preserve the existing Kiro login, agents, hooks, MCP configuration, and workflows. The limitation must be visible in provider documentation and settings copy. Users who need a hard boundary must use a separate Kiro profile or wait for Kiro to expose per-session permission/sandbox control. T3 must still fail closed for unknown native sessions and must never mix T3-routed requests between provider threads.

## User Stories

1. As a Kiro user, I want my existing per-thread Kiro instance to keep working exactly as it does today, so that upgrading T3 does not change my current workflow.
2. As a Kiro user, I want to create a second Kiro provider instance with shared process mode, so that I can compare both modes and use the one that fits my machine.
3. As a Kiro user, I want several Kiro threads to share one provider process, so that memory no longer grows by roughly 200 MB for every idle thread.
4. As a Kiro user, I want each shared-mode thread to keep its own conversation history, so that sharing a process never mixes messages or tool output between threads.
5. As a Kiro user, I want each shared-mode thread to keep its own model selection, so that changing the model in one thread does not change the model in another.
6. As a Kiro user, I want each shared-mode thread to keep its own runtime mode, so that switching one thread between Supervised and Full access does not restart or detach the other threads.
7. As a Kiro user, I want each shared-mode thread to keep its own working directory and additional workspace roots, so that T3-routed file, terminal, and MCP work stays associated with the intended project. Kiro's own global allow rules may still permit actions outside that workspace, and the UI must say so.
8. As a Kiro user, I want each shared-mode thread's T3-routed MCP requests to use that thread's endpoint and authorization, so that T3 never supplies another thread's credentials. Kiro's globally configured MCP servers remain outside T3's control.
9. As a Kiro user, I want every permission request Kiro sends to reach the thread that triggered it, so that I never approve a command for the wrong conversation.
10. As a Kiro user, I want file-read, file-write, and terminal requests that Kiro delegates to T3 to reach the correct thread, so that T3-governed tools operate in the intended workspace and under the intended policy.
11. As a Kiro user, I want concurrent prompts across shared-mode threads to run if Kiro supports concurrency, so that I can use the shared process for parallel work.
12. As a Kiro user, I want prompts to queue predictably if Kiro serializes work inside one process, so that the UI does not claim parallelism the provider cannot deliver.
13. As a Kiro user, I want stopping or cancelling one thread to leave the other shared-mode threads running, so that one interrupted task does not disrupt unrelated work.
14. As a Kiro user, I want archiving one thread to close only that thread's native session, so that the remaining threads keep their process and context.
15. As a Kiro user, I want reopening an archived shared-mode thread to restore its native Kiro conversation, so that archiving is a memory-saving action rather than a history loss.
16. As a Kiro user, I want a clear error when restoring a native Kiro conversation fails, so that I can retry or deliberately start fresh instead of silently losing context.
17. As a Kiro user, I want a shared Kiro process crash to fail every thread attached to it with a clear explanation, so that I understand why several threads stopped at once.
18. As a Kiro user, I want the next turn after a shared-process crash to start a fresh shared process, so that I can continue without changing the provider instance.
19. As a Kiro user, I want the shared process to stay warm briefly after the last thread unloads, so that reopening a thread immediately does not pay a cold-start penalty.
20. As a Kiro user, I want the shared process to exit after that warm period, so that idle Kiro threads do not keep hundreds of megabytes reserved indefinitely.
21. As a Kiro user, I want both a per-thread Kiro instance and a shared Kiro instance to run simultaneously, so that I can use different accounts or isolate an experimental workflow.
22. As a Kiro user, I want to see which process mode a Kiro instance uses, so that I can choose the safer per-thread path or the memory-saving shared path deliberately.
23. As a Kiro user, I want the startup status for MCP authentication or session setup to name the correct thread, so that a shared process with several starting threads is understandable.
24. As a Kiro user, I want background tasks and subagents to remain associated with the thread that started them, so that a result from one thread never appears in another.
25. As a Kiro user, I want context usage, model metadata, and turn status to stay per-thread in shared mode, so that the UI remains accurate.
26. As a Kiro user, I want checkpoint, rollback, and fork behavior to remain per-thread in shared mode, so that shared infrastructure does not weaken conversation safety.
27. As a Kiro user, I want shared mode to fail closed when an unknown native session ID arrives, so that a routing bug cannot cross thread boundaries.
28. As a Kiro user, I want to be told whether Kiro serializes prompts in one process and that Kiro's saved global allow rules can bypass T3 approvals, so that I can make an informed trade-off.
29. As a maintainer, I want the multi-session capability to live behind an ACP flavor flag, so that other ACP providers keep their current single-session behavior.
30. As a maintainer, I want both Kiro process modes covered by replay-based tests, so that future ACP changes cannot silently break the default or shared path.
31. As a maintainer, I want a real three-thread spike with memory, routing, and trust-boundary measurements, so that shared mode is enabled only after the provider proves it can host multiple sessions and the bypass limitation is recorded.
32. As a maintainer, I want the existing per-thread Kiro path to remain the default until shared mode passes the spike and routing tests, so that an experimental memory optimization cannot regress most users.
33. As a maintainer, I want the domain glossary to distinguish a Thread from a Provider thread, so that future provider-session work does not reintroduce the single-thread assumption.
34. As a maintainer, I want an accepted ADR for the two-mode Kiro design, so that the compatibility and failure trade-offs are recorded where future changes can find them.

## Implementation Decisions

- Add a **Kiro process mode** setting to the Kiro provider settings schema. Values are `per-thread` and `shared`; existing instances decode to `per-thread` and keep their current behavior.
- Keep one `kiro` driver kind. Do not add a `kiro-shared` driver. Two provider instances of the same driver may use different process modes.
- Default the new setting to `per-thread`. Do not migrate existing provider instances or threads automatically.
- Stage one implements a shared ACP connection layer only. It keeps one provider session per thread and leaves the multi-thread-session capability off. It is an internal milestone and is not a public `shared` mode.
- Stage two enables a shared provider session for Kiro, declares `supportsMultipleProviderThreadsPerSession` for that instance, and exposes the public `shared` value.
- In shared mode, one Kiro provider instance has one provider session and one Kiro process, shared by all attached threads and projects under that instance.
- Implement multi-session support in the shared ACP adapter behind a flavor flag. Do not fork the ACP adapter into a Kiro-only copy. Other ACP providers keep the flag off.
- Extract the shared ACP connection concerns from the per-session runtime: child process, ACP client, initialize handshake, stderr, termination, and client-request routing become connection-scoped. Session-level state stays provider-thread-scoped.
- Maintain a provider-thread map inside the shared session. Active session ID, active turn, event queue, mode/config state, tool calls, background work, and checkpoints must be addressed by provider thread rather than by one shared active session.
- Route every session-scoped message by native session ID: session updates, permission requests, elicitation, file reads and writes, terminal requests, MCP connect/message/disconnect, and unknown extension requests. An unknown session ID must fail closed.
- Configure model, Kiro agent mode, reasoning effort, autopilot, and interaction mode per provider thread's ACP session. A change in one thread must not rewrite another thread's configuration.
- Support per-thread runtime-mode changes in shared mode. The shared Kiro session must not report that runtime-mode switching is unsupported, because that would force a whole-session detach when one thread changes between Supervised and Full access.
- Pass each provider thread's working directory, additional workspace roots, and MCP server context when creating its ACP session. The shared process must not assume one workspace.
- Use the provider-thread ID in startup-phase reporting where the provider session reports setup progress, so clients can attribute MCP authentication or session launch to the correct thread.
- On thread unload or archive, close that provider thread's native ACP session and keep the shared session alive for other threads. Resume the closed provider thread with `session/load` when it is reopened.
- If `session/load` fails, surface a provider error on that thread. Do not silently create a fresh native session or auto-fallback to per-thread mode in the first version.
- If the shared process exits or crashes, fail all attached provider threads with a clear termination error. Do not auto-restart or auto-fallback in the first version; the next turn may open a fresh shared session.
- When the last provider thread unloads, keep the shared process warm for 60 seconds, then close it. A new thread during the warm period reuses the process.
- Allow Kiro to determine whether prompts from different sessions run concurrently or serialize. Record the result in the spike and do not promise parallel execution in the UI or docs if Kiro serializes.
- Keep the per-thread path as a separate, unchanged runtime choice. Both modes must be able to run in the same environment at the same time.
- Add no new driver-level capability that forces all Kiro instances into shared mode. The capability and process mode are per provider instance.
- Use the user's normal `KIRO_HOME` for both process modes in the initial release. Do not create a managed Kiro profile, rewrite the user's `permissions.yaml`, or silently copy/delete their trust configuration.
- Treat Kiro's saved `allow` rules as outside T3's control. The permission UI must not imply that `approval-required` prevents actions Kiro auto-approves.
- Expose the trust-boundary limitation in the Kiro provider settings description and the Kiro user documentation. The docs must distinguish T3-routed requests from actions Kiro executes under its own trust rules.
- Keep the existing one-process-per-thread model as the compatibility baseline. Shared mode is an opt-in memory optimization, not a security-hardening mode.
- Update the shared vocabulary so **Session** may host several **Provider threads** and **Thread** names the app-level conversation that maps to one provider thread at a time.

## Testing Decisions

- Test external behavior at the highest existing seam: the Kiro adapter replay harness, which drives the real ACP adapter through a replay agent. Extend the replay agent to host more than one native session in one process so the tests exercise the actual shared connection and routing boundary.
- Prefer extending the existing Kiro adapter replay tests and ACP replay fixtures over creating a second harness. Do not add a browser or mobile test for a server-only behavior.
- Cover shared mode with two or three provider threads in one shared session: independent assistant output, independent event streams, and no T3-routed cross-thread tool or message mixing.
- Cover per-thread configuration isolation: model, runtime mode, interaction mode, working directory, additional roots, and MCP server context. Changing one thread must leave the others unchanged.
- Cover client-request routing: permission, elicitation, file read/write, terminal, and MCP requests Kiro sends to T3 reach the owning thread. An unknown native session ID fails closed.
- Cover the accepted trust bypass explicitly: a real Kiro installation with a global `allow` rule executes a cross-workspace command without a T3 permission request. Record the result and assert that docs/UI describe `approval-required` as a request policy, not a hard boundary.
- Cover lifecycle: archiving one thread leaves the others running; reopening uses `session/load`; a load failure is visible; the last unload keeps the process warm for 60 seconds and then closes it. Use the test clock for the warm period, never a real sleep.
- Cover termination: a shared process exit fails all attached threads with one termination reason, and a later turn can open a new shared session.
- Cover the default path as a regression: existing Kiro adapter tests, one process per thread, unchanged behavior, and no accidental multi-thread capability.
- Reuse the existing Codex shared-session orchestration tests as prior art for provider-session attachment, startup phases, and per-thread background-work probes; do not duplicate those orchestration cases in Kiro-specific tests.
- Add a real Kiro spike outside CI: three threads in one process, concurrent prompts, different working directories, different models, different runtime modes, and different MCP credentials. Measure idle and active footprint, confirm no T3-routed cross-talk, record whether prompts serialize, and record the global-trust bypass.
- The spike gate is: three sessions in one process, correct routing for every permission/file/terminal/MCP request Kiro sends to T3, no T3-routed cross-thread mixing, no unknown-session fallback, and a total idle footprint below 300 MB when the user has no user-level stdio MCP servers. If the user has configured stdio MCP servers, record the per-session cost and warn in the docs; that is a configuration cost, not a shared-session routing failure. The global `allow` bypass is an accepted, documented limitation and does not stop stage two. A T3 routing failure or the memory gate in the no-MCP baseline stops stage two.

## Out of Scope

- Changing the default Kiro process mode for existing users.
- A new Kiro driver kind or a second provider list entry per mode.
- Automatic restart of a crashed shared process.
- Automatic fallback from shared mode to per-thread mode.
- Guaranteeing parallel prompt execution if Kiro serializes sessions in one process.
- Sharing one process across different Kiro provider instances or different accounts.
- A hard security boundary against Kiro's global, workspace, or agent `allow` rules.
- A managed Kiro profile that overrides the user's saved permissions.
- OS-level sandboxing of Kiro tools.
- Upstream Kiro bundle splitting, V8 snapshots, or a compiled binary.
- The legacy Kiro v2 engine.
- Migrating existing per-thread Kiro threads into shared mode.
- Changing checkpoint, fork, or rollback semantics beyond preserving them per thread.

## Further Notes

- The accepted ADR is `docs/adr/0001-kiro-shared-provider-session.md`.
- The shared vocabulary now distinguishes a **Thread** from a **Provider thread** and allows a **Session** to host several provider threads.
- The memory target is one Kiro process for three idle threads, with total footprint below 300 MB instead of roughly 600 MB when no user-level stdio MCP servers are configured. Each user-level stdio MCP server is still started per Kiro session.
- If T3-routed requests cross provider threads, stop and revisit the scope. If Kiro's own saved `allow` rules execute a cross-workspace action without asking T3, record it and document the limitation; do not claim the isolation gate passed.
- If Kiro serializes prompts, shared mode still ships for memory savings, but the UI and documentation must state that it does not guarantee parallel execution.
- Stage one is internal dogfood only. Users see `per-thread` until stage two is proven; this avoids changing the meaning of a public setting between releases.
- The current Kiro CLI has no supported switch to ignore saved permissions. `--trust-tools=` can add trust but cannot remove an existing `allow`; a separate `KIRO_HOME` is the only tested way to make T3 the permission authority.
