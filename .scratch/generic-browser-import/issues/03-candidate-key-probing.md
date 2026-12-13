# 03: Candidate Cookie key probing for unlisted Chromium

**What to build:** A discovered Chromium browser without an exact known Keychain mapping can still import. After the user explicitly starts a scan, T3 Code tries a bounded set of platform credential candidates, stops on a Keychain denial or unavailable keyring, ranks candidates by successful cookie decryption, and reports a clear failure when none work. No candidate probing happens from opening the menu or from an import that was not preceded by a scan.

**Blocked by:** 02

**Status:** resolved (9603f808d5)

Ticket 02 目前在扫描结果中过滤了没有精确 Keychain 映射的 discovered Chromium；本 ticket 需要重新纳入这些源并完成候选探测。

- [x] Candidate probing runs only for discovered Chromium sources created by an explicit scan.
- [x] A candidate that decrypts the source database is selected by decryption success, not by prompt order alone.
- [x] A denied Keychain or unavailable keyring stops probing and returns the existing actionable reason.
- [x] A source with no working candidate fails clearly without importing partially decrypted data.
- [x] Focused tests cover candidate ordering, denial, no-match, and successful import.
