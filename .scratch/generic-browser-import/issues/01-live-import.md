# 01: Live import while the source browser is open

**What to build:** Browser import copies cookies from a Chromium or Firefox-family browser on macOS and Linux while that browser is still running. Firefox and Zen use a stable database-plus-WAL snapshot when the live database is locked; an unstable copy fails clearly instead of importing a mixed database. Windows keeps the existing quit-first checks. The user guide reflects the per-platform rule.

**Blocked by:** None (can start immediately)

**Status:** resolved (a271f3f8c0)

- [x] A running Chromium browser no longer blocks import on macOS or Linux.
- [x] A running Firefox or Zen browser imports through a stable snapshot; an unstable database-plus-WAL copy fails with a clear reason.
- [x] Windows still reports `browserRunning` and asks the user to quit the source browser.
- [x] The focused desktop browser-import tests cover running Chromium, locked Firefox/Zen, and Windows behavior.
- [x] The user browser-import guide states that macOS and Linux allow live import while Windows requires quitting.
