Type: task
Status: ready-for-agent
Blocked by: 01

# Register Copilot native-session aliases across ACP lifecycle

## Goal

For Copilot only, register each successful ACP native session's `COPILOT_AGENT_SESSION_ID` against
the owning app Thread and release it on replacement, failure, close, or process termination.

## Work

- Add an ACP adapter flavor/lifecycle hook that provider packages can use after successful
  `session/new`, `session/load`, `session/resume`, and fresh replacement activation, without
  changing generic ACP wire contracts.
- In the ACP registry Copilot flavor, call ticket 01's ProviderHost registration only for shared
  process mode and bind it to the current provider instance and shared-connection generation.
- Treat the ACP native `sessionId` as the opaque `COPILOT_AGENT_SESSION_ID` value. Do not set
  `T3CODE_THREAD_ID`, MCP authorization, or a lane credential on the shared Copilot root.
- Tie the registration's release to the native session/lane scope. Release on normal scope close,
  explicit `session/close`, activation/setup failure, runtime replacement, prompt-triggered
  restart, and transport/process termination. Replacing an old native ID must atomically leave only
  the replacement.
- Ensure a failed finalizer or one lane's termination cannot retain sibling aliases; all aliases
  owned by a dead shared process generation must become unavailable together.
- Keep generic ACP and dedicated Kiro behavior unchanged. Copilot versions missing reliable native
  alias evidence must not claim precise ownership.

## Acceptance criteria

- Successful new, load, and resume register exactly once, and only after the native session ID is
  known.
- Turn completion keeps the alias; provider-session close removes only its lane.
- Load/setup/configuration failure registers nothing or releases any partial registration.
- Repeated activation with a new native ID removes the old ID; releasing an old handle cannot
  remove the new one.
- Closing one of two Copilot lanes leaves the sibling resolvable.
- Process crash/teardown invalidates every alias for that process generation while a replacement
  process using the same opaque native ID remains independently scoped.
- The shared root still starts once for multiple lanes and still has no thread identity or T3 MCP
  credential added to its environment.
- Generic ACP and other registry agents observe no new shell-environment or lifecycle behavior.

## Tests

- Extend the existing shared-process case in
  `apps/server/src/orchestration-v2/Adapters/AcpRegistryAdapterV2.test.ts`; update
  `packages/provider-acp/test/fixtures/multi-session-acp-peer.ts` so replayed shell commands can
  inherit a configurable native session alias and one command can open a deterministic loopback
  listener.
- Assert exact two-lane attribution, close/reopen replacement, failure cleanup, and dead-process
  invalidation through external ownership queries rather than inspecting the registry's private
  shape.
- Add one missing-alias fixture proving no precise ownership is created.
- Reuse the existing ProviderSessionManager idle tests to prove an alias-resolved listener defers
  and then releases unload; do not duplicate the scanner harness.
- Run:
  - `vp test run apps/server/src/orchestration-v2/Adapters/AcpRegistryAdapterV2.test.ts apps/server/src/orchestration-v2/ProviderSessionManager.test.ts`
  - `vp run typecheck`

## Context pointers

- Spec: `.scratch/copilot-shared-listener-ownership/spec.md` (`User Stories`, `Implementation
  Decisions`, and `Testing Decisions`)
- Dependency contract and idempotent release: ticket 01
- ACP flavor and session lifecycle: `packages/provider-acp/src/server/adapter.ts`
- ACP runtime close/load/new/resume operations: `packages/provider-acp/src/server/AcpSessionRuntime.ts`
- Copilot flavor/shared-connection composition:
  `packages/provider-acp-registry/src/server/adapter.ts`
- Shared-process replay test: `apps/server/src/orchestration-v2/Adapters/AcpRegistryAdapterV2.test.ts`
- Replay peer: `packages/provider-acp/test/fixtures/multi-session-acp-peer.ts`
- Shared-process architecture: `docs/adr/0002-copilot-shared-process.md`
- Provider constraints: `docs/internals/03_providers.md`

## Handoff

Start this ticket in its own worktree only after ticket 01's commit is merged into the integration
branch. It may run in parallel with ticket 02 and must stay independently testable from scanner
implementation details through public ProviderHost/ownership behavior.

## Answer

Added a provider-neutral ACP native-session activation hook and connected Copilot Shared process
mode to the ProviderHost alias registry. Successful new/load activations register only for Copilot
versions with reliable alias support, while native-session replacement, explicit close, scope
cleanup, and shared transport termination release the lane's handle. Each shared connection carries
a unique process generation so a replacement cannot inherit the old process's ownership.

The shared-process replay now covers exact two-lane attribution, old-version and unknown-version
fail-closed behavior, a detached child listener carrying only Copilot's native session identity,
lane close, process replacement/load, and process-crash invalidation. Validation:

- `pnpm exec vp test run apps/server/src/orchestration-v2/Adapters/AcpRegistryAdapterV2.test.ts apps/server/src/orchestration-v2/ProviderSessionManager.test.ts` (109 passed)
- `pnpm exec vp run typecheck` (passed)
- `pnpm exec vp run check:changed --format --compact --concurrency 1` (passed)
