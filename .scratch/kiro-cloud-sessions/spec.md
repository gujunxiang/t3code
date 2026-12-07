Status: ready-for-agent

## Problem Statement

Kiro users create cloud sessions in Kiro Web (app.kiro.dev) or with `kiro-cli chat --cloud`. Those sessions run in Kiro's cloud sandbox and are account-wide. T3 Code's Kiro provider only ever creates and resumes local provider threads, so a user cannot see a cloud session's history in T3 Code or continue it there. They switch between Kiro Web and T3 Code to follow the same work.

## Solution

On a Kiro **Provider instance** in Settings → Providers, T3 Code shows the same session list the ACP Registry provider already shows. The list includes the account's Kiro cloud sessions, marked as Cloud. The user picks a project and imports a cloud session as a **Thread**. The thread shows the session's prior conversation. When the user sends a message, T3 Code loads that cloud session through Kiro ACP and the **Turn** runs in the cloud sandbox, streaming like any other Kiro thread. This works in both Kiro process modes (per-thread and shared).

## User Stories

1. As a Kiro user, I want to see my Kiro cloud sessions on my Kiro provider instance in Settings, so that I don't have to open Kiro Web to find them.
2. As a Kiro user, I want cloud sessions marked as Cloud, so that I can tell them apart from local sessions.
3. As a Kiro user, I want each listed session to show its title and last-updated time, so that I can pick the right one.
4. As a Kiro user, I want to import a cloud session into a project I choose, so that it appears in that project's thread list.
5. As a Kiro user, I want the imported thread to show the session's prior user and assistant messages, so that I have the context before continuing.
6. As a Kiro user, I want a new message in an imported cloud thread to run in the same cloud sandbox, so that I continue where I left off.
7. As a Kiro user, I want streamed text, tool calls and tool results from the cloud sandbox to render like a local Kiro thread, so that the experience is consistent.
8. As a Kiro user, I want importing an already-imported cloud session to open the existing thread, so that I don't get duplicates.
9. As a Kiro user, I want importing again to repair a thread whose history import failed, so that I don't lose the session.
10. As a Kiro user, I want the list to page through many sessions, so that older cloud sessions are reachable.
11. As a Kiro user, I want the cloud list to stay empty without errors when my Kiro CLI or account does not offer cloud sandboxes, so that local session listing still works.
12. As a Kiro user, I want a slow first turn while Kiro reloads the sandbox to show the turn as running, so that it doesn't look stuck.
13. As a Kiro user, I want interrupting a turn in a cloud thread to stop the remote turn, so that I keep control.
14. As a Kiro user, I want model, reasoning effort and agent selection to work in a cloud thread as in a local Kiro thread, so that I can steer the agent.
15. As a Kiro user, I want to know that tools in a cloud sandbox run without T3 approval prompts, so that I understand T3's runtime mode does not gate them.
16. As a Kiro user on a shared-process Kiro instance, I want a cloud thread to share the instance's Kiro process with my local threads, so that cloud threads cost no extra process memory.
17. As a Kiro user on a shared-process Kiro instance, I want a failure in a cloud thread's load to fail only that thread, so that my local threads keep working.
18. As a Kiro user, I want imported cloud threads to keep working after a T3 server restart, so that the provider thread binding survives.
19. As a Kiro user with several Kiro provider instances, I want each instance's list to come from that instance's own login and `KIRO_HOME`, so that accounts don't mix.
20. As a remote user (app.t3.codes, mobile, T3 Connect), I want imported cloud threads to work the same as on the host machine, so that I can continue cloud work from any device.
21. As a Kiro user, I want deleting a session from the list offered only when Kiro supports deleting it, so that I don't hit unsupported operations.

## Implementation Decisions

- **One seam: ACP session management.** The Kiro driver implements the provider instance's existing `acpSessionManagement` listing and delete contract, the one the ACP Registry driver implements. Import reuses `AcpRegistrySessions.importSession` → `ThreadLaunchService.launch({ importedNativeThread })` → `AgentSessionImporter.importNativeHistory`, which already opens the adapter with `initialNativeThreadId` and reads the provider thread snapshot. No new RPC methods. `listProviders` / `setProvider` stay ACP-Registry-only; the Kiro implementation reports them unsupported.
- **Listing transport.** Listing runs in a short-lived Kiro ACP management process built from the instance's settings and environment, like the ACP Registry probe. It does not touch a running per-thread or shared Kiro process, so shared-mode lifecycle and ADR-0001 are unaffected.
- **Remote listing request.** Kiro ACP 3.8.2 advertises `sessionSources: ["local","remote"]`, `sessionListScopes: ["workspace","user"]` and `executionTargets: ["local","cloud-sandbox"]` in `initialize` `_meta.kiro`. A plain `session/list` returns only local sessions. The request that includes remote sessions is not confirmed yet. The first ticket captures it from `kiro-cli chat --cloud --list-sessions` ACP traffic. The listing asks for remote sessions only when `cloud-sandbox` is advertised, and merges them with the current workspace's local sessions.
- **Snapshot flags.** The Kiro provider snapshot reports `nativeSessions` (`canList`, `canLoad`, `canDelete`) from Kiro's `initialize` capabilities. Without them the server rejects Kiro list and import.
- **Contract change.** `AcpRegistrySession` gains an optional `executionTarget` (`"local" | "cloud-sandbox"`) decoded from `_meta.kiro.executionTarget.kind`. Cloud sessions report an empty `cwd`, so `cwd` must accept null for cloud sessions. Today the probe drops sessions with a blank `cwd` and the schema requires a non-blank path. The change goes in `packages/contracts`. Older clients must still decode lists that contain local sessions only.
- **Loading.** Verified against kiro-cli 3.8.2: `session/load` with a cloud session id and any local `cwd` returns `_meta.source: "remote"` and `executionTarget.kind: "cloud-sandbox"`. It emits `_kiro/sandbox/status` and replays history as normal `session/update` notifications. Both the per-thread and the shared adapter load provider threads through the existing path. The Kiro adapter needs no new transport.
- **Web entry point.** The Settings provider instance card shows the existing ACP session management section for any provider whose snapshot reports `nativeSessions.canList`, not only `driver === "acpRegistry"`. The section shows a Cloud badge for `executionTarget === "cloud-sandbox"`. Mobile does not show this section today, and this change does not add it.
- **Checkpoints and diffs.** No special casing in this version. Turns in a cloud thread still capture local checkpoints, which show empty diffs because the local workspace does not change.
- **Approval.** Kiro runs cloud sandbox tools without permission requests. No adapter change. The user doc says so.
- **i18n.** Every new user-facing string (Cloud badge, cloud note, errors) goes through the web translation files.
- **Docs.** Add a short "Cloud sessions" section to the Kiro provider user doc: what imports, that tools run without approval, and that diffs stay empty. No internal doc. Add an `executionTarget` term to the glossary only if review asks for it.

## Testing Decisions

- Test external behavior at the existing seams only: what a client sees from list/import, and what the thread shows after a turn. Do not assert adapter internals.
- **Kiro replay fixture (main seam).** Record live Kiro ACP transcripts with the existing Kiro recorder. One covers a listing that includes a remote session. One covers `session/load` of a cloud session followed by one prompt. Through the existing Kiro replay integration tests, assert that import yields the replayed messages and that the new turn's output reaches the thread. Run the load case in both per-thread and shared process modes. Prior art: the `kiro_*` fixtures and `KiroReplayFixtures.integration.test.ts`, and for shared mode `KiroSharedProviderSession.integration.test.ts`.
- **Import service.** Extend the existing `AcpRegistrySessions` / `AgentSessionImporter` tests so a Kiro instance imports, dedupes and repairs the same way an ACP Registry instance does.
- **Contract.** Extend the existing `acpRegistry` contract tests to decode a cloud session with null `cwd` and `executionTarget`.
- **Web.** Extend the existing `AcpSessionManagementSection` browser test so the section renders for a Kiro provider and shows the Cloud badge. No new standalone test files.
- **Manual proof.** In a dev build against a copied `statev2.sqlite`, import one real cloud session and continue it once with the cheapest model, in each process mode. Then open the thread from app.t3.codes or mobile.

## Out of Scope

- Creating a new cloud session from T3 Code (repository choice, network mode, sandbox start). Follow-up spec.
- Sandbox lifecycle controls (stop, resume, delete, SSH) and sandbox status UI beyond the running turn.
- File browsing, terminals, diffs, checkpoints or restore inside the cloud sandbox, and suppressing local checkpoints for cloud turns.
- A session list on mobile.
- Kiro Web groups, schedules (automations) and agent config.
- Uploading local `.kiro/`, AGENTS.md or local MCP servers to the sandbox, or making T3's MCP tools reach it.
- Other providers' cloud features.

## Further Notes

- Evidence came from kiro-cli 3.8.2 on Windows on 2026-12-07: `kiro-cli chat --list-sessions -f json` lists cloud sessions with `executionTarget: "cloud-sandbox"` and an empty `cwd`, and a manual ACP probe loaded cloud session `39883a0b…`. Earlier Kiro versions may not advertise `executionTargets`, so gate on the capability.
- Kiro CLI help states cloud sandbox tools run without approval prompts regardless of `--trust-all-tools`. This widens the trust note in ADR-0001 but does not contradict it. T3's runtime mode never governed these tools.
- Kiro's fork-from-turn and compaction on a cloud session are untested. If either fails, disable it for cloud threads in a follow-up rather than in this spec.
- This is a fork feature. Upstream CONTRIBUTING requires a maintainer request for feature PRs.
