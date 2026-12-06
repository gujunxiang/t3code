# 10: Public Kiro process mode and shared enablement

**What to build:** Kiro provider instances gain a visible process-mode choice: per-thread (default) or shared. Existing instances decode to per-thread with no behavior change. A user can create a second Kiro instance in shared mode and run it alongside a per-thread instance, even with different accounts. Shared mode is enabled publicly only after the revised spike gate passes, and its capability applies only to that instance. Documentation states the memory trade-off, whether prompts run concurrently or serialize, and that Kiro's saved global/workspace/agent allow rules can bypass T3 approvals.

**Blocked by:** 09.

**Status:** resolved

**Resolution:** Delivered on `feature/kiro-shared-provider-session` (public setting `69f957cbad`, trust-boundary docs `04c324c15d`, review fixes in the integration worktree). Ticket 09's revised real-Kiro gate passed, so per-instance `processMode` is public with `per-thread` as the default. Shared mode enables both the shared connection and shared provider session from that single setting; the Kiro shared-provider regression test now uses the public setting instead of internal flags. Settings copy and provider docs describe the memory trade-off, shared crash blast radius, observed parallel prompts, per-session stdio MCP cost, and the accepted Kiro global-allow bypass. Review fixes forward the `includeSubagents` probe to the owning lane and clear unloaded-lane extension statuses.

- [ ] Existing Kiro instances load as per-thread with identical behavior; no migration occurs.
- [ ] Kiro settings expose process mode with per-thread selected by default and shared selectable for new or existing instances.
- [ ] A shared instance and a per-thread instance run at the same time in one environment without sharing a process.
- [ ] Shared mode attaches multiple threads to one Kiro process and reports the multi-thread capability; per-thread mode still reports false.
- [ ] Documentation and settings copy explain the memory benefit, the shared-crash blast radius, the observed concurrency behavior, and that Kiro's saved allow rules can bypass T3 approvals.
- [ ] The UI does not promise OS-level sandboxing or workspace isolation; `approval-required` is described as a policy for requests Kiro delegates to T3.
- [ ] Regression tests cover the default path; feature tests cover creating and using a shared instance end to end.
