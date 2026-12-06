# 04: Per-provider-thread state in the ACP adapter

**What to build:** The ACP adapter's single-active-session assumptions become per-provider-thread state so one connection can serve multiple threads safely. Active session, active turn, event queue, pending client requests, configuration snapshot, and cancellation target are addressed by provider thread. One provider session per thread remains the model in this ticket; the multi-thread-session capability stays off.

**Blocked by:** 03.

**Status:** resolved

- [x] Adapter state that was global to a connection is addressed by provider thread, with no shared mutable "active" slot.
- [x] Two threads on one connection can each start a turn and receive only their own updates, tool calls, and completion.
- [x] Cancelling one thread's turn does not end or mutate another thread's turn.
- [x] Runtime-mode and configuration reads and writes apply only to the addressed thread.
- [x] Context usage, model metadata, and turn status reported for a thread reflect only that thread's session.
- [x] The multi-thread-session capability remains false; public behavior is unchanged.
- [x] Replay tests exercise two threads with interleaved events.

## Resolution

- Commit: `1159a9ac2d` `fix(provider-acp): scope shared response lifecycle to sessions`
- Added session-owned request/response callback routing in `AcpConnection` and per-runtime transport callbacks in the Kiro shared connection factory.
- Replay coverage: interleaved tool/message streams, permission acknowledgement, cancel isolation, model/runtime-mode configuration, context usage, and turn status.
