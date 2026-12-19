# Product usage data and diagnostics

T3 Code sends no product usage events, relay connection traces, or mobile crash reports by default. Every telemetry channel on this page is opt-in: nothing leaves your machine until you enable it and, for server telemetry, point it at an ingest endpoint. Prompts, responses, file contents, and credentials are never included (unless you explicitly approve an [agent feedback](#agent-feedback) card with conversation text attached).

## Product usage events

When enabled, the server sends usage events to the ingest endpoint you configure (`T3CODE_TELEMETRY_HOST`) under a hashed random install ID (plus a hashed T3 Connect account ID when signed in, and random client device IDs). Events contain provider, catalog model name (non-catalog models report as custom), reasoning effort, permission mode, turn/request outcome, duration, release channel, and token counts.

## Enable telemetry

- **Server / CLI**: Set `T3CODE_TELEMETRY_ENABLED=true`, `T3CODE_TELEMETRY_KEY`, and `T3CODE_TELEMETRY_HOST` before starting. All three are required; without credentials nothing is sent. `DO_NOT_TRACK=1` always wins over the enable switch.
- **Desktop app**: Set the same variables in the environment that launches T3 Code (or your user environment variables on Windows) and restart. The opt-out switch alone is also read from your login shell profile.
- **Managed policy**: Administrators can set `"telemetry": false` to lock telemetry off for servers and desktop apps. A policy cannot turn telemetry on.
- **Mobile app**: **Send crash reports** and **Send connection traces** are off by default; enable them separately in **Settings → About T3 Code → Diagnostics**.

## Relay connection diagnostics

When enabled, T3 Connect sends connection timings, request paths, environment/thread IDs, and error types (no addresses, logs, or stack frames) to the relay tracing endpoint configured with `T3CODE_RELAY_CLIENT_OTLP_TRACES_URL`, `T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET`, and `T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN`. Off by default; `DO_NOT_TRACK=1`, `T3CODE_OTEL_SDK_DISABLED`, and `OTEL_SDK_DISABLED` always stop it.

## Agent feedback

Ask your agent to report a T3 Code bug or missing capability to the T3 team. Choose how reports are sent in **Settings → Maintenance → Agent feedback**.

- **When I ask** (default) shows you a report when you ask for one. Nothing is sent until you approve it.
- **Off** disables feedback tools and `t3 feedback`.
- **Automatic** also lets agents report T3 Code problems on their own. These reports can include the problem kind, tool or command name, error code, provider, and model. They exclude report and conversation text. This mode enables `t3 feedback` CLI reporting (up to 10 reports per hour).

Feedback is sent only while product telemetry is enabled. With telemetry off, reports stay on this machine and are marked unsent. Approval cards show exact payloads (expected/actual/workaround, turn outline with no text, and optional **Include the conversation** up to 16 KB). File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. Inspect local reports with `t3 feedback list [--json]`.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
