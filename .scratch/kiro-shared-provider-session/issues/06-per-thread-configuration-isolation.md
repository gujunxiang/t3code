# 06: Per-thread configuration isolation

**What to build:** In shared mode, model, Kiro agent mode, reasoning effort, autopilot, interaction mode, and runtime mode are configured on the owning thread's ACP session. A change in one thread never rewrites another thread's configuration, and switching between Supervised and Full access reconfigures only that thread instead of detaching the shared session.

**Blocked by:** 05.

**Status:** resolved

**Resolution:** Implemented in `4dac91dc5b`. Each shared lane now owns an independent configuration ref and routes `applyModelSelection`/`applyThreadTitle` to its inner ACP session. Hidden shared Kiro reports in-session runtime-mode switching; the per-thread path remains unchanged. Replay tests interleave model, agent mode, effort, autopilot, interaction, and runtime-mode changes and assert each native session's applied configuration.

- [ ] Setting model, agent mode, reasoning effort, autopilot, or interaction mode on thread A leaves thread B's effective configuration unchanged.
- [ ] Switching thread A between Supervised and Full access keeps both threads attached to the same process and session.
- [ ] The shared Kiro instance reports in-session runtime-mode switching as supported; per-thread Kiro behavior is unchanged.
- [ ] Changes succeed in any order and while the other thread is idle or mid-turn.
- [ ] Replay tests compare each thread's applied configuration after interleaved changes.
