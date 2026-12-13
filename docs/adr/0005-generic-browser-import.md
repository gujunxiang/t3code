---
status: accepted
---

# Generic browser import uses explicit discovery and opaque source IDs

T3 Code cannot keep a closed browser registry in sync with every Chromium and Firefox fork. The fork will reuse the discovery design from upstream pull request 43851, but only behind a user-triggered scan, and will reuse the live-import behavior from pull request 38715.

## Decision

- Known browsers stay in the built-in registry and keep literal source IDs.
- Unlisted browsers are found only by an explicit **Scan for other browsers** action. Opening the import menu or importing never scans the disk unprompted.
- Discovered sources use opaque IDs derived from the engine and a hash of the canonical data root. The renderer never supplies an arbitrary root to the import IPC.
- Scan results live in an in-memory cache for the app session; import revalidates the source and selected profile.
- Known Keychain, DPAPI, and libsecret mappings stay exact. Discovered browsers may use a bounded candidate set only after the explicit scan, and probing stops on a denial.
- Windows known Chrome and Edge remain listed with an `appBoundEncryption` explanation. Discovered Chromium sources using App-Bound Encryption are omitted.
- Generic Linux discovery is deferred; Linux keeps its known sources and current keyring behavior.
- This is a local fork feature. Reuse the closed upstream branch with attribution rather than treating it as merged upstream.

## Consequences

- The browser-import contract gains a scan request flag, discovered source-ID validation, and a new unavailable reason.
- The import source list is no longer a fixed enum in practice, but the desktop main process remains the only place that resolves a source to a filesystem root.
- Scan caching means a discovered source lasts for one app session; reopening the app requires another explicit scan.
- Windows Chrome and Edge can be explained instead of silently hidden, at the cost of a new wizard blocked state and translated copy.
- Merging future upstream browser-import changes may conflict with the reused discovery and live-import patches.
