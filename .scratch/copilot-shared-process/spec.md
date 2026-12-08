Status: implemented-stage-1

## Problem Statement

Copilot pays for a complete process tree per provider thread. In a controlled three-run baseline on this machine, one open provider thread had one Copilot root and two OS processes at 263 MB PSS; two threads had two roots and four processes at 376 MB PSS; three threads had three roots and six processes at 483 MB PSS. Every extra idle thread added roughly 110 MB PSS and 300 MB RSS. Opening a few Copilot threads across projects therefore costs hundreds of megabytes even when none of them is working.

Copilot's ACP server already supports several native sessions in one process. A protocol-level probe against Copilot CLI 1.0.121 hosted two distinct sessions in one process, ran their prompts concurrently, and kept their cwd, model selection, events, close, and load behavior separate. T3 currently opens one Copilot process per provider session, so it never uses that capability.

Kiro has an accepted shared-provider-session design. Codex uses one app-server process with several native threads. Copilot needs a comparable memory optimization, but a full Kiro-style outer provider session is not required to capture most of the benefit and would change orchestration attach semantics.

## Solution

Add an opt-in **shared process mode** for GitHub Copilot provider instances.

- `per-thread` remains the default: one Copilot process per provider session, exactly as today.
- `shared`: one Copilot ACP process and connection serves every provider session attached to that provider instance.
- Stage 1 shares the process and connection only. Each app thread still opens its own provider session and its own native ACP session. The adapter does not advertise `supportsMultipleProviderThreadsPerSession`, so orchestration attach, unload, and provider-session identity stay unchanged.
- Each provider thread keeps its own conversation, model, runtime mode, interaction mode, cwd, additional roots, MCP servers and credentials, permission requests, subagents, compaction, checkpoint, fork, and background work.
- One shared process has one Copilot login and one process-level configuration. Different accounts or process-level settings require different provider instances.
- A crash ends every provider thread attached to that process. The next turn may open a fresh process. There is no automatic restart or fallback to per-thread mode.
- The process stays warm briefly after the last attached provider session unloads, then exits.
- The mode is measured before and after with the same workload. It is not exposed as a normal setting until the shared path passes the gate and its isolation tests.

## User Stories

1. As a Copilot user, I want my existing per-thread instance to keep working exactly as it does today, so that upgrading T3 does not change my current workflow.
2. As a Copilot user, I want to create or configure a second Copilot instance with shared process mode, so that I can compare both modes and choose the one that fits my machine.
3. As a Copilot user, I want several Copilot threads on one instance to share one process, so that idle memory no longer grows by a process tree for every open thread.
4. As a Copilot user, I want each shared-mode thread to keep its own conversation history, so that sharing a process never mixes messages or tool output.
5. As a Copilot user, I want each shared-mode thread to keep its own model selection, so that changing the model in one thread does not change another.
6. As a Copilot user, I want each shared-mode thread to keep its own runtime mode, so that switching one thread between approval-required and full access does not restart or detach the other threads.
7. As a Copilot user, I want each shared-mode thread to keep its own interaction mode, so that planning in one thread does not put another thread into plan mode.
8. As a Copilot user, I want each shared-mode thread to keep its own working directory and additional workspace roots, so that file, shell, and MCP work stays associated with the intended project.
9. As a Copilot user, I want each shared-mode thread's T3-routed MCP requests to use that thread's endpoint and authorization, so that T3 never supplies another thread's credentials.
10. As a Copilot user, I want Copilot's own MCP configuration to remain under Copilot's control, so that T3 does not silently rewrite my trusted servers.
11. As a Copilot user, I want every permission request Copilot sends to T3 to reach the thread that triggered it, so that I never approve a command for the wrong conversation.
12. As a Copilot user, I want file, terminal, elicitation, and MCP requests that Copilot delegates to T3 to reach the owning thread, so that T3-governed tools operate in the intended workspace and under the intended policy.
13. As a Copilot user, I want subagent output and completion to stay with the thread that started the subagent, so that a result never appears in a sibling thread.
14. As a Copilot user, I want auto-compaction to stay with the thread that triggered it, so that context accounting and summaries remain accurate.
15. As a Copilot user, I want checkpoints, rollback, and fork behavior to remain per-thread, so that shared infrastructure does not weaken conversation safety.
16. As a Copilot user, I want background work and async shell activity to remain associated with the thread that started it, so that a wake-up never lands in another conversation.
17. As a Copilot user, I want stopping or cancelling one thread to leave the other shared-mode threads running, so that one interrupted task does not disrupt unrelated work.
18. As a Copilot user, I want archiving or unloading one thread to close only that thread's native session, so that the other threads keep their context and the process.
19. As a Copilot user, I want reopening an archived shared-mode thread to restore its native Copilot conversation with `session/load`, so that archiving saves memory without losing history.
20. As a Copilot user, I want a clear error if restoring a native session fails, so that I can retry or deliberately start fresh instead of silently losing context.
21. As a Copilot user, I want a shared Copilot process crash to fail every attached thread with a clear explanation, so that I understand why several threads stopped at once.
22. As a Copilot user, I want the next turn after a crash to start a fresh shared process, so that I can continue without changing the provider instance.
23. As a Copilot user, I want the shared process to stay warm briefly after the last thread unloads, so that reopening a thread immediately does not pay a cold-start penalty.
24. As a Copilot user, I want the shared process to exit after that warm period, so that idle Copilot threads do not keep hundreds of megabytes reserved indefinitely.
25. As a Copilot user, I want both a per-thread instance and a shared instance to run at the same time, so that I can use different accounts or isolate an experimental workflow.
26. As a Copilot user, I want to see which process mode an instance uses, so that I can choose the safer per-thread path or the memory-saving shared path deliberately.
27. As a Copilot user, I want the shared mode's crash blast radius and shared-login limitation stated where I choose the mode, so that the trade-off is not a surprise.
28. As a Copilot user, I want the setting to remain hidden or clearly experimental until the shared path is proven, so that an unfinished memory optimization cannot change my default behavior.
29. As a Copilot user, I want shared mode to fail closed when an unknown native session ID arrives, so that a routing bug cannot cross thread boundaries.
30. As a Copilot user, I want to be told if Copilot serializes prompts inside one process, so that I do not expect parallelism the provider cannot deliver.
31. As a Copilot user, I want a documented before/after memory result, so that I can judge whether shared mode is worth the crash blast radius.
32. As a maintainer, I want the shared process and connection lifecycle to live in one reusable ACP layer, so that Kiro and Copilot do not fork the same refcount, spawn, and termination logic.
33. As a maintainer, I want the existing Kiro shared behavior to keep its current semantics, so that generalizing the connection helper does not regress Kiro.
34. As a maintainer, I want Copilot shared mode to keep one provider session per app thread, so that orchestration and provider-session semantics do not change in Stage 1.
35. As a maintainer, I want a multi-session replay test at the ACP registry adapter seam, so that future ACP changes cannot silently break routing or lifecycle.
36. As a maintainer, I want the default per-thread path covered as a regression, so that enabling shared mode never changes users who did not opt in.
37. As a maintainer, I want the real Copilot spike to record process count and PSS, so that the ship decision is based on evidence rather than the process count alone.
38. As a maintainer, I want the benchmark to use an isolated T3 home and Copilot home, so that measuring never reads or writes the developer's live state.
39. As a maintainer, I want an accepted ADR for the Stage 1 boundary, so that a future reader understands why this is not a full shared provider session.
40. As a maintainer, I want the glossary to distinguish process mode from provider-session sharing, so that later provider work does not conflate the two.

## Implementation Decisions

- Add a per-instance `processMode` setting to the ACP registry provider settings with values `per-thread` and `shared`; default to `per-thread`. Honor the value only for Copilot in this change. Other ACP registry agents keep their current one-process-per-provider-session behavior.
- Keep the setting hidden from normal provider settings forms until the shared path passes the isolation and memory gate. After the gate, expose it with copy that states the crash blast radius and the shared-login limitation. Do not expose it for non-Copilot ACP agents.
- Extract the connection ownership currently embedded in the Kiro adapter into a reusable ACP connection helper. The helper owns the child process, initialization, ACP connection, active-session refcount, warm-idle close, termination broadcast, and the spawn builder supplied by the caller.
- Parameterize the helper with the provider's spawn builder, base environment, warm timeout, and a test spawn hook. Kiro composes the same helper with its existing spawn behavior and defaults.
- Reuse the existing ACP session runtime transport path instead of forking the ACP adapter. The shared connection supplies a session transport; each provider session still creates its own native session and keeps its own runtime state.
- In the ACP registry adapter, when Copilot shared mode is enabled, resolve the executable once per provider instance, create one shared connection for that instance, and route every provider session's runtime through the shared connection. Preserve the existing auth method, custom-model, MCP, client-capability, and test-hook inputs.
- Keep one provider session per app thread. Do not set `supportsMultipleProviderThreadsPerSession`. Do not add an outer shared-provider-session facade. Do not change orchestration attach, detach, unload, background-work, or provider-session identity behavior.
- Use the first attached lane's cwd for the process spawn. Send each lane's cwd and additional roots on its own `session/new`, `session/load`, or `session/resume` request. Do not assume the process cwd is the thread cwd.
- Strip thread-scoped environment variables from the shared process environment. Instance environment, Copilot home, login, and process-level settings remain connection-scoped. If a feature needs per-thread process environment, it must move to session-scoped configuration or be documented as unsupported in shared mode.
- Send each lane's MCP servers on its own session setup. Keep T3's HTTP MCP endpoint and bearer per lane. The shared connection must scope MCP server IDs and handlers per native session.
- Route permissions, elicitation, file reads and writes, terminal requests, MCP connect/message/disconnect, and unknown extension requests by native session ID. Fail closed for an unknown native session ID.
- Apply model, runtime mode, interaction mode, and other session configuration through the existing per-lane configuration path. Do not claim capabilities on a shared outer session that a lane has not negotiated.
- Keep Copilot's subagent and compaction extension handling session-keyed. Do not let a subagent completion or compaction event from one native session settle or mutate another lane.
- On lane unload or archive, close that lane's native session when the agent advertises `session/close`. Copilot 1.0.121 advertises close. Keep the shared process alive for the remaining lanes.
- On lane resume, use `session/load` or the agent-advertised resume method. Do not call `session/load` for a native session that is still loaded; Copilot returns `already loaded`. Unload must close before resume.
- When the last lane unloads, keep the process warm for the shared warm timeout, then terminate it. A new lane during the warm period reuses the connection.
- If the shared process exits, fail every attached lane with one termination error, clear the connection, and allow the next turn to open a fresh process. Do not auto-restart and do not auto-fallback to per-thread mode.
- Use the instance's normal Copilot login and home. Do not create a managed Copilot profile, copy credentials between instances, or share one process across provider instances. Different accounts require separate instances.
- Measure before and after with the same three projects, model, prompts, provider settings, and sampling schedule. Record process roots, OS process count, RSS, PSS, server-ready time, and per-turn latency for one, two, and three idle threads.
- Gate the shared path at three idle threads: one provider root, two OS processes, no new root when threads two and three start, and no cross-session text, cwd, model, permission, MCP, subagent, or compaction contamination.
- Use a relative memory gate because the one-root fixed cost already dominates the baseline. Pass at PSS at or below 70% of the per-thread three-thread median, target at or below 65%, and treat 300 MiB as a stretch target. The earlier 55% target is not attainable when one Copilot root alone is about 54% of the three-thread baseline.
- Keep warm-turn median latency within 1.25x of the per-thread baseline and cold server-ready time within 1.5x. Record active-turn peak but do not hard-gate it unless it risks OOM.
- Add an ADR for the Stage 1 boundary: shared ACP process and connection, per-thread provider sessions, no multi-thread provider-session capability. Record the measured baseline and the relative gate.
- Add the process-mode term to the domain glossary when the setting is accepted. Keep the glossary free of spawn, refcount, and lifecycle implementation details.

## Testing Decisions

- Test external behavior at the highest existing seam: the ACP registry adapter replay harness. Add a Copilot-flavored case with one spawn and two provider sessions hosted by the existing multi-session ACP peer. Drive real prompts, session updates, permissions, cwd, model, runtime mode, MCP, subagent, compaction, close, load, and termination through that seam.
- Reuse the existing shared-session runtime and connection tests for session-ID routing, unknown-session failure, interleaved tools, cancellation, and termination fan-out. Extend them only where the registry adapter adds wiring that the connection tests cannot reach.
- Keep the default per-thread path as a regression: existing ACP registry tests must still show one spawn per provider session and the unchanged capability set.
- Extend the existing Kiro shared-session tests only as a regression for the extracted connection helper. Do not add a second copy of the Kiro lifecycle suite.
- Add settings decoding coverage for the new process-mode value: default is per-thread, shared decodes, invalid values fail, and non-Copilot instances keep per-thread behavior.
- Do not add a browser or mobile test for a server-only behavior. If the setting becomes public, add the existing provider-settings form coverage and translations for the visible copy; otherwise keep it hidden.
- Use the test clock for the warm timeout. Do not use real sleeps or polling in tests. Drain async work through the existing harness patterns.
- Keep the real Copilot benchmark outside CI. It must use a disposable T3 home and Copilot home, copy rather than symlink the managed CLI, never point at the live user data, and clean up the captured provider processes.
- Prove the gate with three alternating runs, at least ten one-second idle samples per level, and medians rather than a single reading. A spread of 10% or more between A/A runs means rerun before deciding.
- A single bug fix does not need a new standalone test file. Extend the nearest existing replay or runtime suite when it can express the behavior.

## Out of Scope

- A full shared provider session with `supportsMultipleProviderThreadsPerSession` true. That is Stage 2.
- Changing Kiro, Codex, Grok, or any other provider's runtime behavior.
- Sharing one process across different provider instances, accounts, or Copilot homes.
- Automatic restart or automatic fallback to per-thread mode after a shared-process crash.
- A hard security boundary, OS sandbox, or process-level workspace isolation. Copilot's own saved trust and allow rules remain outside T3's control.
- Migrating existing per-thread Copilot threads into a shared instance.
- Changing checkpoint, fork, or rollback semantics beyond preserving them per thread.
- Guaranteeing concurrent prompt execution if Copilot serializes native sessions.
- Changing Copilot CLI itself or requiring an ACP protocol version newer than the one Copilot 1.0.121 reports.
- Public settings UI, translations, and documentation for the mode before the gate passes.
- An active-turn memory hard gate; record it, but do not block the ship decision on it.

## Further Notes

### Measured baseline

Three isolated runs on Linux aarch64, Copilot CLI 1.0.121, `claude-haiku-4.5`, one short prompt per thread, no user-level stdio MCP servers. The provider used the managed npm install copied into a disposable T3 home and a copied Copilot home.

| Threads | Provider roots | OS processes | RSS median | PSS median |
| ------- | -------------- | ------------ | ---------- | ---------- |
| 1       | 1              | 2            | 300.36 MB  | 262.99 MB  |
| 2       | 2              | 4            | 604.74 MB  | 376.40 MB  |
| 3       | 3              | 6            | 905.24 MB  | 482.96 MB  |

Marginal cost was about 110 MB PSS and 302 MB RSS per additional idle thread. Server-ready median was 7.74 s across fresh homes, including migrations. Turn medians were 10.16 s, 9.51 s, and 9.58 s for the three lanes in creation order.

### ACP probe evidence

A raw ACP probe against Copilot CLI 1.0.121 hosted two native sessions in one process. Both prompts ran concurrently; the short prompt finished while the long one was still streaming. Each session's text stream contained only its own sentinel. `pwd` ran in each session's own cwd. Setting the model on one session left the other session's model unchanged. Closing one session left the other usable. Loading the closed session and prompting again worked. An unknown session ID returned a not-found error.

Copilot 1.0.121 reports ACP protocol version 1 with `agentInfo`/`agentCapabilities`, advertises `session/load`, `session/close`, `session/list`, HTTP and SSE MCP, and image/embedded context. `session/load` on a still-loaded session returns `already loaded`; T3 must close before resuming.

### Shared-process measurement

Three isolated runs on the same host and Copilot CLI 1.0.121, `claude-haiku-4.5`, one short prompt per session, no user-level stdio MCP servers, copied CLI and Copilot home. Each run hosted three native sessions in one process. Ten one-second idle samples per run:

| Metric         | After, three sessions |
| -------------- | --------------------- |
| Provider roots | 1                     |
| OS processes   | 2                     |
| RSS median     | 309.72 MB             |
| PSS median     | 281.84 MB             |

The after PSS is 58.4% of the 482.96 MB per-thread baseline, below the 70% pass gate, the 65% target, and the 300 MiB stretch target. The one- and two-session runs used the same process root and two OS processes; their PSS medians were 266.88 MB and 273.51 MB. Server-ready time was 588-843 ms with the warm copied home; each prompt completed in 3.3-4.4 s.

### Shared-process probes

- Cold-start load: created a session, asked it to remember `PINEAPPLE`, closed the session, terminated the process, opened a fresh process with the same Copilot home, and called `session/load` with the old native session ID. Load succeeded and the next prompt recalled `PINEAPPLE`.
- Subagent permission: a subagent wrote a file under approval-required mode; its `session/request_permission` carried the root native session ID, not a synthetic child ID. Elicitation from a subagent was not observed.

### 2026-12-07 post-release A/B

Re-ran both modes through the installed `.34` server with an isolated T3 home and Copilot home, Copilot CLI 1.0.121, `claude-haiku-4.5`, three projects, one short prompt per thread, and ten one-second idle samples.

| Mode       | Provider roots | OS processes | RSS median | PSS median |
| ---------- | -------------- | ------------ | ---------- | ---------- |
| shared     | 1              | 2            | 336.71 MB  | 327.16 MB  |
| per-thread | 3              | 6            | 988.71 MB  | 529.97 MB  |

Shared mode used 61.7% of the per-thread PSS and 34.1% of its RSS, with four fewer OS processes. Each of the three threads logged its own `session/new`, while one Copilot root served all three. The absolute numbers are slightly higher than the earlier baseline in both modes, but the direct A/B still passes the 70% PSS gate and the 65% target.

### Why not the full Kiro shape

The Kiro public shared mode adds an outer provider-session facade and sets `supportsMultipleProviderThreadsPerSession`. That shape is useful when one provider session must host several app threads, but it changes attach, unload, crash, and capability semantics. Copilot's measured cost is dominated by the process, not by the number of provider sessions. Sharing the process and connection while keeping one provider session per thread captures the memory benefit with a much smaller and safer change. Stage 2 can be proposed separately if a concrete product need appears.

### Documentation

Add an ADR for the Stage 1 boundary and the measured gate. Update Copilot provider documentation only when the setting becomes public. The Kiro ADR's statement that other ACP providers keep single-session behavior remains true: each Copilot provider session still has one native session; only the process and connection are shared.
