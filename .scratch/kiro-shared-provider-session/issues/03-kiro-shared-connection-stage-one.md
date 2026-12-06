# 03: Stage one—one Kiro process, many provider sessions (hidden)

**What to build:** Behind an internal-only switch, a single Kiro process and ACP connection host multiple ACP sessions, one per provider thread, while orchestration still models one provider session per thread. This proves the shared connection on the real Kiro path without changing session semantics or exposing a public setting. The multi-thread-session capability stays off.

**Blocked by:** 01, 02.

**Status:** resolved

- [x] With the internal switch enabled, two Kiro threads start two ACP sessions through one process.
- [x] Each thread keeps its own provider-session identity and conversation; orchestration state matches the existing per-thread model.
- [x] Prompts, cancellations, and events reach only the originating thread.
- [x] The multi-thread-session capability stays false; existing per-thread instances and public settings are unchanged.
- [x] Process exit fails both attached threads with a clear termination reason.
- [x] Replay tests cover two sessions in one process; the default Kiro test suite is unchanged.

## Resolution

- Commit: `2633834f09` `feat(provider-kiro): share one ACP process across Kiro threads`
- Hidden switches: `KiroAdapterV2Options.internalSharedConnection`, `internalSharedSpawn`, and `T3_KIRO_SHARED_CONNECTION=1`.
- Coverage: shared connection transport in `AcpSessionRuntime`, Kiro dual-thread replay, shared-runtime prompt/cancel isolation, and termination fanout.
