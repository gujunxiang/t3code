Type: task
Status: ready-for-agent
Blocked by: 02, 03

# Integrate, document, and validate listener alias ownership

## Goal

After tickets 02 and 03 merge, reconcile their contracts, record the accepted Copilot-specific
decision, run the changed-surface checks, and preserve evidence that real Copilot sessions provide
the native alias without exposing T3 credentials.

## Work

- Rebase or merge the integration branch's ticket outputs as needed, then resolve any interface,
  test-layer, or lifecycle overlap without weakening either ticket's acceptance criteria.
- Review the direct marker, terminal owner, agent-CLI exclusion, shared-process ambiguity fallback,
  and PID-reuse paths as one end-to-end flow.
- Update the existing Copilot shared-process ADR or provider documentation only where the accepted
  implementation changes its recorded listener ownership/security consequences. Do not duplicate
  the spec and do not document the Kiro shell-environment mechanism as Copilot behavior.
- Record the verified minimum Copilot version/capability boundary and explicit degradation for
  missing alias evidence. Keep protocol and security guidance generic where appropriate.
- Run an isolated real-Copilot acceptance probe with two native sessions: print and compare
  `COPILOT_AGENT_SESSION_ID`, open two loopback listeners, verify per-Thread ownership and idle
  protection, then stop each listener and verify release. Record only the non-secret alias and
  sanitized evidence; never capture normal Copilot home, credentials, tokens, prompts, or private
  session content.
- Confirm all touched entry points preserve local, remote, and tunnel behavior; no client wire
  contract or UI surface changes are required.

## Acceptance criteria

- The merged branch passes the combined scanner, Copilot shared replay, and idle-unload behaviors.
- Stale/unknown/missing aliases fail closed, while the documented bounded shared-instance fallback
  cannot pin an unrelated provider or assign the wrong Thread.
- Real Copilot 1.0.124 or the tested minimum version shows one native alias per ACP session, with
  two sessions attributed independently and released after listener exit/close.
- Shared root process environment contains neither `T3CODE_THREAD_ID` nor T3 MCP authorization
  as a side effect of this feature.
- Documentation states that the Copilot alias is attribution, not authentication, and that it is
  distinct from Kiro's metadata-based shell environment.
- No generated replay secrets, local user data, acceptance artifacts containing credentials, or
  unrelated `.scratch/kiro-shared-shell-environment` files are staged or committed.

## Tests

- Run:
  - `vp test run apps/server/src/preview/PortScanner.test.ts`
  - `vp test run apps/server/src/orchestration-v2/Adapters/AcpRegistryAdapterV2.test.ts apps/server/src/orchestration-v2/ProviderSessionManager.test.ts`
  - `vp run typecheck`
  - `vp run check:changed`
- Inspect the final `git diff --check` and exact `git status --short`.

## Context pointers

- Spec: `.scratch/copilot-shared-listener-ownership/spec.md`
- Dependency results: tickets 01, 02, and 03
- Shared-process decision: `docs/adr/0002-copilot-shared-process.md`
- Provider boundaries/security: `docs/internals/03_providers.md`
- Performance and testing expectations: `docs/internals/16_performance-regressions.md` and
  `docs/internals/15_testing.md`

## Handoff

Start this ticket in its own worktree only after the resolved implementations of tickets 02 and 03
are merged into the integration branch. This is the final integration gate and therefore intentionally
depends on both parallel branches.
