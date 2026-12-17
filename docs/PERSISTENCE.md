# Persistence

Project edits already remain on the host.
Use `persist_paths` in `config.toml` to keep selected workspace data across restarts, image rebuilds and workspace replacements.

```toml
persist_paths = [
  { path = "~/.claude" },
  { path = "~/.claude/.credentials.json", default = "{}", global = true },
  { path = "./**/build", storage = "disk" },
]
```

A persistent project directory hides the corresponding host directory inside the workspace.
Sandbox does not copy host dependencies into it.
Install dependencies inside the workspace to use Linux binaries without overwriting host binaries.

## Options

- `path`: use `~/` for the workspace home or `./` for the project root.
  Bind storage also accepts absolute paths under `/home/sandbox`.
  Use `storage = "disk"` for other directories such as `/cache`.
- `storage`: `"bind"` (default) stores files on the host under [the data directory](CONFIGURATION.md#paths). `"disk"` uses the runtime's Linux filesystem for a directory.
- `global = true`: share the same home-relative or absolute path across projects.
  By default even absolute paths have separate data per project.
  Only share writable data between projects you trust.
- `default`: create a missing bind-mounted file with this string.
  Without it, a new bind path is an empty directory.
- `only_if_exists = true`: mount only if the corresponding host path exists.
- `size`: set the [creation size](#disk-capacity) of an Apple or Microsandbox disk.

Project-relative globs select existing directories at startup, not directories created later.
If the same path appears in both user and project settings, choose the same storage in both.
For example, edit an existing `./node_modules` bind entry before adding a disk glob that matches it.

Bind writes update `{data}/<project-slug>/` or `{data}/global/` immediately.

## Disk storage

Use a disk when a tool needs Linux filesystem behavior without a host file share.
Each path gets its own volume, including each directory matched by a glob.
A new disk hides files at the mount point, including tools installed in the image.
Use it for data you create inside the workspace, not for preinstalled tools such as Nix in `/nix`.

- Docker and Podman use named volumes.
- Apple `container` uses a native ext4 volume for each directory.
- Microsandbox uses named ext4 disks that outlive the VM.

On Apple `container` and Microsandbox, stop the workspace using a writable disk before attaching it to another workspace.
This also applies to global disks.
Multiple terminals, agents and worktrees inside one running workspace can use the disk at the same time.
If a configuration change or `--no-container-reuse` requires another VM, [reuse the active session](SESSIONS.md#reuse) or wait until the first VM stops.
For a cache that several VMs must write concurrently, use bind storage instead.

You can create subdirectories, symbolic links and executable files after startup.
Hardlinks work within a mount, not between separate mount points, even on the same underlying disk.
Disk storage does not grant permission to create new mounts.

### Disk capacity

On Apple `container` and Microsandbox, you can override the default size for a new disk in MiB (`M`) or GiB (`G`):

```toml
persist_paths = [
  { path = "./build", storage = "disk", size = "32G" },
  { path = "~/.cache/uv", storage = "disk", global = true, size = "8G" },
]
```

Set `persist_disk` under `[runtimes.microsandbox]` to change the default for new disks (20 GiB).
Apple uses its runtime default when you omit `size`.
Changing a size does not resize an existing disk.
Docker and Podman reject `size` because they cannot enforce it consistently.

## Runtime-managed storage

`use_named_volume` is deprecated.
Existing entries still use their original global storage, including host directories on Apple and Microsandbox.
Run `sandbox config` to find deprecated settings.

To switch, back up any data you need, replace `use_named_volume` with `storage = "disk"`, and add `global = true` to keep sharing across projects.
Restore your backup inside the new mount.
Changing storage, scope or runtime selects separate data and does not migrate or delete the original.
Switch back to access the original data.

## Microsandbox engine data

Docker and Podman share disk space but keep separate images and volumes.
By default, Sandbox discards both stores when the VM stops.

To keep them, set `container_engine_persist = true` under `[runtimes.microsandbox]` in your user configuration.

- Stop the previous VM before reusing its disk.
- Changing permissions or engine modes can select a different disk.
- `container_engine_disk` sets the size of new disks only.
- **Sandbox cannot delete retained engine disks**, even with `sandbox clean --data`.

## Remove data

`sandbox clean --data` removes the current project's bind data and disks in the selected runtime, including disks no longer in the configuration.
It keeps global binds and global `storage = "disk"` data.
It can delete project logins and history, configured `use_named_volume` data shared with other projects and the shared `/var/cache` volume from earlier versions.
See [cleanup](UPDATES.md#cleanup) before running it.

Use [shared settings](SETTINGS-SYNC.md) instead when you want selected configuration shared between projects.
