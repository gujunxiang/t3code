# 08: Shared session lifecycle

**What to build:** Shared mode has explicit unload, resume, warm-idle, and termination semantics. Archiving or unloading one thread closes only its native ACP session while siblings keep running; reopening resumes that conversation through `session/load`, and a load failure surfaces a provider error instead of silently starting fresh. When the last thread unloads, the process stays warm for 60 seconds and then exits; a thread opened during that window reuses it. A process crash fails every attached thread with one clear reason, with no automatic restart or fallback; the next turn may open a fresh shared session.

**Blocked by:** 05.

**Status:** resolved

**Resolution:** Implemented in `8dc8e0553f`. Shared lanes now unload through their scoped ACP runtime (`session/close` when negotiated), reopen with mandatory `session/load`, and fan out one termination error to attached siblings. The shared connection is evicted after termination, stays warm for 60 test-clock seconds after the last global lane unloads, and is reused inside that window. Per-thread Kiro behavior is unchanged.

- [ ] Archiving thread A closes A's native session only; thread B stays attached and can complete a turn.
- [ ] Reopening A issues `session/load` and restores its prior native conversation.
- [ ] A failed `session/load` reports a provider error on A and does not silently create a new native session or fall back to per-thread mode.
- [ ] After the last thread unloads, the process stays alive for 60 seconds on the test clock and then exits; a new thread inside the window reuses the same process.
- [ ] A process exit or crash fails all attached threads with one termination reason; the next turn opens a fresh shared session without automatic fallback.
- [ ] Tests use the test clock, never real sleeps, and cover archive, resume, warm expiry, and crash.
