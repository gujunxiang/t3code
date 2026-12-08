Status: ready-for-agent

## Problem Statement

A Kiro user can now import a Kiro cloud session into T3 Code and continue it there (see `.scratch/kiro-cloud-sessions/spec.md`). Kiro Web (app.kiro.dev) also gives that session a cloud terminal and a file browser for the sandbox. T3 Code has neither for a cloud sandbox: its terminal drawer and file panels run on the T3 server's machine, not in the sandbox. To look at the sandbox's files or run a command there, the user has to find the same session in Kiro Web by hand.

Other agents work the same way. Claude Code cloud sessions live at `claude.ai/code/<id>`, Cursor Cloud Agents at cursor.com/agents, Codex Cloud tasks at chatgpt.com/codex, and Copilot cloud agent work in a GitHub draft PR. None of their CLIs expose the cloud machine's terminal or files. The common way back into a cloud session is its web page.

## Solution

A **Thread** imported from a cloud session shows an "Open in web" button in the chat header. Clicking it opens the session's web page in the system browser. For Kiro that page is `https://app.kiro.dev/session/<session id>`, where the user can use the cloud terminal and files. Threads backed by local sessions don't show the button.

The marker is provider-neutral. On import, the server records on the provider thread that it runs in a cloud sandbox, plus a web URL that the provider builds. The client shows the button whenever that URL is present and has no provider-specific logic. Kiro is the only provider that fills it in today. Another provider, such as Claude Code cloud sessions, can be added later by implementing one provider-side function.

## User Stories

1. As a Kiro user, I want an "Open in web" button on a thread I imported from a Kiro cloud session, so that I can reach the sandbox's terminal and files in one click.
2. As a Kiro user, I want the button to open the exact session I'm looking at, so that I don't have to search Kiro Web's session list.
3. As a user, I want the tooltip to show which site the button opens (for example `app.kiro.dev`), so that I know where I'm going before I click.
4. As a desktop app user, I want the link to open in my system browser, so that I use my existing web login.
5. As a web app user, I want the link to open in a new browser tab, so that my T3 Code tab stays where it was.
6. As a Kiro user, I don't want the button on threads backed by local Kiro sessions, because Kiro Web cannot open them.
7. As a user of a provider without cloud sessions, I don't want to see the button on my threads.
8. As a Kiro user, I want the button to keep working after I continue the conversation in T3 Code, so that it doesn't disappear after the first turn.
9. As a Kiro user, I want the button to keep working after T3 Code restarts, so that the marker is persisted rather than kept in memory.
10. As a Kiro user who imports the same cloud session again, I want to land on the same thread, so that importing stays idempotent.
11. As a user, I want the button's label and tooltip in my language, so that it reads like the rest of T3 Code.
12. As a user of a remote T3 server (LAN, Tailscale, T3 Connect), I want the link to open on the device I'm using, so that it works the same as locally.
13. As a keyboard and screen-reader user, I want the button to have an accessible name, so that I can find and activate it.
14. As a T3 Code maintainer, I want the URL built on the server by the provider, so that a client can never make a thread point at an arbitrary site.
15. As a T3 Code maintainer, I want adding cloud links for another provider to mean implementing one provider-side function, with no client or contract changes.

## Implementation Decisions

- **Provider thread native metadata gains two optional fields.** `OrchestrationV2ProviderThreadNativeMetadata` gets `executionTarget` (only value `"cloud-sandbox"`) and `webUrl` (an absolute `https:` URL with a length cap). Both are absent for local sessions. The import path already copies native metadata into the provider thread, and the ACP adapter merges metadata updates instead of replacing them, so both fields survive later turns.
- **The provider builds the URL.** The provider session-management interface (`acpSessionManagement` in provider-core) gains an optional `cloudSessionWebUrl(sessionId)`, which returns a URL or nothing. Kiro implements it with the fixed origin `https://app.kiro.dev/session/<id>`, because Kiro does not report a web URL over ACP. The ACP Registry provider doesn't implement it.
- **Import input carries the target, never a URL.** `AcpRegistryImportSessionInput` gains an optional `executionTarget`, taken from the client's list row. When it is `"cloud-sandbox"` and the provider implements `cloudSessionWebUrl`, `AcpRegistrySessions.importSession` writes `executionTarget` and the provider-built `webUrl` into the imported native metadata. A client that wrongly marks a local session as cloud only produces a link to the provider's own site that doesn't resolve. A client can never supply the URL itself.
- **The session list contract does not change.** The settings list already shows the Cloud badge from `executionTarget`. It doesn't need a URL.
- **Settings import passes the target along.** The Native sessions section sends the row's `executionTarget` with Import.
- **Already-imported threads are not backfilled.** Importing a session again returns the existing thread without rewriting its metadata. To get the button on a thread imported before this change, delete the thread and import the session again.
- **The button is generic.** The chat header shows an icon button with the accessible name "Open in web" when the active provider thread's native metadata has a `webUrl` with an `https:` scheme. The scheme check is defense in depth, because metadata always comes from the server. The tooltip shows the URL's host. The web app opens the URL in a new tab and the desktop app uses the existing open-in-system-browser path (`shell.openExternal`). Either way it opens on the user's own device, which covers remote connections.
- **No new RPC, service method or MCP tool.** Opening a URL is a client action. Agents can already read a thread's provider thread.
- **i18n.** Add only the new user-facing strings to the web translation catalogs by hand. Fork `main` catalogs are stale, so a full `i18n:generate` rewrites unrelated keys.

## Testing Decisions

- A good test checks what the user sees: which threads show the button and where it links. It doesn't test how the marker is stored.
- **Primary seam: the chat header browser test** (prior art: the existing ChatHeader browser test). It renders the header for:
  - a provider thread with `webUrl` (button shown, opens that URL, tooltip shows the host);
  - a provider thread without `webUrl` (no button);
  - a `webUrl` with a non-`https:` scheme (no button).

  Browser tests need Playwright Chromium, which this machine doesn't have, so CI runs this one.

- **Provider seam: the Kiro session-management test** (prior art: the existing Kiro session-management tests with a fake Kiro peer). Add one assertion that `cloudSessionWebUrl` builds the expected `https://app.kiro.dev/session/<id>` URL for a listed cloud session id.
- No new server test. `importSession` only copies the provider's result into optional metadata fields, and the contract decode covers their shape. This is below the keep bar in `docs/internals/15_testing.md`.
- Real-client verification: in an isolated dev server, import a Kiro cloud session, check that the header shows the button, click it with ego-lite and confirm Kiro Web opens that session. Then send a turn and confirm the button is still there. Also open a thread backed by a local Kiro session and confirm it has no button.
- Run typecheck for contracts, provider-core, provider-kiro, server and web, plus `vp run check:changed`.

## Out of Scope

- A cloud terminal or a cloud file browser inside T3 Code. Those would depend on Kiro Web's private `KiroWebPortalService` operations (`StartSshSession` over AWS SSM Session Manager, `ListSessionDirectory`, `ReadSessionFile`).
- Cloud session support for other providers (Claude Code `--cloud` / `--teleport`, Cursor Cloud Agents, Codex Cloud, Copilot `/delegate`). This design leaves room for them, but each needs its own import and continue path first.
- Bringing cloud results back locally, the way `codex apply` or Claude `--teleport` does, or showing the sandbox's pushed branch or PR in the thread.
- Handing a local thread off to the cloud, the way Cursor `&` and Copilot `/delegate` do.
- Mobile clients (`apps/mobile`, `apps/mobile-nitro`). Adding the button there is a small follow-up through `Linking.openURL`, reading the same metadata.
- The sidebar and thread action menus. Those use thread summaries, which don't carry provider thread metadata.
- Backfilling the marker on threads imported earlier.
- Creating new cloud sessions from T3 Code.

## Further Notes

- **Separate research task, not part of this spec:** check whether the token kiro-cli returns over ACP (`_kiro/auth/getAccessToken`) can call `KiroWebPortalService/operation/ListSessionDirectory` without Kiro Web's cookies and CSRF token. Kiro Web sends `authorization`, `x-csrf-token` and `x-kiro-userid` headers with `credentials: include`, and uses a Smithy RPC v2 CBOR body that includes `spaceId` and `profileArn`. Capture the exact request body from Kiro Web first. Keep the throwaway script outside the repo and never print the token. That result decides whether an in-T3 read-only file browser is worth planning.
- Kiro Web URLs observed: `https://app.kiro.dev/session/<session id>`, where the session id is the same as the ACP session id.
- References for other agents' cloud sessions:
  - [Claude Code cloud sessions](https://code.claude.com/docs/en/claude-code-on-the-web)
  - [Cursor CLI cloud handoff](https://cursor.com/changelog/cli-jan-16-2026)
  - [Copilot CLI /delegate](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/delegate-tasks-to-cca)
  - [Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud)
