# Project configuration

Use project configuration for requirements that belong to the repository.
Keep personal tools, credentials, and preferences in your user configuration.

From the project directory, run:

```bash
sandbox init --project
```

Run this from the intended project root.
The command creates `.sandbox/` in the current directory.
Choose image customization if you need project tools.
The prompts can preselect tools from detected project files.

Review `.sandbox/config.toml` for project settings.
If you selected image customization, also review `.sandbox/docker/Dockerfile` for project tools.

Commit these files if the team should share them.
See [custom images](LAYERED-IMAGES.md) for build commands and [configuration](CONFIGURATION.md) for merge rules.

## Trust

Project configuration can expose host files, allow network access, permit host commands, and run Dockerfile instructions.
Read the complete `.sandbox/` directory before trusting an unfamiliar repository.

Run `sandbox config show` to preview merged settings and check project trust without granting approval.
Sandbox hides environment values until you trust the project.
Sandbox asks for approval before applying project settings.
It asks again when the configuration or the resolved access requested by project mounts changes.
New project configurations include `"./.sandbox:ro"` in `mounts` so agents can read the configuration while editing the rest of the project.
Remove this entry if you want agents to edit `.sandbox/` too.
For existing projects, add the entry to opt in.
See [file mounts](MOUNTS.md#expose-another-host-path) for what Sandbox shows at approval.

For a native approval dialog, [inspect and approve a specific project hash](JSON.md#review-a-project-before-starting-a-guest).
Use a regular `.sandbox/config.toml` file so the reviewed settings are part of the directory snapshot.
If you used a symbolic link for that file, replace it with a reviewed local copy.

For trusted automation, pass `--trust` or set `SANDBOX_TRUST_ALL=1`.
Both bypass the interactive trust check.
In JSON mode, only an explicit `--trust` bypasses review for project operations.
`sandbox trust --json` always inspects without approving.
Do not use them for unreviewed repositories.

Trust records include the approval hash, timestamp, a permission summary and file fingerprints.
They are stored in `{config}/trusted-projects.json`.
See [configuration paths](CONFIGURATION.md#paths) for `{config}`.

Run `sandbox config` to verify the merged result before starting the agent.
