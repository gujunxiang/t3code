Status: ready-for-agent

## Problem Statement

Browser session import currently offers only a compile-time registry of browsers. A user with an unlisted Chromium or Firefox fork cannot import its signed-in sessions until a release adds that browser. On Windows, installed Chrome and Edge are filtered out of the import list entirely, so the user cannot tell whether T3 Code does not support them or simply failed to find them. On macOS and Linux, the wizard also forces the user to quit the source browser even though the cookie database can be read through a snapshot.

The cookie reader, profile scanner, and T3 profile writer are already generic. The browser-specific parts are the data-root registry, the macOS Keychain and Linux libsecret coordinates, and the Windows availability decision.

## Solution

The Add profile menu keeps listing known browsers immediately and adds an explicit **Scan for other browsers** action. A scan discovers unlisted Chromium and Firefox profiles under the platform browser-data roots and adds them to the same **Import from** list without leaving Settings. Opening the menu or importing never scans the disk on its own.

Discovered browsers receive opaque source IDs and are cached only in memory for the rest of the app session. Choosing one opens the existing import wizard, selects a source profile, and copies cookies into the chosen T3 browser profile. Import remains a one-time, cookie-only copy.

On Windows, known Chrome and Edge stay visible with an explicit App-Bound Encryption explanation when their key is app-bound; discovered Chromium browsers that use App-Bound Encryption are omitted from scan results. Firefox, Zen, and Helium continue to work when they use standard encryption.

On macOS and Linux, Chromium and Firefox-family browsers can be imported while they are open. Windows keeps the quit-first check. The existing managed-policy gate, macOS Keychain consent, Safari Full Disk Access flow, profile limit, and partitioned-cookie behavior remain unchanged.

This is a local fork feature. It reuses the generic-discovery work from upstream pull request 43851 and the live-import work from upstream pull request 38715 instead of rebuilding either design.

## User Stories

1. As a T3 Code user with a Chromium fork that is not in the built-in list, I want an explicit **Scan for other browsers** action, so that I can find it without waiting for a release.
2. As a T3 Code user, I want known browsers to appear immediately when I open **Add profile**, so that the common path stays fast.
3. As a T3 Code user, I want disk scanning to happen only after I ask for it, so that T3 Code does not inspect my home directory in the background.
4. As a T3 Code user, I want discovered Chromium browsers to appear in the same **Import from** list, so that I can choose one without leaving Settings.
5. As a T3 Code user, I want discovered Firefox forks such as LibreWolf, Waterfox, and Floorp to appear too, so that the registry does not block them.
6. As a T3 Code user with multiple browser profiles, I want to choose the source profile after discovery, so that work and personal cookies stay separate.
7. As a T3 Code user, I want the scan to skip Electron apps, WebView2 containers, and directories without a browser profile marker, so that the list is not polluted with non-browser data.
8. As a T3 Code user on macOS, I want the scan to skip TCC-sensitive directories, so that it does not trigger unrelated privacy prompts.
9. As a T3 Code user, I want known and discovered browser roots to be deduplicated, so that Chrome does not appear twice.
10. As a T3 Code user, I want an empty scan result to say that no additional browsers were found, so that I know the action completed.
11. As a T3 Code user, I want a failed scan to be retryable without crashing Settings, so that one unreadable directory does not block the rest.
12. As a T3 Code user, I want discovered sources to have stable opaque IDs, so that importing does not expose or trust arbitrary filesystem paths.
13. As a T3 Code user, I want an import to re-check the discovered root and selected profile, so that a symlink swap or deleted profile cannot redirect the cookie read.
14. As a T3 Code user, I want discovered sources to remain available for the rest of the app session without rescanning, so that I can import another profile without repeating the scan.
15. As a T3 Code user, I want the scan to read browser metadata only and never modify the source browser, so that opening T3 Code cannot damage another browser's data.
16. As a T3 Code user on macOS, I want to import while Chrome, Edge, or ego lite is open, so that I do not have to quit my main browser.
17. As a T3 Code user on Linux, I want the same live import for Chromium and Firefox-family browsers, so that imports do not require closing the browser.
18. As a T3 Code user on Windows, I want to still be told to quit the source browser, so that locked cookie stores are not read inconsistently.
19. As a T3 Code user on Windows with Chrome or Edge installed, I want to see them in the import list with an App-Bound Encryption explanation, so that I understand why they cannot be imported.
20. As a T3 Code user on Windows, I want the scan to omit other Chromium browsers that use App-Bound Encryption, so that the list does not fill with unusable entries.
21. As a T3 Code user on Windows, I want Firefox, Zen, and Helium to remain importable when they use standard encryption, so that Windows still has a working browser-import path.
22. As a T3 Code user, I want Keychain and libsecret prompts to be explicit, so that I know why T3 Code is asking for access.
23. As a T3 Code user, I want a denied or missing key to produce a clear failure, so that I can fix permissions instead of seeing a generic read error.
24. As a T3 Code user, I want candidate key probing to happen only after my explicit scan, so that T3 Code does not silently read unrelated keyring entries.
25. As a T3 Code user, I want partitioned cookies to be skipped and counted, so that the import result is honest.
26. As a T3 Code user, I want the result to report imported and skipped counts plus skipped domains, so that I can judge whether the import worked.
27. As a T3 Code user, I want the scan action and all new guidance translated in every supported language, so that the settings UI stays consistent.
28. As a T3 Code administrator, I want the existing browserCookieImport policy to keep blocking import and scan actions, so that managed environments do not gain a bypass.
29. As a T3 Code user, I want known Linux browser sources to keep their current behavior, so that this change does not regress Linux.
30. As a T3 Code user, I want Safari import to keep its Full Disk Access flow, so that the generic path does not weaken macOS permissions.
31. As a T3 Code maintainer, I want the scan result cached only in memory and only after an explicit scan, so that import never performs an unprompted disk scan.
32. As a T3 Code maintainer, I want the reused upstream work to stay attributable and locally scoped, so that the fork can carry it without implying it was merged upstream.
33. As a T3 Code user who imports from a running browser, I want a concurrent browser write to produce either a coherent snapshot or a clear failure, so that a stale mixed database is never imported silently.
34. As a T3 Code user, I want the import wizard to close normally and leave the chosen target profile in place, so that a scan or import failure does not corrupt my profile list.

## Implementation Decisions

- **Reuse the existing discovery design.** Rebase the generic-discovery work from upstream PR 43851 (`saphid/t3code`, branch `feat/browser-import-autodiscovery`, head `c31476e`) onto current `main`. Keep its opt-in scan, dynamic source IDs, platform exclusions, UI scan action, and tests. Resolve the three test conflicts and adapt the now-private Windows key helper instead of reimplementing the scanner.
- **Reuse the live-import design.** Take the behavior and tests from upstream PR 38715 (head `3dd68233`, open but mergeable and CI-green). On macOS and Linux, Chromium browsers no longer need to be quit; Firefox and Zen use a stable database-plus-WAL snapshot when the live database is locked. Windows keeps the existing quit-first checks.
- **Known and discovered sources are different concepts.** Known sources come from the built-in registry and keep human-readable IDs. Discovered sources are created only by a user-triggered scan and use opaque IDs shaped as `discovered:(chromium|firefox):<hex16>`, derived from the engine and a hash of the canonical data root. The contract validates that shape; the renderer never supplies an arbitrary filesystem root for import.
- **Discovery scope.** The first iteration exposes generic discovery on macOS and Windows. macOS scans application-support roots; Windows scans local-app-data Chromium roots and roaming-app-data Firefox roots. Linux keeps its current known-source registry and keyring behavior; the reused Linux scanner is not exposed in this iteration.
- **Discovery exclusions.** A Chromium root must contain a `Local State` file with profile info before it is listed. Exclude Electron app data, Edge WebView2 containers, directory symlinks, TCC-sensitive macOS directories, and Windows Chromium roots whose key is app-bound. Canonicalize roots and deduplicate aliases before assigning IDs.
- **Scan lifecycle.** Opening the Add profile menu lists only the registry and never scans. The scan action keeps the menu open, shows progress, merges results in place, and reports empty or failed scans. Results live in an in-memory cache for the app session. Import re-lists and revalidates the source and profile against that cache before reading cookies.
- **Key resolution.** Known browsers keep their exact Keychain, DPAPI, and libsecret mappings. For discovered browsers, a scan may try a bounded set of platform credential candidates derived from the product name and known browser conventions. Candidate probing runs only after the explicit scan; it stops on a Keychain denial or unavailable keyring, never enumerates unrelated keyring entries, and ranks candidates by successful cookie decryption.
- **Windows App-Bound Encryption display.** Known Chrome and Edge remain in the Windows import list. When their Local State contains an app-bound key, the source reports a new `appBoundEncryption` unavailable reason and the wizard explains that Windows does not allow T3 Code to decrypt those cookies. Discovered Chromium sources that use App-Bound Encryption are omitted from scan results. If an older install lacks the app-bound key, the normal import path still applies.
- **Live source reads.** Remove the macOS and Linux Chromium `SingletonLock` requirement. For Firefox and Zen, retry a database-plus-WAL copy when the locked snapshot fails, accept it only after a stable fingerprint, and report a clear read failure if stability cannot be established. Keep Windows lock checks unchanged.
- **Contracts and IPC.** The source-listing request gains an optional scan flag. The source ID contract accepts both the existing literal IDs and validated discovered IDs. The unavailable-reason contract gains `appBoundEncryption`. Import input and result shapes stay compatible with existing clients; older clients can still decode known-source lists.
- **Settings UI.** The menu group is labeled **Import from installed browsers**. A **Scan for other browsers** action sits below the known sources, stays disabled while scanning, and shows the scan state. Discovered sources appear in the same group with their detected names and profile counts. App-Bound sources show the explanation instead of disappearing. All copy goes through the existing translation pipeline.
- **Policy and permissions.** The managed `browserCookieImport` denial replaces the import section as it does today, so neither scan nor import is offered when denied. macOS Keychain consent, Linux keyring unlock, Safari Full Disk Access, and the profile limit keep their current behavior.
- **Import semantics.** This remains a one-time cookie copy into the selected T3 browser profile. Do not import passwords, bookmarks, history, local storage, extensions, or session tabs. Skip partitioned cookies and report them.
- **Docs and vocabulary.** Update the user browser-import guide for scan, Windows App-Bound Encryption, and live imports. Add Browser import source, Discovered browser source, Cookie key provider, and App-Bound Encryption to the glossary. Record the architecture decision in an ADR because the dynamic source-ID contract and explicit-scan boundary are hard to reverse.

## Testing Decisions

- **Highest seam: the BrowserImport service.** Test through `listSources` and `importCookies`, not the scanner or key-derivation helpers directly. Assert what a caller observes: which sources and profiles are listed, which IDs are accepted, what cookies are written, and which failure reason is returned. Prior art is the existing BrowserImport, Sources, ChromiumCookies, and FirefoxCookies test suites.
- **Discovery fixtures.** Use temporary home directories shaped like macOS and Windows browser-data roots. Cover: known-only listing before scan; discovered Chromium and Firefox sources after scan; deduplication against known roots; stable discovered IDs; profile counts and names; empty scans; Electron and WebView2 exclusion; symlink and traversal rejection; and unchanged Linux known-source behavior.
- **Import fixtures.** Use Chromium and Firefox cookie databases with real encrypted values and fixture key material. Cover: import from a running Chromium browser on macOS and Linux; Firefox/Zen locked-database fallback; Windows quit-first behavior; partitioned-cookie skipping; unknown-source and unknown-profile rejection before and after caching.
- **Windows availability.** Cover known Chrome/Edge with an app-bound key returning `appBoundEncryption`, known Chrome/Edge without that key following the normal path, discovered app-bound Chromium omitted from scan results, and Firefox/Zen/Helium remaining importable.
- **Contract and wizard logic.** Extend the existing contract tests for discovered-ID validation and the new unavailable reason. Extend the existing browser-import wizard logic tests for the blocked step and retryability of `appBoundEncryption`.
- **Settings seam.** Add one focused settings browser test for the scan trigger, in-place discovered results, and the App-Bound explanation. Follow the existing settings browser-test patterns; do not create a standalone test file for each behavior.
- **Manual proof.** On macOS, scan and import from a real ego lite profile and a real Chrome profile while both are open. On Windows, verify that Chrome and Edge appear with the App-Bound explanation, Firefox imports, and an app-bound Chromium fork is absent from scan results. Run the focused suites and `check:changed`; do not run the repo-wide test suite.

## Out of Scope

- Decrypting or bypassing Windows App-Bound Encryption, including elevation, impersonation, or browser-launch tricks.
- Importing passwords, bookmarks, history, local storage, extensions, or open tabs.
- Generic Linux browser discovery in this iteration. Known Linux sources and keyring fixes continue as they are.
- Windows ego lite import. Its encryption mode has not been verified.
- Background scanning, a persisted discovery database, or continuous cookie synchronization.
- Manual Keychain service/account entry for arbitrary unknown browsers.
- Removing the Windows quit-first requirement.
- Changing the Safari Full Disk Access flow.
- Mobile or web-client import UI; import remains a desktop capability.
- Submitting an upstream PR. This is a local fork feature.

## Further Notes

- Upstream PR 43851 is closed, not merged. The author withdrew it because it conflicted with `main` and added roughly 2,400 lines without maintainer engagement; the branch and commits remain available. Reuse it with attribution rather than presenting it as an upstream implementation.
- Upstream PR 38715 is open, mergeable, and CI-green at head `3dd68233`. It is the source for the live-read behavior. Combining it with 43851 will require conflict resolution in the source registry, running-state checks, and tests, but the designs are compatible.
- Verified evidence from the requester's Mac: ego lite exposes a Chromium cookie database under `Citro Labs/ego lite/Profile 1/Cookies`, uses the `ego safe storage` / `ego` Keychain item, and yielded 2,795 decryptable cookies out of 3,060. Chrome and Edge already work on macOS through the same path.
- Windows Chrome and Edge 127+ use App-Bound Encryption, so path discovery succeeds but cookie decryption does not. The product guide already states that only Firefox, Zen, and Helium are importable on Windows with standard encryption.
- The reused discovery PR also adds known Ardia and Dia registry entries. Keep them as incidental known-source coverage; they do not affect the discovery architecture.
- Confirmed related upstream work: PR 50094 and PR 29249 fix Linux keyring lookup; PR 30496 handles TEXT-backed cookie rows. They are not prerequisites for this spec.
