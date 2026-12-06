# 01: Multi-session ACP replay harness

**What to build:** The ACP replay test agent can host several native ACP sessions in one process and route every inbound request and notification by native session ID. Tests can script two or three independent sessions—each with its own prompt, updates, tool calls, and client requests—and assert that traffic never crosses sessions. Existing single-session replay fixtures continue to behave identically.

**Blocked by:** None (can start immediately).

**Status:** resolved

**Resolution:** Implemented in `a9946a931c`. The replay agent now creates and addresses multiple native ACP sessions in one process, routes inbound traffic by session ID, rejects unknown IDs, and covers concurrent sessions in replay tests. Existing Kiro replay fixtures remain on the same harness.

- [ ] The replay agent creates multiple native sessions in one process on demand and exposes each session to the fixture by a stable session ID.
- [ ] Outbound fixture actions (prompt, cancel, config change, close) can target a specific native session.
- [ ] Inbound session updates, tool calls, and client requests are routed by session ID and delivered only to that session's fixture timeline.
- [ ] An unknown or missing session ID produces an explicit protocol error; it never falls back to another session.
- [ ] A fixture can run two sessions concurrently and assert independent prompts, streaming updates, and results.
- [ ] Existing Kiro replay tests pass without fixture changes.
