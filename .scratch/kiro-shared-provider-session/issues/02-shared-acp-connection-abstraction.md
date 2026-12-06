# 02: Shared ACP connection abstraction

**What to build:** The ACP runtime separates the connection substrate—child process, ACP client, initialize handshake, stderr capture, termination, and client-request dispatch—from provider-session state, so one connection can later own several sessions. Externally observable behavior stays the same: every existing ACP provider still opens one session per connection and reports the same lifecycle events.

**Blocked by:** None (can start immediately).

**Status:** resolved

**Resolution:** Implemented in `a9946a931c`. `AcpConnection` now owns the process, initialize handshake, stderr, termination, and client-request dispatch while provider sessions are created and closed independently. Termination fans out once to every registered session; existing ACP providers still use one session per connection and keep their external behavior.

- [ ] One connection scope owns exactly one child process and one initialized ACP client.
- [ ] Provider sessions are created and closed independently within a connection without changing process lifetime.
- [ ] Termination (clean exit, crash, spawn failure) is observed once and reported to every registered session consumer with the same reason.
- [ ] Client-request dispatch has a session-aware entry point that preserves current single-session routing.
- [ ] No Kiro-specific behavior or flag is added to the generic ACP layer.
- [ ] Existing provider adapter and replay tests pass unchanged.
