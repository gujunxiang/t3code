# 09: Real Kiro spike and memory gate

**What to build:** Validate shared mode against a real Kiro installation with three threads in one process and decide whether stage two may ship. The spike exercises different working directories, models, runtime modes, MCP credentials, permissions, file access, and terminal use; records idle and active memory; records whether Kiro runs prompts concurrently or serializes them; and records the accepted global-trust bypass. The gate passes when every request Kiro delegates to T3 is routed correctly, no T3-routed cross-thread mixing appears, unknown sessions fail closed, and total idle footprint is below 300 MB with no user-level stdio MCP servers.

**Blocked by:** 06, 07, 08.

**Status:** resolved

**Resolution:** Revised gate passed at integration HEAD `0f81e0d179`. The current normal `~/.kiro` used one `kiro-cli acp` process for three native sessions; all Kiro-to-T3 permission and MCP requests matched their lane, unknown sessions failed closed, and no T3-routed cross-talk appeared. Idle footprint was **287.68 MiB** with zero user-level stdio MCP (under the 300 MiB gate); active peak was 505.5 MiB RSS / 405.73 MiB footprint. Prompts ran in parallel, archive/resume restored the same native session, and a forced crash produced one shared-stream failure followed by a fresh process. The accepted global-allow bypass was reproduced: an `approval-required` lane wrote into another lane's workspace with zero T3 permission requests. The current profile had no user-level stdio MCP servers; the provider docs now warn that each such server is still started per native session and can add process and memory cost. Evidence: `/Users/mike/env/workspace/vscode/t3code-kiro-notes/ticket-09-spike-revised.md`, its raw JSON, and its test log.

- [ ] Three Kiro threads share one process and each keeps its own conversation, model, runtime mode, working directory, and MCP credentials.
- [ ] Permission, file, terminal, and MCP requests that Kiro sends to T3 reach the correct thread in the real app; no T3-routed request crosses lanes and unknown sessions fail closed.
- [ ] A global Kiro `allow` rule is exercised and recorded as an accepted trust bypass; documentation states that `approval-required` is not a hard security boundary.
- [ ] Idle footprint for the three-thread group is below 300 MB with no user-level stdio MCP servers, with active peak measured and recorded alongside the per-thread baseline.
- [ ] If user-level stdio MCP servers are configured, their per-session process and memory cost is measured and documented; this does not fail shared routing.
- [ ] Prompt concurrency behavior is recorded as parallel or serialized, including timing evidence.
- [ ] If Kiro serializes prompts, a second prompt waits without corrupting the first, and each thread still reports its own queue and turn status.
- [ ] Archive/resume and a forced process crash are exercised once; observed behavior matches ticket 08.
- [ ] Results and raw measurements are recorded with the feature notes for review; any T3 routing failure or the no-MCP memory gate stops stage two.
