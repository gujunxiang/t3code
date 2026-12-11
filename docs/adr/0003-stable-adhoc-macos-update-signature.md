---
status: accepted
---

# Stable ad-hoc designated requirement for macOS nightlies

Unsigned macOS builds are ad hoc signed with a designated requirement that checks only the bundle identifier, so Squirrel.Mac can verify later nightlies. Developer ID-signed builds keep their existing signature and notarization path.

## Context

The fork publishes macOS nightlies without an Apple Developer ID certificate. After the Electron fuse flip, the existing ad-hoc re-sign binds the app's designated requirement to the build's cdhash. Squirrel.Mac verifies a downloaded update against the running app's designated requirement, so every new cdhash makes the next nightly fail with `Code signature ... code failed to satisfy specified code requirement(s)`. The user has to replace the app manually for every nightly.

A Developer ID certificate would make the requirement stable without this workaround, but the fork does not have one.

## Decision

- Keep the fuse-flip ad-hoc pass so nested code stays valid after the fuses change.
- For unsigned macOS builds, re-sign only the outer app bundle after the fuse flip and before packaging, with `designated => identifier "<CFBundleIdentifier>"`.
- Read the identifier from the built app's `Info.plist`; do not hardcode it in the signing hook.
- Preserve entitlements, signature flags, and hardened-runtime metadata. Do not deep re-sign in the outer pass.
- Verify the built app on the macOS builder: the `designated =>` line must contain the bundle identifier and must not contain `cdhash`, and `codesign --verify --deep --strict` must pass. Fail before artifacts are published.
- Leave Developer ID builds on the existing signing path. Do not add a certificate, keychain, provisioning profile, notarization step, or new secret.

## Consequences

- The first fixed build must be installed manually. Until then, the installed app still carries the old cdhash requirement and cannot accept a fixed update.
- The trust anchor is weaker than Developer ID: any ad-hoc app with the same bundle identifier can satisfy the requirement. Remote update integrity still relies on GitHub HTTPS and the update manifest's SHA-512. This is an accepted trade-off for the fork's personal-use nightly.
- A later Developer ID-signed build with the same bundle identifier still satisfies the old identifier-only requirement, so the fork can move to Developer ID without breaking updates.
- If Squirrel.Mac stops accepting identifier-only requirements, the fallback is manual DMG replacement; a self-signed certificate or custom updater would need a new decision.
