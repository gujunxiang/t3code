Status: ready-for-agent

## Problem Statement

Kiro Shared process mode uses one Kiro process for several Threads, but shell work started by one
Thread does not carry that Thread's T3 identity. T3 therefore cannot attribute a listening
development server to its owning Thread. When Kiro becomes idle, T3's normal provider-session
unload can terminate the shared process, and Kiro may take detached foreground or background
development services down with it.

The existing T3 protection is already correct for identified agent-owned servers: if a listening
process carries the owning Thread's `T3CODE_THREAD_ID`, idle unload waits. The missing behavior is
the Kiro Shared handoff from a provider-native session to each command environment. Putting one
Thread ID on the shared Kiro process would make the services visible, but would incorrectly assign
all lanes to that Thread and risks mixing lane-specific T3 MCP credentials.

## Solution

Mirror Codex's shared-process model with Kiro's ACP extension. The shared `kiro-cli` process remains
free of Thread-scoped identity and credentials. Each native Kiro session receives a
`_meta.kiro.shellEnvironment` mapping scoped to its workspace roots. Kiro applies that mapping only
when that native session starts a shell command, so the command and any server it starts inherit the
correct app Thread identity.

T3 will merge this environment metadata with Kiro's existing per-session metadata, apply it on
session creation and session load/resume activation, and keep the shared-process security boundary
unchanged. Existing port ownership and idle-unload behavior can then recognize the service without
new provider-session lifecycle rules.

## User Stories

1. As a Kiro Shared user, I want a development server started by one Thread to remain running when
   that Thread or another Thread becomes idle, so that routine provider cleanup does not interrupt my
   local application.
2. As a Kiro Shared user, I want a server to inherit only the identity of the Thread that started
   it, so that T3 attributes the server to the correct conversation.
3. As a Kiro Shared user, I want T3 to preserve Kiro Shared process mode, so that I retain its memory
   savings while fixing service ownership.
4. As a Kiro Shared user, I want the root shared Kiro process to contain no single Thread identity,
   so that sibling Threads are never accidentally associated with one lane.
5. As a Kiro Shared user, I want each lane's shell environment to stay separate, so that simultaneous
   shell commands from different Threads receive different identities.
6. As a Kiro Shared user, I want foreground commands to receive the Thread identity, so that
   provider tools behave consistently.
7. As a Kiro Shared user, I want background commands to receive the Thread identity, so that
   detached development services remain attributable after their launching turn completes.
8. As a Kiro Shared user, I want services started from nested subdirectories to receive the same
   Thread identity, so that workspace matching works beyond the repository root.
9. As a Kiro Shared user, I want every configured additional workspace root to receive the same lane
   identity, so that multi-root work is protected consistently.
10. As a Kiro Shared user, I want a command in the most specific matching workspace root to use that
    root's environment, so that overlapping roots remain deterministic.
11. As a Kiro Shared user, I want the environment to be present again after a native Kiro session is
    loaded, so that restoring an archived Thread preserves server ownership.
12. As a Kiro Shared user, I want the environment to be present after a native session is resumed, so
    that reconnect and recovery paths behave like fresh creation.
13. As a Kiro Shared user, I want session creation and load payloads to retain auto-compaction
    metadata, so that adding shell identity does not regress Kiro's compaction settings.
14. As a Kiro Shared user, I want session creation and load payloads to retain other Kiro-specific
    metadata, so that this fix composes with future session features.
15. As a Kiro Shared user, I want only the non-sensitive Thread identity inserted into Kiro shell
    environments, so that T3 MCP authorization is not copied into arbitrary child processes.
16. As a Kiro Shared user, I want lane-specific MCP endpoints and authorization to remain scoped to
    their T3-routed MCP connection, so that shell identity propagation cannot expose one Thread's
    credentials to another.
17. As a Kiro Shared user, I want per-thread runtime mode and session configuration to remain
    unchanged, so that the fix affects ownership only.
18. As a Kiro Shared user, I want Kiro's normal saved trust and permission behavior to remain
    unchanged, so that the fix does not claim a stronger security boundary.
19. As a Kiro Shared user, I want idle unload to wait while a correctly attributed development server
    is listening, so that the current service-protection behavior is finally effective in Shared
    mode.
20. As a Kiro Shared user, I want the provider session to unload normally after its last attributed
    listener exits, so that the fix does not pin Kiro processes forever.
21. As a Kiro Shared user, I want a server started by another lane to protect that lane without
    protecting unrelated lanes longer than necessary, so that lifecycle cleanup remains accurate.
22. As a Kiro Shared user, I want a reused or exited process PID not to retain stale ownership, so
    that an unrelated process cannot keep a Thread loaded.
23. As a Kiro Shared user, I want stopping a server manually to release the idle-unload hold, so that
    reverse lifecycle behavior is observable and immediate.
24. As a Kiro Shared user, I want two Threads with the same executable and different listening ports
    to retain separate ownership, so that common frameworks do not collide.
25. As a Kiro Shared user, I want IPv4 and IPv6 listeners for the same service to be handled without
    losing ownership, so that bind-family differences do not affect unload.
26. As a Kiro Shared user, I want service discovery to fail safely when it cannot read the process
    environment, so that uncertainty favors keeping the service alive rather than killing it.
27. As a Kiro Shared user, I want malformed or unsupported Kiro shell-environment metadata to
    produce a clear provider behavior rather than silently misattribute a service, so that version
    mismatches are diagnosable.
28. As a Kiro Shared user, I want this feature to support Kiro's currently installed ACP version, so
    that T3 can deliver the fix without waiting for a custom build.
29. As a Kiro Shared user, I want older Kiro versions to keep working or degrade explicitly, so that
    an upgrade does not break provider startup.
30. As a maintainer, I want the shared root process and per-session shell environments to remain
    separate, so that shared-process architecture stays credential-safe.
31. As a maintainer, I want this behavior to use Kiro's vendor-specific ACP metadata, so that other
    ACP providers do not acquire undocumented protocol fields.
32. As a maintainer, I want the generic ACP runtime to continue accepting a session metadata
    builder, so that Kiro can compose the extension without a Kiro special case in transport code.
33. As a maintainer, I want metadata builders to be mergeable, so that one feature cannot overwrite
    another feature's Kiro setup.
34. As a maintainer, I want shared and per-thread Kiro modes to receive the same correct shell
    identity, so that behavior does not depend on process mode.
35. As a maintainer, I want the default per-thread path to remain a regression baseline, so that this
    fix does not require shared mode.
36. As a maintainer, I want no changes to the user-visible process mode setting, so that the fix is
    transparent to existing configurations.
37. As a maintainer, I want a single end-to-end automated seam to prove session creation, shell
    identity, listener ownership, and idle unload, so that isolated metadata tests cannot give false
    confidence.
38. As a maintainer, I want a real Kiro acceptance spike to verify the installed provider applies the
    metadata, so that T3 does not rely only on a mock interpretation of Kiro's extension.
39. As a maintainer, I want the wire payload test to redact MCP credentials and unrelated prompt
    content, so that test fixtures do not retain secrets.
40. As a maintainer, I want a regression fixture for the original shared-mode failure, so that future
    refactors cannot reintroduce service termination on idle unload.

## Implementation Decisions

- Reuse the accepted Kiro Shared provider-session design; this work fixes per-session shell
  ownership and does not add a new process mode.
- Keep the ACP standard unchanged. Per-session shell identity is a Kiro vendor extension carried in
  the reserved session metadata object.
- Generate shell-environment metadata per native Kiro session, using the app Thread ID associated
  with that session.
- Scope the environment by absolute workspace path. Include the Thread's primary working directory
  and every advertised additional workspace root.
- Let Kiro's longest-directory-match behavior choose the environment for each command. Overlapping
  roots must therefore be represented accurately rather than flattened to one global value.
- Inject only `T3CODE_THREAD_ID` into shell commands. Do not inject T3 MCP endpoints, authorization,
  ACP bridge paths, exposure mode, or other lane credentials.
- Keep the shared Kiro process environment free of any Thread-scoped values. Per-session metadata is
  the source of command identity.
- Merge, rather than replace, all Kiro session metadata. Existing compaction settings and future
  Kiro-specific fields must survive alongside shell environment.
- Apply the merged metadata to session creation, session load, session resume, and any other session
  activation path that can be reused after idle unload.
- Preserve the existing generic ACP runtime's session metadata hook. The Kiro flavor composes its
  metadata; generic ACP transport code does not learn about Kiro's field names.
- Preserve the current shared-connection and shared-provider-session lifecycle. The idle guard,
  listener scan, native-session close, warm process timeout, and crash fan-out remain unchanged.
- Treat correct shell identity as an ownership input to the existing Port Discovery service. Do not
  add a parallel long-lived-process registry unless Kiro's extension proves unable to carry the
  identity.
- Treat a missing shell-environment capability as a compatibility signal. Record the minimum Kiro
  version proven to support the extension and document any older-version fallback.
- Prefer a conservative failure mode: if T3 can identify the listener as Kiro-owned but cannot map it
  to one lane, delay shared-session cleanup rather than terminating a live service.
- Keep this fix provider-local: Kiro session metadata changes may reuse generic merge helpers, but
  Codex configuration and unrelated ACP providers do not change.

## Testing Decisions

- A good test observes provider behavior and lifecycle outcomes: the outgoing native session setup
  includes per-workspace identity, a child command receives that identity, T3 observes ownership of
  the listener, and idle unload is deferred until the listener exits. Tests should not assert private
  helper calls or map structure.
- The primary automated seam is the existing Kiro shared-provider-session replay through the real
  ACP adapter and orchestrator. Extend that seam so the replay peer interprets Kiro session metadata
  and creates a real listening child with the derived environment.
- At that seam, cover two shared Threads with different identities and workspaces, including
  overlapping roots and an additional root.
- Drive one Thread into idle unload while its listener remains active and assert that the shared
  process remains attached. Stop the listener and assert that the normal unload path proceeds.
- Cover both native session creation and reload. Assert that compaction metadata and shell metadata
  coexist in the same request.
- Assert that lane-specific MCP authorization and ACP bridge credentials are absent from the shell
  child's environment.
- Reuse existing Port Discovery tests as prior art for PID reuse, terminal-owned listener exclusion,
  multiple listeners, and IPv4/IPv6 ownership.
- Reuse existing shared Kiro lifecycle tests as prior art for per-lane close, reload, process warm
  timeout, and termination fan-out. Extend the existing cases rather than creating a separate
  lifecycle harness.
- Add replay expectations to the existing Kiro fixtures. Redact credentials and generated provider
  content using the recorder's existing normalization.
- Run a real Kiro acceptance spike outside normal unit tests: create two local native sessions in one
  installed Kiro process, start a command that prints its environment and opens a loopback listener,
  verify different app Thread IDs, trigger T3 idle behavior, and verify both services remain alive.
- Use the test clock and deterministic process exits. Do not add sleep-based polling to automated
  tests.
- A real-provider probe is supporting evidence, not the only regression test. The automated seam must
  fail without the metadata wiring.

## Out of Scope

- Changing the Kiro process mode setting or its default.
- Moving T3 from Kiro Shared mode to per-thread mode.
- Copying all provider or lane credentials into shell commands.
- Treating Kiro shell environment as an OS sandbox or permission boundary.
- Hardening Kiro's own saved global, workspace, or agent allow rules.
- Modifying Codex's existing shared-process ownership implementation.
- Adding a generic ACP environment field to the ACP standard.
- Creating a persistent service manager for arbitrary commands outside Kiro/T3 ownership.
- Guaranteeing protection for a process that deliberately scrubs every inherited environment
  variable.
- Automatic recovery of a server after it was already terminated by an earlier T3 or Kiro version.
- Shared processes across different Kiro provider instances or accounts.

## Further Notes

- The accepted shared Kiro design already records the process crash, warm-idle, multi-session
  routing, and trust-boundary decisions. This spec is a focused follow-up for shell ownership.
- Kiro 3.10.1's local ACP implementation recognizes `_meta.kiro.shellEnvironment` as a map from
  workspace folder to nullable string environment values. It applies the selected values to shell
  child processes and supports this path for both session creation and session load.
- Kiro's installed implementation propagates shell environments into local child sessions and
  applies the environment when preparing a terminal command, which is the behavior needed for the
  Codex-style fix.
- The minimum supported Kiro version must be established with the real acceptance spike before
  exposing any version-dependent compatibility messaging.
- The test seam choice intentionally matches the repository's Kiro Shared ADR: one existing
  multi-session provider replay boundary proves routing and lifecycle behavior without introducing a
  second test harness.
