# Shared settings

Use `settings` to share selected files between projects.
Sandbox reads the sources from `{config}/settings/` on the host.
For example, `~/.claude/settings.json` selects `{config}/settings/.claude/settings.json` and makes it available at `~/.claude/settings.json` inside the sandbox.
See [configuration paths](CONFIGURATION.md#paths) to locate the source directory.

## Choose how tools can edit settings

Mounts and copies are **read-only by default**.
Set `readonly = false` only on entries that a tool must edit.

```toml
settings = [
  "~/.claude/CLAUDE.md",
  { path = "~/.claude/commands/", readonly = false },
  { path = "~/.tool/policy.json", mode = "copy" },
  { path = "~/.codex/config.toml", mode = "copy", readonly = false },
]
```

- **Mount** (default): The tool reads the host file directly.
  With `readonly = false`, edits affect every project that uses the file.
- **Copy**: The tool reads a snapshot of the host file.
  With `readonly = false`, the tool can edit or replace its local copy without changing the shared file.
  Use this option for tools that save files by renaming a replacement.

Run `sandbox config show` to check the selected paths, modes and permissions.
Start a new container or VM to apply changes.
Sessions in a running workspace share the same settings.

## Mount mode

A string is equivalent to a table with `mode = "mount"` and `readonly = true`.
Mount entries accept glob patterns and exclusions.
The first matching entry sets the access mode for each path.

```toml
settings = [
  { path = "~/.tool/state.json", readonly = false },
  "~/.tool/*.json",
  "!~/.tool/private.json",
]
```

Globs select existing paths when Sandbox prepares the workspace.
To share new files, create a directory on the host under `{config}/settings/` and mount it with `readonly = false`.
For example, `{ path = "~/.tool/commands/", readonly = false }` shares all files created in that directory immediately.
Exclusions do not hide files inside a mounted directory.

## Copy mode

Use a literal file or directory path.
Sandbox skips missing sources.
At each container start, Sandbox restores writable copies from the selected sources.
This replaces local edits, even under a persistent parent directory.
A running container keeps its snapshot when the host source changes.
Snapshots remain in the project's [persistent data](PERSISTENCE.md#remove-data) until you remove it.

## Customize the shell

Edit these files on the host, then start a new session:

- `{config}/settings/.zshrc.local`: interactive aliases, prompts and keybindings.
- `{config}/settings/.profile.local`: setup for interactive and non-interactive commands.

For variables that need no shell code, use [`env`](CONFIGURATION.md#session-environment).

## Symbolic links and overlapping paths

Settings must resolve inside the settings directory.
Copy mode accepts relative links within that directory.
Glob patterns do not traverse linked directories.
For an external source, remove the setting or its link and use an explicit mount:

```toml
mounts = ["~/dotfiles/example-tool:~/.example-tool:ro"]
```

A persistent directory can contain a setting:

```toml
settings = [{ path = "~/.codex/config.toml", mode = "copy", readonly = false }]
persist_paths = [{ path = "~/.codex" }]
```

Keep copy destinations separate from other settings and direct mount points.
A read-only path does not protect the same file through a separate writable mount.
See [security](SECURITY.md#what-remains-exposed) before sharing settings between untrusted projects.
