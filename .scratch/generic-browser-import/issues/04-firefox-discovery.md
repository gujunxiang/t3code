# 04: Scan and import unlisted Firefox browsers

**What to build:** The explicit scan also discovers unlisted Firefox-family browsers under the macOS and Windows Firefox data roots. It reads `profiles.ini`, lists the available profiles with cookie counts, and imports the selected profile through the existing Firefox reader. No cookie-key probing is needed.

**Blocked by:** 02

**Status:** resolved (b152ce6ed2)

Ticket 02 的契约暂时只接受 `discovered:chromium:<hex16>`；本 ticket 需要把契约扩展到 `discovered:(chromium|firefox):<hex16>` 并更新对应负例测试。

- [x] An explicit scan discovers unlisted Firefox-family profiles on macOS and Windows.
- [x] `profiles.ini` entries are honored, and a profile that points outside its declared root is rejected.
- [x] Discovered Firefox sources use opaque IDs and appear in the same import list as Chromium sources.
- [x] Importing a discovered Firefox profile copies its default-container cookies and skips container-only rows as today.
- [x] Focused tests cover declared profiles, fallback scanning, outside-root rejection, and import.
