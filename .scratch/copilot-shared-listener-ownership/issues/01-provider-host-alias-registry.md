Type: task
Status: resolved
Blocked by: none

# Add the live native-session alias registry to ProviderHost

## Goal

Expose one in-memory, reusable registration seam for mapping a live provider-native shell
session alias to an app Thread. Port Discovery remains the owner of process inspection; provider
packages only register and release aliases through `ProviderHost`.

## Work

- Add provider-native alias registration to
  `packages/provider-core/src/server/ProviderHost.ts`. The input must include the provider
  instance, process/connection generation, alias environment key, opaque alias value, and owning
  `ThreadId`.
- Return an idempotent release function that removes only the registration it created.
- Implement the live registry in the server layer. It must be bounded by active registrations,
  replace an existing registration for the same lane, reject ambiguous process/instance identity,
  and never persist aliases.
- Wire the same contract through `packages/provider-testing/src/TestProviderHost.ts` and
  `apps/server/src/provider/ProviderHostLive.ts` so provider adapter tests do not bypass the real
  boundary.
- Keep this seam provider-neutral: it must not import Copilot, ACP, or process-discovery code into
  `provider-core`.

## Acceptance criteria

- A registration resolves only while that exact provider instance/process generation and alias
  pair is live.
- The same opaque alias in two provider instances or process generations can represent different
  Threads without colliding.
- Re-registering a lane replaces its old alias; releasing the old handle is harmless and cannot
  remove the replacement.
- One lane's release does not affect a sibling registration.
- An implementation-wide lookup can distinguish "no registration", "precise Thread owner", and a
  recognized shared-instance ambiguity needed by the scanner fallback.
- Closing the host/test scope releases all registry state; no database or disk state is written.
- Existing providers compile without registering aliases.

## Tests

- Add focused registry lifetime/collision/replacement assertions in the nearest existing host or
  Port Discovery suite; do not add a standalone test file unless that suite cannot express the
  boundary.
- Run:
  - `vp test run apps/server/src/preview/PortScanner.test.ts`
  - `vp run typecheck`

## Context pointers

- Spec: `.scratch/copilot-shared-listener-ownership/spec.md` (`Implementation Decisions` and
  `Testing Decisions`)
- Host contract: `packages/provider-core/src/server/ProviderHost.ts`
- Test host: `packages/provider-testing/src/TestProviderHost.ts`
- Live host: `apps/server/src/provider/ProviderHostLive.ts`
- Process-bound registry consumer and scan caches: `apps/server/src/preview/PortScanner.ts`
- Provider boundary rationale: `docs/internals/03_providers.md`
- Terminology: `docs/internals/00_glossary.md`

## Handoff

This ticket is the dependency frontier. Its branch may be implemented in an isolated worktree from
the integration branch and merged before tickets 02 and 03 start.

## Answer

Added a provider-neutral native-alias contract to `ProviderHost` with scoped registration,
tri-state lookup, collision-safe process/instance identity, and idempotent release handles.
Port Discovery owns the live in-memory registry, while the test host implements the same boundary
and both layers clear registrations when their scopes close. Re-registering a lane replaces its
prior alias, and releasing an older handle cannot remove the replacement or a sibling lane.

Focused Port Scanner tests cover exact and global resolution, process-generation and provider-
instance collisions, replacement, idempotent/sibling releases, and scope cleanup. Validation:

- `pnpm exec vp test run apps/server/src/preview/PortScanner.test.ts` (29 passed)
- `pnpm exec vp run typecheck` (passed)
- `pnpm exec vp run check:changed` (passed)
