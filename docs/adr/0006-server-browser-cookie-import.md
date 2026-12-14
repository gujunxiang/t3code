---
status: accepted
---

# Cookie import reaches the server browser over a scoped RPC

Browser import reads and decrypts another browser's cookies in the desktop main process. In a remote environment, the agent and web clients use the environment's headless Chromium, which has a separate cookie store, so a desktop-local import never signs the agent in. The destination was also hard-coded to the primary environment.

## Decision

- The desktop main process remains the only reader of source browser databases and keychains. The renderer receives the decrypted payload only to forward it over the environment RPC; it does not persist it.
- A new `preview.importCookies` RPC accepts already-decrypted cookies and writes them through Playwright's `BrowserContext.addCookies` into the target profile's persistent context. The context stays cached so existing and later tabs share the cookie store.
- The import wizard lists local and remote destinations. Remote destinations must advertise the `serverBrowserCookieImport` capability, so older servers are not offered.
- A remote import preselects the client's default browser profile, because agent tabs use that profile unless they request another one.
- Sending cookies to another machine requires an explicit consent checkbox in the wizard. The server enforces its managed policy (`limits.browserCookieImport`) independently; the client check is not authoritative.
- For a remote destination, the server profile is written first. The desktop partition is seeded best-effort afterward because desktop-hosted tabs for that environment use a local partition; a local failure must not undo the server import.
- Cookie values stay out of errors and logs. The WebSocket RPC layer keeps tracing disabled.

## Consequences

- Cookie values transit the WebSocket connection to the target environment. The consent copy states that anyone with access to that machine can use the imported sessions.
- A profile import can partially succeed: cookies the browser rejects are counted as skipped, and the wizard reports both counts.
- Playwright rejects a cookie that supplies both `url` and `domain`/`path`. Domain cookies are mapped with `domain` and `path`; host-only cookies use the source URL so they remain host-scoped (at the cost of Playwright deriving the path from that URL).
- Servers from before this RPC remain usable for previews but do not appear as import destinations until updated.
