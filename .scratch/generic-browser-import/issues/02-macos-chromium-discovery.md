# 02: Scan and import unlisted Chromium browsers on macOS

**What to build:** The Add profile menu keeps listing known browsers immediately and adds an explicit **Scan for other browsers** action. Scanning finds unlisted Chromium browser profiles under the macOS application-support roots, lists them in place, and lets the user import one through the existing wizard. Discovered sources use opaque IDs, are cached only in memory, and are revalidated before import. This ticket uses only exact known Cookie key provider mappings; candidate probing comes next.

**Blocked by:** 01

**Status:** resolved (6e15fd1892)

- [x] Opening the Add profile menu never scans the disk; the scan runs only after the user clicks **Scan for other browsers**.
- [x] Discovered Chromium sources appear in the same **Import from** list with their profiles and cookie counts.
- [x] Known and discovered roots are deduplicated, and discovered source IDs are opaque and contract-validated.
- [x] A discovered Chromium browser with an exact known key mapping imports cookies into the chosen T3 browser profile.
- [x] Import rejects an unknown or stale discovered source/profile and revalidates the root before reading.
- [x] Linux generic discovery is not exposed; existing Linux known sources keep working.
- [x] Focused contract, service, wizard-logic, and settings UI tests cover the scan and exact-mapping import path.
