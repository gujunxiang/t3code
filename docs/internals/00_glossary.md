# Glossary

Shared vocabulary across T3 Code. Architecture and lifecycle constraints belong in the
[architecture](./01_architecture.md).

## Workspace and conversation

| Term           | Meaning                                                                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment    | One running server and the machine, credentials, workspace access, and state it owns.                                                                |
| Client         | A web, desktop, or mobile UI connected to an environment. The desktop app can also host a server.                                                    |
| Project        | An environment-local workspace record rooted at a directory.                                                                                         |
| Workspace root | The project's base filesystem directory on the environment.                                                                                          |
| Worktree       | A separate Git checkout a thread can use instead of the project's main checkout.                                                                     |
| Thread         | The durable app-level conversation and work history for a project. It maps to one **Provider thread** at a time and survives provider process exits. |
| Turn           | One user-to-agent cycle (a run). Provider work can end before checkpoint and diff work settles.                                                      |
| T3 home        | The base data directory. Runtime state normally lives under its `userdata` directory.                                                                |

## Orchestration

| Term                    | Meaning                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| Command                 | A request to change domain state. Accepting it means intent committed, not that side effects finished.    |
| Event                   | A persisted fact produced by a command.                                                                   |
| Orchestrator            | The service that serializes commands and decides their events from current state, without I/O.            |
| Projection / read model | A persisted view of current state, committed in the same transaction as the events that change it.        |
| Command receipt         | A durable record of a command's result, used to make retries idempotent.                                  |
| Outbox effect           | Side-effect intent committed with the events, such as starting a provider turn or capturing a checkpoint. |
| Effect worker           | The worker that runs outbox effects after commit and feeds their results back as commands.                |

## Providers and checkpoints

| Term                 | Meaning                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Provider             | The agent runtime T3 Code controls, such as Codex or Claude Code.                                                                    |
| Driver               | The integration for a provider kind.                                                                                                 |
| Provider instance    | One configured provider, with its own settings and lifecycle. Multiple instances can use the same driver.                            |
| Adapter              | The boundary translating a provider's native protocol into T3 Code operations and events.                                            |
| Session              | The provider runtime that hosts one or more **Provider threads**. A session can be stopped and resumed without deleting its threads. |
| Provider thread      | The provider-native conversation attached to a **Thread**. A shared **Session** can host provider threads for several threads.       |
| Runtime mode         | The thread's permission policy. See [permission modes](../user/permission-modes.md).                                                 |
| Interaction mode     | How the agent approaches the task, such as planning. Separate from permission policy.                                                |
| Checkpoint           | A saved workspace state used for diffs and restore, stored as a hidden Git ref.                                                      |
| Compaction           | Replacing a **thread**'s provider conversation history with a summary to reduce context usage.                                       |
| Manual compaction    | A **compaction** a user explicitly requests, such as with `/compact`.                                                                |
| Idle compaction      | A **compaction** T3 Code starts for an idle **thread** under its configured policy.                                                  |
| Automatic compaction | A **compaction** the **provider** starts on its own when its context threshold is reached.                                           |
| Process mode         | Whether a **provider instance** starts one OS process per **provider thread**, or one shared process serves all of them.             |

## Browser and preview

| Term                      | Meaning                                                                                                                                                         |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser profile           | A T3 Code preview-browser profile: a named partition with its own cookies, storage, and login state.                                                            |
| Browser import source     | An installed browser family and the platform-specific locations and credentials T3 Code needs to copy its cookies.                                              |
| Discovered browser source | A browser import source found by an explicit scan rather than present in the built-in registry. It has an opaque ID derived from its engine and canonical root. |
| Cookie key provider       | The OS mechanism that supplies a browser's cookie-encryption key, such as macOS Keychain, Windows DPAPI, or Linux libsecret.                                    |
| App-Bound Encryption      | A Windows Chromium protection that binds the cookie key to the browser's own elevation service, so other processes cannot decrypt those cookies.                |
