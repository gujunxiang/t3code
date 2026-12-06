# 05: Shared provider session for two threads (hidden)

**What to build:** Kiro's hidden shared mode declares that one provider session can host multiple provider threads, and orchestration attaches two threads to the same provider session and process. Each thread keeps an independent conversation and turn stream. This is the first end-to-end proof of the shared model, still unavailable through public settings.

**Blocked by:** 04.

**Status:** resolved

**Resolution:** Implemented in `82366efcae` with a hidden Kiro outer-session facade over one base ACP adapter and lazy per-thread inner sessions. Replay tests prove one spawn/process, one provider session, two provider threads, independent streams, sibling-safe cancellation, and thread-scoped rollback/fork. Archive/unload remains owned by ticket 08.

- [ ] Two threads on the hidden shared Kiro instance resolve to one provider session and one process.
- [ ] Orchestration attaches both threads without creating a second process or provider session.
- [ ] Each thread's prompts, streamed output, tool calls, and completion are independent.
- [ ] Stopping or cancelling one thread leaves the other attached and running.
- [ ] Checkpoint, rollback, and fork operations remain scoped to the originating thread.
- [ ] The capability is true only for the hidden shared instance; the per-thread instance still reports false.
- [ ] An end-to-end replay test asserts one process, one session, and two provider threads.
