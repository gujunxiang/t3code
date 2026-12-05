# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`docs/internals/00_glossary.md`**: the canonical shared glossary for T3 Code.
- **`docs/internals/01_architecture.md`**: architecture and lifecycle context for the area you're touching.
- **`docs/adr/`**: ADRs that touch the area you're about to work in. This directory may not exist yet; if it doesn't, proceed silently.

This is a single-context repo: one shared glossary, no `GLOSSARY-MAP.md`. Keep new terms in `docs/internals/00_glossary.md`; do not create a second root glossary.

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `docs/internals/00_glossary.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_
