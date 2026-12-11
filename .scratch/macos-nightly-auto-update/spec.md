Status: ready-for-agent

## Problem Statement

The fork publishes macOS nightly desktop builds without an Apple Developer ID certificate. After a nightly is installed, the built-in updater cannot install the next one. Squirrel.Mac compares the downloaded app's code signature against the running app's designated requirement, and the ad-hoc signature written after the Electron fuse flip binds that requirement to the build's cdhash. Every build has a different cdhash, so every update fails with `Code signature ... code failed to satisfy specified code requirement(s)`. The user has to download and replace the app by hand for every nightly.

Paying for a Developer ID certificate would remove the error, but that is outside this change.

## Solution

Unsigned macOS builds get a stable ad-hoc designated requirement that checks only the app's bundle identifier. The fuse-flip pass still re-signs the whole app ad hoc so nested code remains valid; a custom signing hook then re-signs only the outer app bundle with the stable requirement, after the fuse flip and before the DMG and ZIP are created. The built-in updater can then verify every later nightly. Developer ID-signed builds keep their existing signing and notarization path.

The first fixed build must be installed manually once, because the currently installed app's requirement is still the old cdhash. After that, nightlies update in place. CI checks the built app's requirement and signature before any artifact is published.

## User Stories

1. As a fork nightly user on macOS, I want the built-in updater to install the next nightly, so that I do not replace the app by hand every day.
2. As a fork nightly user on macOS, I want the update to pass Squirrel.Mac's signature check, so that I do not see `Code signature ... code failed to satisfy specified code requirement(s)`.
3. As a fork nightly user on macOS, I want to install one fixed build manually, so that every later nightly updates automatically.
4. As a fork nightly user on macOS, I want the update to use the normal in-app update flow, so that the experience stays familiar.
5. As a fork nightly user on macOS, I want the update to download from the existing GitHub release feed, so that I do not need a new update service.
6. As a fork nightly user on macOS, I want the update package to remain verified against the release manifest, so that integrity is not reduced.
7. As a fork nightly user on Apple Silicon, I want the fix to work after Electron fuses are flipped, so that the app still launches and updates.
8. As a fork nightly user on either macOS architecture, I want unsigned builds to behave consistently, so that the fix is not arm64-only.
9. As a fork nightly user, I want the first fixed build to be identifiable by its version, so that I know which build is the new trust anchor.
10. As a T3 Code maintainer, I want every unsigned macOS nightly to carry the same stable designated requirement, so that the update fix does not regress on a later build.
11. As a T3 Code maintainer, I want the macOS build to fail before publishing when the requirement is still a cdhash, so that a broken nightly never reaches users.
12. As a T3 Code maintainer, I want the signature check to run on the macOS build machine, so that it inspects the actual packaged app.
13. As a T3 Code maintainer, I want the signature check to verify nested code as well, so that the outer re-sign did not invalidate Electron helpers.
14. As a T3 Code maintainer, I want Developer ID-signed macOS builds to keep their existing signing and notarization path, so that this fix does not weaken release builds.
15. As a T3 Code maintainer, I want the custom signing hook to re-sign only the outer app bundle, so that nested code keeps its existing entitlements and signatures.
16. As a T3 Code maintainer, I want the requirement identifier to come from the built app's Info.plist, so that it cannot drift from the bundle identifier.
17. As a T3 Code maintainer, I want the build to fail when the bundle identifier is missing or unsafe, so that a malformed requirement is never embedded.
18. As a T3 Code maintainer, I want the fix in the shared desktop build pipeline, so that all unsigned macOS builds benefit without a fork-only wrapper.
19. As a T3 Code maintainer, I want the change to leave Windows and Linux update behavior untouched, so that the blast radius is macOS only.
20. As a T3 Code maintainer, I want no new signing secrets or Apple account requirement, so that the fork nightly can keep running unattended.
21. As a T3 Code maintainer, I want the identifier-only trust boundary documented, so that future readers understand why this is weaker than Developer ID.
22. As a T3 Code maintainer, I want the fix to be compatible with a future Developer ID certificate, so that switching later does not break the update path.
23. As a T3 Code maintainer, I want a manual DMG replacement documented as the fallback, so that a future Squirrel.Mac change has an escape hatch.
24. As a T3 Code maintainer, I want the fuse-flip and signing order explained near the code, so that a future refactor does not move signing before the fuse flip.
25. As a security reviewer, I want the update integrity claim stated precisely, so that nobody mistakes the ad-hoc requirement for a Developer ID trust anchor.
26. As a T3 Code maintainer, I want the first fixed nightly and the next nightly verified end to end, so that the fix is proven against the real release feed rather than a mock.

## Implementation Decisions

- Treat an unsigned macOS build as ad-hoc signed, not as an app with no signature. The updater needs a signature; the problem is that its designated requirement is build-specific, not that the app is unsigned.
- Keep the existing fuse-flip ad-hoc pass for unsigned macOS builds. It re-signs nested code after the fuses change, which is required for the app to launch.
- Attach the custom macOS signing hook to every macOS build. For unsigned builds it declares the ad-hoc identity; for Developer ID builds it continues to use the existing certificate resolution.
- In the ad-hoc branch, the custom hook reads `CFBundleIdentifier` from the built app's `Info.plist`, validates the identifier, and re-signs only the outer app bundle with `designated => identifier "<bundleId>"`.
- Preserve the app's entitlements, signature flags, and hardened-runtime metadata during the outer re-sign. Do not use a deep re-sign in this branch; nested code was already signed by the fuse-flip pass.
- Do not use `mac.requirements` or a repository requirements file. Those apply the same requirement to every nested binary, while the outer bundle is the only code Squirrel.Mac checks.
- Add a macOS build-time validation step for unsigned builds. It reads the `designated =>` requirement from the built app, requires the app's bundle identifier and no `cdhash`, then verifies the app and its nested code with `codesign --verify --deep --strict`.
- Run the validation on the macOS build machine before artifacts are copied or uploaded. A failure fails the build, so the publish job never sees the artifact.
- Keep the requirement identifier-only. No self-signed certificate, keychain, provisioning profile, notarization, or new secret.
- The security boundary is explicit: any ad-hoc app with the same bundle identifier can satisfy the requirement. Remote update integrity still depends on GitHub HTTPS and the SHA-512 in the update manifest. This is acceptable for the fork's personal-use nightly, but it is weaker than Developer ID.
- A later Developer ID-signed build with the same bundle identifier satisfies the old identifier-only requirement, so the fork can move to Developer ID without breaking updates.
- The first fixed build is a one-time manual install. Do not try to migrate the currently installed app in place; replacing an app while it is running leaves TCC and signature state uncertain.
- No RPC, contract, client, provider, or database changes. This is a desktop release and update concern only.

## Testing Decisions

- A good test checks what the updater and macOS observe: the built app's designated requirement, the validity of its signature, and whether a later nightly installs. It does not assert which internal signing function was called.
- Extend the existing desktop artifact build-configuration test. For an unsigned macOS build, assert the ad-hoc identity and custom signing hook are wired and the fuse-flip re-sign stays enabled. For a Developer ID build, assert the ad-hoc identity is absent and the signing hook remains. Non-macOS builds are unchanged.
- Add a pure test for the designated-requirement builder: it returns the exact identifier-only requirement for a valid bundle identifier and rejects unsafe identifiers. Keep it in the existing desktop artifact test file; do not create a new standalone test file.
- Use the macOS packaged-payload validation seam for the primary regression guard. Prior art is the existing Windows, Linux, and macOS payload validation: it inspects the packaged app on the build machine and fails the build with a tagged error. The new check runs only for unsigned macOS builds on a macOS host.
- Verify the real updater end to end with two manual `Fork Daily Nightly` dispatches. Install the first fixed build manually, confirm `codesign -d -r-` reports the identifier requirement and `codesign --verify --deep --strict` passes, then dispatch the second nightly, use the in-app updater, confirm it installs and relaunches, and check the requirement again. CI's macOS assertion is the first machine check because this checkout runs on Linux.
- Run the focused desktop artifact test and `check:changed` before pushing. Do not run the repo-wide test suite; CI owns it.

## Out of Scope

- Buying or using an Apple Developer ID certificate, or notarizing the fork nightly.
- A custom updater, detached installer script, or LaunchAgent.
- Changing the update UI, update channels, GitHub release feed, or update manifest format.
- Automatically migrating the currently installed app to the new requirement. The user installs the first fixed build manually.
- Changing Squirrel.Mac or electron-updater internals.
- Fixing Gatekeeper's first-launch treatment of ad-hoc signed apps.
- Windows, Linux, mobile, or web update behavior.
- A self-signed certificate trust anchor.
- Changing the app's bundle identifier or product name.

## Further Notes

- The currently installed nightly's designated requirement is the old cdhash. The first fixed build is the trust anchor; until it is installed, the updater cannot accept a fixed build.
- `codesign -d -r-` writes the requirement to stderr. The validation should inspect the `designated =>` line, not the whole diagnostic output.
- The fuse-flip pass and the custom outer re-sign are order-dependent. The fuse flip must happen first, and the outer re-sign must happen after it and before the DMG and ZIP are created.
- If Squirrel.Mac still rejects an identifier-only requirement after the real two-nightly test, stop and revisit a self-signed certificate or a custom updater. Do not keep changing signing flags blindly.
- After the second nightly installs, the old app backup and the pending updater archive can be deleted to reclaim space.
