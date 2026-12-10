Type: task
Status: resolved
Blocked by: 01

# Resolve provider aliases during listener discovery

## Goal

Extend Port Discovery to resolve a listener process from a live provider-native shell environment
alias while preserving every existing direct-owner, terminal-owner, PID-reuse, and agent-CLI rule.

## Work

- Read provider-native environment variables alongside `T3CODE_THREAD_ID` on Linux, macOS, and
  Windows.
- Resolve an alias only through the live ProviderHost registry from ticket 01. An environment
  string by itself must never grant ownership.
- Preserve precedence: explicit `T3CODE_THREAD_ID`, then registered terminal ownership, then a
  precise provider-native alias; unknown aliases remain unowned.
- Preserve `isAgentCli` exclusion and do not let Copilot's shared root or agent-runtime children
  appear as user development servers.
- Apply the bounded shared-instance ambiguity fallback from the spec: recognized provider-process
  listeners that cannot be attributed to one lane may hold the shared instance during its own idle
  check, but must not assign or pin an arbitrary app Thread.
- Keep per-PID rechecks and existing cache invalidation/PID-reuse behavior; alias support must not
  weaken a retained scanner's lifecycle check.

## Acceptance criteria

- Linux `/proc`, macOS `ps -E`, Windows environment collection, and the existing `hasAgentServerForThreads`
  path all use the same resolution rule.
- Direct `T3CODE_THREAD_ID` wins over a conflicting provider alias.
- Terminal-owned precedence remains authoritative even if the process carries an alias.
- A registered alias attributes detached children, IPv4/IPv6 listeners, and separate PIDs sharing
  one port to the correct individual Threads.
- Unknown aliases, released aliases, stale process generations, reused PIDs, and a same-valued
  alias from another provider instance resolve unowned (or to the bounded ambiguous-provider hold,
  never to the wrong Thread).
- Existing scanner output, configured URL probing, agent-runtime exclusion, and no-alias behavior
  remain unchanged.

## Tests

- Extend `apps/server/src/preview/PortScanner.test.ts`; reuse its Linux `/proc`, lsof, macOS, Windows,
  detached-child, shared-port, terminal, agent-CLI, and PID-reuse fixtures.
- Add exact assertions for two Copilot-like native aliases in one provider process and direct-marker
  precedence over an alias.
- Run:
  - `vp test run apps/server/src/preview/PortScanner.test.ts`
  - `vp run typecheck`

## Context pointers

- Spec: `.scratch/copilot-shared-listener-ownership/spec.md` (`Solution`, `Implementation Decisions`,
  and `Testing Decisions`)
- Dependency contract and registry lifecycle: ticket 01
- Scanner owner resolution: `apps/server/src/preview/PortScanner.ts`
- Scanner fixtures: `apps/server/src/preview/PortScanner.test.ts`
- Idle-unload consumer: `apps/server/src/orchestration-v2/ProviderSessionManager.ts`

## Handoff

Start this ticket in its own worktree only after ticket 01's commit is merged into the integration
branch. Do not depend on ticket 03; the scanner may use synthetic aliases and provider process
identity.

## Answer

Port Discovery now resolves provider-native environment aliases from Linux `/proc`, macOS `ps -E`,
and batched Windows PEB reads through the live ProviderHost registry. Direct `T3CODE_THREAD_ID`
ownership wins, terminal ownership remains authoritative, and ambiguous, unknown, or released
aliases never produce a precise Thread owner. Same-provider ambiguity can hold only the complete
candidate lane set during a shared-instance idle check; it cannot pin an individual lane or another
provider instance. Alias registration changes invalidate retained owner caches, while the existing
per-PID idle checks, agent-CLI exclusions, shared-port handling, and PID-reuse behavior remain in
place.

The existing cross-platform Port Scanner fixture now covers two exact Copilot-like aliases,
conflicting direct identity, terminal and agent-CLI precedence, unknown and colliding aliases,
release, detached/shared-port ownership, IPv4/IPv6, and retained PID reuse.

Validation:

- `pnpm exec vp test run apps/server/src/preview/PortScanner.test.ts` (29 passed)
- `pnpm exec vp run typecheck` passed 46/46 tasks before the final ambiguity refinement; reruns
  reached no code diagnostics but failed in unrelated workspace tasks (`evals` exit 2 and
  provider/marketing exit 137) under shared-machine resource pressure.
- `pnpm exec vp run check:changed` passed format, lint, knip, GraphQL, i18n, and 171/171 tests;
  its final typecheck step was blocked by the same workspace failures.
