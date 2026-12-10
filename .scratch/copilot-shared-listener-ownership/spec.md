Status: ready-for-agent

## Problem Statement

GitHub Copilot Shared process mode serves several Provider threads from one ACP process. The
process itself intentionally has no single app Thread identity, because assigning one Thread's
environment to the shared root would mix lanes and could expose lane-specific credentials.

Copilot executes shell commands itself rather than delegating terminal creation to the ACP client.
Its child commands therefore do not inherit T3's `T3CODE_THREAD_ID`. They do inherit a
`COPILOT_AGENT_SESSION_ID` equal to the native ACP session that owns the command, but T3 currently
does not understand that alias. A development server started from one shared Copilot Thread is
therefore invisible to agent-owned listener discovery. When idle cleanup unloads Copilot, the shared
process may terminate and take the listener down with it.

## Solution

Teach T3 to resolve provider-native shell ownership aliases to app Threads without putting a Thread
ID or T3 MCP credential on the shared Copilot process.

When a native Copilot session is created or loaded, T3 records that its
`COPILOT_AGENT_SESSION_ID` identifies the owning app Thread. Port Discovery can then resolve a
listener through either the existing direct T3 Thread marker or the registered Copilot native
session alias. The alias is removed when the native session unloads, closes, fails, or is replaced.

The existing idle-unload protection remains authoritative. Once the listener resolves to the
correct Thread, Provider session cleanup waits while that listener is alive and continues normally
after the listener exits.

## User Stories

1. As a Copilot Shared user, I want a development server started by one Thread to survive idle
   provider cleanup, so that my local application does not stop unexpectedly.
2. As a Copilot Shared user, I want the service to be attributed only to the Thread that started it,
   so that unrelated Threads are not kept alive.
3. As a Copilot Shared user, I want one shared Copilot process to serve all Threads, so that fixing
   ownership does not remove the memory benefit.
4. As a Copilot Shared user, I want the shared root process to contain no app Thread identity, so
   that no lane is incorrectly treated as the process owner.
5. As a Copilot Shared user, I want T3 MCP authorization kept out of shell children, so that starting
   a development service does not expose lane credentials.
6. As a Copilot Shared user, I want each native Copilot session's child commands to receive the
   provider's native session identity, so that T3 can resolve them after detachment.
7. As a Copilot Shared user, I want foreground shell commands to use the native session alias, so
   that attribution is consistent while the turn is active.
8. As a Copilot Shared user, I want background shell commands to use the native session alias, so
   that detached services remain identifiable after the turn settles.
9. As a Copilot Shared user, I want subagent shell work to resolve to the correct originating
   Thread, so that child tasks cannot pin or disturb a sibling conversation.
10. As a Copilot Shared user, I want a service started in a secondary workspace to resolve to the
    same Thread, so that cwd does not determine ownership independently of the native session.
11. As a Copilot Shared user, I want two Copilot sessions starting the same executable to remain
    distinct, so that framework name or process group does not collapse their ownership.
12. As a Copilot Shared user, I want two sessions on the same port families to remain separately
    attributable, so that listener de-duplication does not hide a live service.
13. As a Copilot Shared user, I want IPv4 and IPv6 listeners to resolve through the alias, so that
    address family differences cannot bypass idle protection.
14. As a Copilot Shared user, I want a detached listener to remain attributed after its launching
    shell exits, so that daemonization does not break ownership.
15. As a Copilot Shared user, I want idle unload delayed only while that Thread's listener exists, so
    that cleanup remains responsive.
16. As a Copilot Shared user, I want provider cleanup to resume after I stop the listener, so that
    the alias does not pin memory indefinitely.
17. As a Copilot Shared user, I want aliases removed when a native session closes, so that stale
    provider state cannot own future PIDs.
18. As a Copilot Shared user, I want aliases removed when session load or prompt setup fails, so that
    a partial activation cannot leave ownership behind.
19. As a Copilot Shared user, I want aliases refreshed when a native session is resumed, so that
    process recovery and manual restart preserve correct ownership.
20. As a Copilot Shared user, I want aliases replaced rather than accumulated when session identity
    changes, so that repeated loads cannot leak mappings.
21. As a Copilot Shared user, I want stale aliases to fail closed on unrelated processes, so that a
    reused PID cannot be attributed to the wrong Thread.
22. As a Copilot Shared user, I want an unknown native Copilot session alias ignored, so that ambient
    environment variables cannot pin arbitrary Threads.
23. As a Copilot Shared user, I want a provider crash to remove all aliases belonging to that
    process, so that restart cannot inherit stale identity.
24. As a Copilot Shared user, I want an old process and its replacement not to share alias ownership,
    so that process restarts cannot merge unrelated sessions.
25. As a Copilot Shared user, I want the root process to continue recognizing its normal Copilot
    login and per-instance settings, so that alias registration changes no authentication behavior.
26. As a Copilot Shared user, I want a native session that never launches a shell to impose no
    additional listener state, so that ordinary conversations keep the same lifecycle.
27. As a Copilot Shared user, I want the alias fix to work only for the Copilot provider, so that
    Kiro, Codex, and generic ACP environment contracts are unchanged.
28. As a Copilot Shared user, I want older Copilot versions without the native session variable to
    degrade explicitly, so that behavior is not silently misreported as protected.
29. As a Copilot Shared user, I want the minimum supported Copilot version recorded, so that upgrades
    and compatibility checks are clear.
30. As a Copilot Shared user, I want generic ACP behavior to remain standard-compliant, so that this
    provider-specific solution does not become a protocol requirement.
31. As a maintainer, I want one reusable alias-registration seam, so that future providers with
    native session environment markers can use the same safe mechanism.
32. As a maintainer, I want Port Discovery to prefer an explicit T3 Thread marker when one exists,
    so that direct identity remains authoritative.
33. As a maintainer, I want alias lookup controlled by a live registration table, so that a provider
    string alone never grants ownership.
34. As a maintainer, I want alias lifetime tied to a lane's scope finalizer, so that every exit path
    releases its registration consistently.
35. As a maintainer, I want native session registration to happen only after successful session
    creation or load, so that invalid sessions never become discoverable.
36. As a maintainer, I want registration to survive turn completion but not provider-session closure,
    so that listeners outlive turns while stale ownership does not outlive the provider.
37. As a maintainer, I want one provider-session close to remove only that lane's alias, so that a
    sibling native session remains resolvable.
38. As a maintainer, I want the shared process's crash fan-out to unregister every alias atomically
    enough to avoid stale reuse, so that one failed lane cannot leave several false owners.
39. As a maintainer, I want the mapping interface exposed through the provider host boundary, so that
    provider packages do not import server-specific process discovery code.
40. As a maintainer, I want alias state kept in memory and bounded by active provider lanes, so that
    listener discovery does not add persistent data or unbounded caches.
41. As a maintainer, I want Port Discovery's existing direct identity and terminal exclusions to
    remain unchanged, so that this fix is additive.
42. As a maintainer, I want a conservative fallback for recognized shared Copilot services that
    cannot be mapped precisely, so that T3 never chooses service termination over uncertainty.
43. As a maintainer, I want that conservative fallback to be bounded to the shared provider instance,
    so that it does not pin unrelated providers.
44. As a maintainer, I want the release decision to distinguish Copilot native-shell attribution from
    Kiro's session metadata solution, so that each provider uses the mechanism it actually supports.
45. As a maintainer, I want real Copilot validation evidence recorded without embedding credentials,
    prompts, tokens, or private session content.

## Implementation Decisions

- Keep Copilot Shared process architecture unchanged: one Copilot process and ACP connection serves
  several independent native sessions, while T3 still keeps one Provider session per app Thread.
- Do not add a Thread ID, lane credential, MCP endpoint, or MCP authorization to the shared
  Copilot process environment.
- Use the Copilot-native `COPILOT_AGENT_SESSION_ID` environment variable as the provider-specific
  alias. Copilot 1.0.124 was verified to set it to the active ACP native session ID in shell
  children.
- Register the alias only after `session/new`, `session/load`, or `session/resume` succeeds and the
  native session ID is known.
- Keep registration scoped to the app Thread and owning provider instance. The same opaque native
  value in another provider process must not resolve to an unrelated Thread.
- Return an idempotent release from alias registration and call it from the native session/lane
  finalizer. Release must remove only the matching registration.
- Replace, rather than append to, a registration for the same lane when a native session is
  reactivated with a new ID.
- Expose alias registration through the provider host boundary. The provider package declares the
  alias key and app Thread mapping; server Port Discovery owns the live lookup and process scan.
- Extend process-owner resolution in Port Discovery as an additive fallback:
  direct `T3CODE_THREAD_ID` first, provider-native alias second, otherwise unowned.
- Resolve an alias only when its provider/process registration is live. The environment string alone
  is insufficient ownership evidence.
- Preserve terminal-owned listener precedence. A registered T3 terminal remains terminal-owned even
  if its process carries an alias.
- Preserve agent-CLI exclusion. The Copilot root and its direct children that are part of the agent
  runtime must not be presented as user development servers.
- Preserve the existing listener scan, listener PID identity checks, PID-reuse protections, and
  idle-unload policy. Alias registration changes only owner resolution.
- Do not attempt to inject Kiro-style `shellEnvironment` metadata into Copilot session setup.
  Copilot 1.0.124 accepts ACP session metadata but ignores this field and self-executes shells.
- Do not rely on ACP client terminal capability. Copilot 1.0.124 accepts its advertisement but still
  self-executes commands and emits no client terminal request.
- For a supported Copilot version where alias evidence is absent, use a conservative provider-scope
  hold: if a listener is known to come from the active shared instance but cannot be tied to a
  single lane, defer idle unload for that shared instance until the listener exits. Do not assign it
  to an arbitrary app Thread.
- Add the Copilot native session alias as an adapter capability/compatibility fact only if it can be
  represented without changing ACP wire contracts. Older Copilot versions that lack the alias must
  not silently claim precise ownership.
- Do not persist aliases in the database. They describe live processes and native sessions and should
  be reconstructed on activation.
- Keep Kiro's `_meta.kiro.shellEnvironment` fix separate. The two providers use different
  mechanisms for the same listener-attribution outcome.

## Testing Decisions

- A good test observes external ownership behavior: a listener started in a shared native session
  resolves to the expected app Thread, the Thread is protected while the listener exists, and idle
  cleanup resumes after the listener exits.
- Use the existing ACP registry Copilot shared-process replay harness as the highest primary seam.
  Extend its multi-session peer so commands inherit a configurable native session environment and
  one command opens a deterministic loopback listener.
- Cover two native Copilot sessions in one process with different app Thread IDs. Assert exact
  per-lane attribution; neither lane receives the sibling's alias.
- Cover direct `T3CODE_THREAD_ID` precedence over the provider alias, terminal-owned precedence, and
  unknown aliases resolving as unowned.
- Cover activation lifecycle: create registers, load registers, close unregisters, lane scope failure
  unregisters, and process termination unregisters all aliases.
- Cover stale identity: unregistering an alias, replacing a native session ID, PID reuse, and a
  second Copilot process using the same opaque native ID must not preserve old ownership.
- Cover listener behavior through Port Discovery's existing tests: IPv4/IPv6, two listeners on one
  port, detached children, agent-CLI exclusion, and PID reuse. Reuse those cases rather than creating
  a second scanner harness.
- Cover the ProviderSessionManager behavior using its existing idle-unload tests. The new test must
  prove that ownership coming from a provider alias produces the same defer-and-release behavior
  as direct Thread identity.
- Keep one end-to-end provider adapter case for the registration boundary; do not test the private
  shape of the registration map.
- Add compatibility tests for a supported Copilot build that exposes the alias and a missing-alias
  fixture. The latter must not create false precise ownership.
- Use the real Copilot acceptance probe outside unit tests. Create two ACP sessions, approve a
  harmless environment print and loopback listener, verify each child's
  `COPILOT_AGENT_SESSION_ID` equals its ACP session ID, and confirm T3 resolves both app Threads.
- Redact all tokens and environment values except the non-secret native session alias used by the
  isolated probe. Never record the user's normal Copilot home in a fixture.
- Use the test clock and deterministic process exits. Do not use sleeps or polling to wait for alias
  cleanup or idle unload.
- Reuse existing shared-process, Port Discovery, and ProviderSessionManager tests as prior art.
  Avoid new standalone test files unless the nearest existing suite cannot express the behavior.

## Out of Scope

- Changing Copilot from Shared process mode to a different process model.
- Setting `T3CODE_THREAD_ID` globally on a shared Copilot process.
- Sending T3 MCP authorization or ACP bridge credentials through shell environments.
- Implementing a generic ACP shell-environment standard.
- Relying on Kiro's `_meta` shell-environment extension for Copilot.
- Forcing Copilot to use client-managed ACP terminals.
- Modifying the Copilot CLI binary or its permission model.
- Changing Codex or Kiro listener ownership in this change.
- Providing ownership for arbitrary commands that explicitly remove
  `COPILOT_AGENT_SESSION_ID` and all other attribution variables.
- Persisting provider process alias state across server restarts.
- Automatic fallback from Shared to Per-thread Copilot mode.
- Guaranteeing continued service survival if Copilot itself crashes or the host machine exits.

## Further Notes

- The Copilot 1.0.124 probe showed `terminal: true` does not cause `terminal/create`; Copilot executes
  the shell itself.
- A `_meta` shell-environment extension is accepted syntactically but ignored by Copilot 1.0.124;
  child commands still report `T3CODE_THREAD_ID` as unset.
- A separate isolated probe approved one harmless shell command and verified that
  `COPILOT_AGENT_SESSION_ID` exactly matched the ACP `sessionId`.
- The Copilot solution therefore differs from Kiro: Kiro supports per-session shell environment
  metadata, while Copilot already emits a live native session alias that T3 can map safely.
- Keep the shared-process security boundary unchanged. A native alias is identity for listener
  attribution, not authentication and not a credential.
