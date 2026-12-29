# File mounts

The agent works on your real project files.
Sandbox uses the nearest `.sandbox` marker or the detected Git root and mounts the complete selected project, including hidden files.

Starting from a subdirectory does not limit access to that subdirectory.
The session starts in the corresponding working directory.

## Make the project read-only

```bash
sandbox --readonly run claude
```

This changes only the project mount.
Additional mounts, settings, and persistent paths can still be writable.

## Expose another host path

Additional mounts are read-only by default.

To work in an external Git worktree, add the worktree or its parent folder to `mounts` in the main project's `.sandbox/config.toml`.
For example, `"../worktrees/feature:rw"` shares a single worktree.

Project configuration can mount paths outside the project after trust approval:

```toml
# .sandbox/config.toml
mounts = ["../shared-lib:/workspace/shared-lib", "/data/demo-cache:/cache:rw"]
```

- Project paths start at the project root.
  Missing sources are skipped with a warning.
- Before [project approval](SECURITY.md#project-trust-and-external-mounts), check each resolved host path, destination and access mode.
  Approval covers the full `.sandbox` directory.
- Sandbox asks again if a mount changes, including when a link points elsewhere or a missing source appears.

For one session:

```bash
sandbox --mount ~/.aws run claude
sandbox --mount /data/shared:rw run claude
sandbox --mount /host/path:/container/path:ro run claude
```

Or add them to your configuration:

```toml
mounts = ["~/.aws:ro", "./shared-lib:ro"]
```

Formats:

- `/path` or `/path:ro`: same path, read-only.
- `/path:rw`: same path, read-write.
- `/source:/destination`: custom destination, read-only.
- `/source:/destination:rw`: custom destination, read-write.

`~` expands to the host home for a source and the container home for a destination.
Relative sources in user configuration or CLI flags resolve from the host working directory.
Custom destinations might not exist on the host, so error paths can differ.
Sandbox reserves `/run/sandbox/`, also available as `/var/run/sandbox/`.
If a mount covers that directory, use a narrower destination such as `/run/<your-app>`.

## Share agent skills

Put shared skills in `~/.agents/skills/` on the host.
New user configurations mount that directory read-only at the same path in the sandbox.
If you select Claude Code or Codex, Sandbox also mounts the skills read-only at `~/.claude/skills/` or `~/.codex/skills/`, respectively.

If your configuration still includes `~/.agents:rw`, replace it with `~/.agents/skills:ro` to prevent agents from editing host skills through the parent mount.

## Protect sensitive files

A read-only mount still exposes its contents, including credentials.
Keep secrets outside every exposed host directory.
Mounting another path over a secret in the guest does not protect it from guest root.
Do not mount your complete home directory or a container-runtime socket unless you accept the resulting access.
See [security](SECURITY.md).
