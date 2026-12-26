# Kiro

Run the [Kiro CLI](https://kiro.dev/docs/cli/) (V3 engine) in T3 Code with your Kiro account, custom agents, steering, hooks, and MCP config.

## Set up Kiro

1. Install the Kiro CLI on the server machine:
   - macOS / Linux: `curl -fsSL https://cli.kiro.dev/install | bash`
   - Windows 11 (PowerShell): `irm 'https://cli.kiro.dev/install.ps1' | iex`
2. Run `kiro-cli login` (or choose **Use API key** in Kiro's settings on Kiro Pro+).
3. Open **Settings → Providers**, enable **Kiro**, and refresh. Set **Command** if `kiro-cli` (typically `~/.local/bin`) isn't on `PATH`.

## Process modes

Each Kiro instance has its own **Process mode** setting:

- **Per-thread (default)**: each thread starts its own Kiro process. This keeps a crash or restart isolated to one thread, at the cost of repeating Kiro's process memory for every thread.
- **Shared process**: all threads on that instance share one Kiro provider session and one Kiro process. This avoids keeping a separate idle Kiro process for every thread. Each thread still has its own conversation, model, T3-routed permission requests, working directory, and T3-routed MCP credentials.

Shared mode trades crash isolation for memory: if the shared process exits, every thread attached to that instance fails with the same error. The next turn can start a fresh process. Keep the default per-thread mode when process isolation matters more than memory.

Kiro decides whether prompts from shared threads run concurrently or serialize; shared mode does not guarantee parallel prompts. In the three-thread spike with `kiro-cli` 3.8.2, concurrent prompts ran in parallel. Process modes apply per instance, so a shared instance and a per-thread instance can run alongside each other without sharing a process, including when they use different accounts.

Kiro's own global and workspace MCP servers stay outside T3's routing. Each user-level stdio MCP server is started per native Kiro session, so those servers can still add process and memory cost in shared mode.

**Trust boundary:** T3-routed requests are the tool calls Kiro delegates to T3, and T3's permission mode applies only to them. Kiro can also execute commands, file writes, and MCP calls under its own saved global, workspace, or agent allow rules without sending T3 a request. Those rules can bypass T3 and act outside the thread's working directory. Shared mode does not add OS-level sandboxing or hard workspace isolation, and neither mode isolates actions Kiro approves under its own trust rules.

## Models and custom agents

- **Models**: Listed from your signed-in Kiro account (defaults to `auto` unless your account/org sets another). Supported models expose a **Reasoning** effort selector.
- **Custom agents**: Pick built-in agents (e.g. Spec, Plan) or user agents from `~/.kiro/agents` in the **Agent** selector next to the model (refresh provider after adding/removing agents). Project `.kiro/agents` are not listed yet. The thread's model takes precedence over an agent's `model` field.

## Permission modes

- **Supervised**: Prompts for writes and commands Kiro delegates to T3, disables Kiro Autopilot, and asks you to review file changes at the end of a turn.
- **Full access**: Approves T3-routed tool calls automatically with Autopilot on.

**Supervised is a request policy, not a security boundary.** Kiro checks its saved global, workspace, and agent allow rules before it decides whether to ask T3, so a matching rule can run a command, write a file, or call an MCP tool without a T3 prompt. T3 does not sandbox Kiro's tools or isolate workspaces for actions Kiro approves under its own trust rules. If you need a hard boundary, use a separate Kiro profile without those allow rules, or wait for Kiro to expose per-session permission control.

**Auto** and **Auto-accept edits** are not supported. Kiro's **Always allow** (which persists workspace-wide) is only shown when Kiro offers no one-time option.

## Cloud sessions

Kiro cloud sessions (from [Kiro Web](https://app.kiro.dev) or `kiro-cli chat --cloud`) can be imported and continued in T3 Code. In **Settings → Providers** on web or desktop, open the Kiro instance, pick a project, and choose **List sessions**. Cloud sessions are marked **Cloud**; **Import** copies the conversation into a thread, and your next message continues it in the same cloud sandbox. Imported cloud sessions can also be continued from the mobile app.

- A cloud session runs in Kiro's sandbox, not in your project. Its file changes stay there, so the thread shows no diffs. The thread header marks it **Cloud** and offers **Open in web**, on mobile as well as web and desktop, so you can open the session in Kiro Web to use its terminal and browse its files.
- Kiro runs sandbox tools without asking, so T3's permission mode does not apply to them.
- Creating a new cloud session from T3 Code is not supported yet.

## Steering, forks, and compaction

- **Steering**: Text follow-ups join the running turn after the current step; messages with images restart the turn.
- **Forking**: Uses Kiro's native conversation copy up to the selected message.
- **Compaction**: Supports `/compact` as well as Kiro's automatic compaction.

## Limitations

- **Not supported**: T3 Code text generation (titles, commit messages, PR descriptions, branch names). Pick another provider for those in **Settings → Threads → Text generation model**.
