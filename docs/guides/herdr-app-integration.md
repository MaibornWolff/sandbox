# Herdr App integration

Run [Herdr Core (`hc`)](https://herdr.dev/) safely inside Sandbox sessions and view guest subagents in the [Herdr App](https://herdr.dev/app/docs/) Agents sidebar.

![Nested Sandbox subagents and background jobs in the Herdr App Agents sidebar](herdr-app-integration/agents-sidebar.png)

## Quick setup with a coding agent

Choose how to run your coding agent during setup:

- **Inside Sandbox with temporary mounts:** Mount your configuration folders read-write for one session (see [Mounts](../MOUNTS.md)):

  ```bash
  sandbox --mount ~/.config/sandbox:rw --mount ~/.config/herdr-app:rw
  ```

  In this mode, the agent can edit your configuration files, but it cannot run `sandbox build --user` or debug the integration with `herdr-app`.
  Run the host build and verification commands yourself.
- **Outside Sandbox (alternative):** Run your coding agent directly on the host so it can edit the configuration files, rebuild the image, and debug the mod with `herdr-app`.
  Because Sandbox isolation is not active, rely on your agent's approval prompts or other host security mechanisms.

Paste this prompt:

```text
Follow the Herdr App integration guide at:
https://github.com/MaibornWolff/sandbox/blob/main/docs/guides/herdr-app-integration.md

Configure Part 1 (guest hc inside Sandbox) and Part 2 (Herdr App Agents sidebar) on this machine.
Inspect my existing Sandbox and Herdr App configuration first, preserve my existing settings and customizations, and verify both parts after setup.
```

If you only want agents inside Sandbox to run background jobs and subagents with `hc` without changing Herdr App, omit the `~/.config/herdr-app:rw` mount and ask the agent to configure Part 1 only.

## How the integration works

Each interactive Sandbox session owns a private `hc` core in the guest.
Guest agents never access the host `hc` core or host terminals.

```mermaid
flowchart TD
    subgraph Host["Host"]
        App["Herdr App: sandbox-agents mod"]
        Status["sandbox status --session uuid --json"]
        TempPeer["hc machine add --temp --via socat"]
    end

    subgraph Guest["Sandbox container or VM"]
        Wrapper["sandbox-hc-session wrapper and hook"]
        Core["Private guest hc core socket"]
        Root["Root terminal: shell or agent"]
        Workers["Subagents and background jobs"]
    end

    Wrapper -->|starts and attaches| Core
    Wrapper -.->|OSC 7501 session ID and root| App
    Core --> Root
    Root --> Workers
    App -->|verifies session and project| Status
    App -->|registers socket-only peer| TempPeer
    TempPeer -.->|sandbox exec --session| Core
```

The wrapper sends the full session ID and the guest root terminal ID to Herdr App.
The sidebar uses the root ID to show subagents under the original pane.
For a session with ID `$ID`, the host `hc` core connects to the guest core with this command:

```bash
sandbox exec --session "$ID" -- \
  /usr/bin/socat STDIO "UNIX-CONNECT:/tmp/shc-$ID/core.sock"
```

The two cores exchange `hc` protocol messages over stdin and stdout.
For other tools, see [Connect a host application to a running sandbox](external-applications.md).

### Security boundaries

- **No host `hc` access:** The wrapper removes inherited `HC_*` and `HERDR_*` variables and creates a private Unix socket at `/tmp/shc-<session-uuid>/core.sock`.
- **Temporary peers only:** Herdr App registers each guest core with `hc machine add --temp`.
  Temporary machines do not expose remote spaces or remote layout documents to Herdr App.
- **Socket-only transport:** The host runs a fixed `socat` command through [sandbox exec --session](../SESSIONS.md#run-a-command-in-an-existing-sandbox).
  The transport ignores the shell command that `hc` appends and never starts a guest core.
- **Host-side verification:** `sandbox-peers.js` checks the session UUID with `sandbox status --session <uuid> --json` and matches the pane directory to the project or its Git worktree.
  Sandbox resolves the session again when the peer connects.

## Reference files

This guide ships working reference files under [`docs/guides/herdr-app-integration/`](herdr-app-integration/):

```text
docs/guides/herdr-app-integration/
├── agents-sidebar.png              # Example Agents sidebar view
├── sandbox-hc-session              # Guest session wrapper and cleanup hook (Python 3 stdlib)
└── sandbox-agents/                 # Minimal Herdr App Agents sidebar mod
    ├── mod.json
    ├── main.js
    └── sandbox-peers.js            # Peer discovery and socket transport
```

These files are working references for a standard setup.
If your Herdr App version changes its mod API, compare `sandbox-agents/main.js` against your local `~/.config/herdr-app/mods/agents/main.js` and `~/.config/herdr-app/herdr.d.ts` and update as needed.

## Part 1: Guest `hc` inside Sandbox

The wrapper works with Microsandbox, Docker, Podman and Apple `container`.
The base image (`sandbox-base:latest`) already includes `python3` and `socat`.

### 1. Copy the session wrapper into your user Docker context

Copy [`sandbox-hc-session`](herdr-app-integration/sandbox-hc-session) to `{config}/docker/sandbox-hc-session` (by default `~/.config/sandbox/docker/sandbox-hc-session`).

See [Configuration reference](../CONFIGURATION.md) for platform-specific `{config}` paths.

### 2. Install `hc` and the wrapper in your user Dockerfile

Edit `{config}/docker/Dockerfile`.
Preserve your parent image, existing tool installations, and the final `USER root` instruction.
Add the following block as `USER root` before your `USER sandbox` tool steps:

```dockerfile
USER root
RUN set -eu; \
    installer=$(mktemp); \
    curl -fsSL https://releases.herdr.dev/core/install.sh -o "$installer"; \
    HC_INSTALL_DIR=/usr/local/bin sh "$installer"; \
    rm "$installer"; \
    /usr/local/bin/hc --version
COPY --chmod=0755 sandbox-hc-session /usr/local/bin/sandbox-hc-session
USER sandbox
```

### 3. Configure the session wrapper and cleanup hook

Edit `{config}/config.toml` and preserve your existing settings.
Add the `[session]` wrapper and the `session.end` cleanup hook:

```toml
[session]
command_wrapper = ["/usr/local/bin/sandbox-hc-session", "run"]

[[hooks]]
event = "session.end"
command = ["/usr/local/bin/sandbox-hc-session", "cleanup"]
wait = true
timeout = "10s"
```

Non-interactive commands pass through unchanged.
To bypass the wrapper for one interactive command, run `sandbox --no-wrapper run <command>`.

### 4. Rebuild your user image

Run this command on the host:

```bash
sandbox build --user
```

To update `hc` later, run `sandbox upgrade --user`.

If you installed an earlier copy of [`sandbox-hc-session`](herdr-app-integration/sandbox-hc-session), replace it in `{config}/docker/`, rebuild the user image, and start a new session.
Starting the guest core explicitly keeps the Sandbox proxy environment on `hc` 0.1.23 and later.

### 5. Verify Part 1

Start an interactive Sandbox session from any project directory and run:

```bash
hc --version
hc ls
```

Verify that `hc ls` shows the current root terminal and that `$HC_SOCKET` points to `/tmp/shc-<session-uuid>/core.sock`.

If the Sandbox proxy is enabled, check that a child terminal also gets the proxy setting:

```bash
hc run -- /bin/sh -c 'test -n "$HTTPS_PROXY" && printf "HTTPS_PROXY is set\n"'
```

The command must print `HTTPS_PROXY is set` without printing the proxy value.
Exit the session and confirm the shell returns cleanly with the command's exit code.

### 6. Instruct your coding agents

Agents will keep using their built-in subagent tools unless you instruct them to use `hc`.
Add the following section to your user-level agent instructions (such as `~/.agents/AGENTS.md`, `~/.claude/CLAUDE.md`, or your agent's global instructions file):

```markdown
## Subagents, agent teams, and background processes

Always use the native `hc` CLI for subagents, agent teams, and background processes.
Do not use built-in subagent tools or detached shell commands when `hc` is available.
Run `hc --skill` first to read the exact command syntax.

- Start subagents and agent teams interactively with `hc run --bg --name <name> -- <agent-command>` so they stay watchable, steerable, and visible in Herdr App.
  Never launch subagents in non-interactive print mode.
- Run slow builds, test suites, watchers, and dev servers in background `hc` terminals (`hc run --bg --name <name> -- <command>`) instead of blocking the main shell tool.
- Coordinate with `hc send`, inspect output with `hc read`, and clean up finished helpers with `hc kill` and `hc rm`.
- Inside Sandbox (`SANDBOX=1`), `hc` connects only to the session's private guest core and cannot access host terminals.
```

If a coding agent is configuring this guide for you, have it add a concrete `hc run --bg` example to that section using the exact CLI and flags of your coding agent (for example `claude`, `codex --no-daemon`, `opencode`, or `pi`).

## Part 2: Herdr App Agents sidebar (optional)

Part 2 connects Herdr App on the host to each Sandbox session's guest `hc` core so guest subagents and background jobs appear nested under their Sandbox pane in the Agents sidebar.
Clicking a nested guest terminal opens it with `terminal.peek`.

Herdr App overwrites its shipped mods and layouts on start.
Always install custom mods under a new name and clone a layout before editing it.

### 1. Install the `sandbox-agents` mod

Copy the [`sandbox-agents/`](herdr-app-integration/sandbox-agents/) directory to `~/.config/herdr-app/mods/sandbox-agents/`.

If you already maintain a custom `agents` mod, copy only [`sandbox-peers.js`](herdr-app-integration/sandbox-agents/sandbox-peers.js) into your mod folder and wire `SandboxPeers` into your existing `init`, `close`, and `render` methods using [`sandbox-agents/main.js`](herdr-app-integration/sandbox-agents/main.js) as a reference.

### 2. Clone a layout and point it at `sandbox-agents`

Copy `~/.config/herdr-app/layouts/main.json` to `~/.config/herdr-app/layouts/sandbox.json` (or update your existing custom layout).
In the cloned layout file, change the `agents` block from `"mod": "agents"` to `"mod": "sandbox-agents"`:

```json
{
  "id": "agents",
  "type": "block",
  "size": {
    "weight": 1
  },
  "min": 90,
  "content": {
    "mod": "sandbox-agents"
  }
}
```

### 3. Check the mod and switch layouts

Run these commands on the host:

```bash
herdr-app check ~/.config/herdr-app/mods/sandbox-agents
herdr-app do layout.switch --name sandbox
```

Verify that `herdr-app check` passes with no errors and that `~/.config/herdr-app/layout.error` does not exist.

### 4. Verify Part 2

1. Open a terminal pane in Herdr App inside a project directory and start a Sandbox session (`sandbox`).
2. Inside the Sandbox session, start a background terminal:

```bash
hc run --bg --name demo-worker -- sleep 60
```

3. Verify that `demo-worker` appears nested under the Sandbox pane in the Agents sidebar and that clicking it previews the guest terminal.
4. Exit the Sandbox session and verify that the temporary peer (`hc machine ls`) disappears automatically within a few seconds.

### If subagents disappear

The sidebar checks the foreground agent and its guest workers separately.
**Unknown** (`?` in the collapsed sidebar) means the sidebar cannot verify the guest worker hierarchy.
Hover over the indicator to see why.
The agent and the sandbox can still be running, and an idle agent can have active workers.
The sidebar retries automatically.

Run `hc ls` in the original guest session to check for active work.
On the host, list sessions and temporary peers:

```bash
sandbox status --all --json
hc machine ls --json
```

Set `ID` to the full session UUID from the inventory.
On the host, check the session and its guest socket:

```bash
sandbox status --session "$ID" --json
sandbox exec --session "$ID" -- test -S "/tmp/shc-$ID/core.sock"
```

The socket check exits with code 0 if the socket exists.
If the guest is healthy but discovery still fails, reload the Herdr mod before you restart Sandbox.
Restarting a shared container or VM interrupts other sessions.

After a session ends, the mod checks the session inventory before removing an unreachable temporary peer.
It waits if the runtime changed or the inventory is incomplete.

## Update an existing sidebar

Check that `sandbox exec --help` works on the host.
Close existing Sandbox sessions and let the old mod remove its temporary peers.
Update both `sandbox-peers.js` and `main.js` in your installed mod.
If you customized the sidebar, merge the changes to preserve your edits.
Reload Herdr App and start a new session.

## Further customization

- **Custom layouts and mods:** Read `~/.config/herdr-app/AGENTS.md` and `~/.config/herdr-app/herdr.d.ts` for the live Herdr App mod API on your machine.
- **Herdr App updates:** When a Herdr App update changes the shipped `agents` mod, diff `~/.config/herdr-app/mods/agents/main.js` against your `~/.config/herdr-app/mods/sandbox-agents/main.js` and port any UI updates you want to keep.
- **Bypassing the wrapper:** Run `sandbox --no-wrapper run <command>` when an interactive tool must run directly without a guest `hc` core.
