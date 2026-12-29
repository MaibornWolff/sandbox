# Configuration

Run `sandbox config` on the host to see the settings for the current project.
Run `sandbox config schema` for the fields, defaults and examples your version supports.

## Paths

| Scope | Settings | Tools | Create with |
| --- | --- | --- | --- |
| All projects | `{config}/config.toml` | `{config}/docker/Dockerfile` | `sandbox init` |
| One project | `.sandbox/config.toml` | `.sandbox/docker/Dockerfile` | `sandbox init --project` |

- `{config}` defaults to `~/.config/sandbox` or `$XDG_CONFIG_HOME/sandbox`.
  `SANDBOX_CONFIG_DIR` sets the complete path instead.
- `{data}` defaults to `~/.local/share/sandbox` or `$XDG_DATA_HOME/sandbox`.
- On Windows, both default to `%APPDATA%/sandbox`.

See the [user template](../templates/config.toml) and [project template](../templates/project-config.toml) for examples.
Edit existing keys in place.
Sandbox rejects unknown keys.

## Rerun setup

When `sandbox init` shows a diff, **Overwrite** replaces the file with the generated version.
Choose **Add missing entries** to review just the network rules and persistence paths required by your selected agents or project tools.
This keeps existing settings and permissions, even for tools you removed.
It does not switch presets or remove previously allowed domains.
To narrow access, review the replacement or edit `allow_network` directly.

## Set up without prompts

To keep your current tools and add another, run:

```bash
sandbox init --add-tools node
sandbox init --project --add-tools python --review
```

Sandbox reads the `# Tools:` header from the Dockerfile. It updates generated files directly if they still match their templates.
If a file to update contains local changes, setup stops before writing. Run again with `--review` to see the diff.
If Sandbox cannot read the selection from an existing Dockerfile, specify the complete list instead.

Use `--tools` to set the **entire selection**, or `--tools ''` for none.
User setup reuses your saved runtime and network preset, falling back to `auto` and `balanced`.

```bash
sandbox init --tools node,claude --runtime auto --network-preset restricted
sandbox init --project --tools node,mise-env
```

To restore the config requirements for tools in the existing project Dockerfile, run `sandbox init --project --config-only` without `--tools`.
This keeps the Dockerfile and skips copying build inputs.

Use `--review` to preview file changes without writing them.
If existing files need review, the command exits with code 2.
[Preview the changes with JSON](JSON.md#review-setup) or repeat the user or project command with an action:

- `--add-missing` or `--add-missing config` adds missing requirements without installing tools.
- `--add-missing --overwrite dockerfile` also regenerates the Dockerfile.
- `--overwrite config` replaces just the config. `--overwrite` replaces both files, discarding manual edits.

### Configure agent settings

These options require user setup with `--tools` or `--add-tools`.
Include each agent you want to configure in the tool list.

- `--copy-settings claude,pi` imports host settings into [shared Sandbox settings](SETTINGS-SYNC.md). Directories named `sessions` are excluded. **Check the source files for secrets first.**
- `--skip-permissions claude,codex` disables those agents’ permission prompts inside Sandbox. It updates the imported or existing Sandbox settings, or creates minimal settings if none exist.
- `--overwrite-settings` allows replacing existing agent settings. `--overwrite` alone never authorizes this.

For settings only, use `--skip-files` with `--tools` to leave the config and Dockerfile untouched.

```bash
sandbox init --tools claude,codex --skip-files --copy-settings claude --skip-permissions codex
```

## Precedence and merge rules

```text
Defaults → User settings → Trusted project settings → CLI flags
```

The last value wins for individual settings.
Lists accumulate, so a project can add a mount or network destination but cannot remove one from your user settings.
Remove an entry in the file that added it.
Sandbox checks all host-command rules and keeps the first copy of each pattern.

## Runtime and access

Set top-level keys before the first TOML table.
For example, to make the project read-only and disable clipboard access:

```toml
readonly = true
clipboard = "disabled"
```

Other writable mounts stay writable.
See [mounts](MOUNTS.md) and [clipboard access](CLIPBOARD.md).

- `runtime`: choose `"docker"`, `"podman"`, `"apple-container"` or `"microsandbox"`.
  Omit the key for [automatic selection](RUNTIMES.md).
  For Apple DNS, see [Apple container](APPLE-CONTAINER.md).
- `full_network = true` allows unrestricted outbound traffic.
  `no_proxy = true` also disables the managed proxy and requires full network access.
- `shm_size` sets shared memory for tools such as Chromium, for example `"2g"`.

### Microsandbox settings

Only your user configuration can switch to or from [Microsandbox](MICROSANDBOX.md).
Use `[runtimes.microsandbox]` for the [builder](MICROSANDBOX.md#choose-an-image-builder), [resource limits](MICROSANDBOX.md#set-resource-limits), [engine persistence](PERSISTENCE.md#microsandbox-engine-data) and [network inspection](NETWORK-FIREWALL.md#microsandbox-network-access).
Choose [guest engines](MICROSANDBOX.md#select-guest-engines) in your user Dockerfile.

Projects can lower resource limits or tighten network checks.
They cannot change the builder, disable your network checks or grant full network access, sudo, nested virtualization or engine persistence.
The usual list rule still applies to `allow_network`.

## Lists

```toml
mounts = ["~/.aws:ro", "/source:/destination:rw"]
ports = ["3000", "8080:80", "127.0.0.1:9090:9090"]
allow_network = ["api.example.com", "git.example.com:{22,443}"]
```

- [Mounts](MOUNTS.md) expose host paths read-only unless you specify `rw`.
- `ports` publishes services on the host.
  Support for specific interfaces depends on the runtime.
- [Network rules](NETWORK-FIREWALL.md) control outbound connections.
  The generated user file already allows common developer services.
- [Host commands](HOST-COMMANDS.md) use `allow_host_commands` to match executable names and arguments.
- [Shared settings](SETTINGS-SYNC.md) use `settings` to mount or copy files from `{config}/settings/`.
- [Persistence](PERSISTENCE.md) uses `persist_paths` to keep data across workspace replacements.

## Lifecycle hooks

Add a `[[hooks]]` table to your user or project configuration for each command.
For example, to wait for a helper before starting a session:

```toml
[[hooks]]
event = "session.start"
command = ["./scripts/session-helper", "start"]
wait = true
timeout = "10s"
```

| Event | When it runs |
| --- | --- |
| `container.start` | After workspace setup, before the first session can start. |
| `container.stop` | During graceful shutdown, after stopping sessions. |
| `session.start` | Before each attached command. |
| `session.end` | When an attached session ends. |

Sandbox starts user hooks first, then [trusted project hooks](PROJECTS.md), in file order.
Repeated entries run separately.
Hooks run as `sandbox` without a terminal, input, shell expansion or command wrapper.
Put the executable first in `command`, followed by its arguments.

Container hooks run in the project root.
Session hooks use the session's directory and environment.
Use `SANDBOX_EVENT` to identify the event and `SANDBOX_SESSION_ID` to identify the session.
`sandbox container start` runs no session hooks.

- `wait = true` waits for completion.
  By default, Sandbox waits only for launch and does not report background failures.
- `timeout` limits either mode to a positive duration in `ms`, `s`, `m` or `h`.
  Shutdown can end a hook sooner.
  A repeated termination signal gives all `session.end` hooks five seconds in total.
- `on_error = "warn"` lets startup continue if a blocking start hook fails.
  The default is `"fail"`.
  End and stop hooks do not accept this option and cannot guarantee cleanup.

Changing container hooks can replace the workspace.
Changing session hooks affects only new sessions.
Neither change rebuilds images.

## Session command wrapper

To prefix commands in `sandbox` and `sandbox run`, install or mount an executable in the workspace and add this table:

```toml
[session]
command_wrapper = ["my-wrapper", "--"]
```

Sandbox passes arguments literally after session setup.
Bare names use the workspace `PATH` and relative paths start in the session directory.
A nonempty project wrapper replaces the user wrapper.
Sandbox warns if the command arrays differ.

Use `sandbox run --no-wrapper -- pi` to bypass the wrapper once.
Flags after `--` go to the command.

## Session environment

Set `env` above the first table in either configuration file:

```toml
env = ["ANTHROPIC_API_KEY", "DEBUG=1"]
```

A bare name copies the host value, including an empty string, and skips unset variables.
The last assignment wins unless the terminal or Sandbox supplies a managed value.
Changes apply to new sessions, not startup services or existing processes.
Other processes in the workspace can read session secrets.

Sandbox reserves `SANDBOX`, `SANDBOX_*`, `CLAUDE_CODE_SSE_PORT`, `DISPLAY`, `X11_AVAILABLE`, `XAUTHORITY`, `WAYLAND_DISPLAY` and `WAYLAND_SOCKET`.
Microsandbox ignores `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `FTP_PROXY`, `NO_PROXY` and `NODE_USE_ENV_PROXY` in any letter case.

## CLI overrides

For one run, use flags instead of editing a file:

```bash
sandbox --readonly run claude
sandbox --mount /data:ro --env DEBUG=1 run claude
sandbox --port 3000 --allow-network api.example.com run claude
```
