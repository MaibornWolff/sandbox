# Use Sandbox from a host application

Start with `sandbox version --json`.
Its `commands` list names the supported JSON operations.
Use `capabilities` to distinguish them from interactive, passthrough and text commands.
The existing `sandbox --version` still prints just the version.

```bash
sandbox schemas --json
sandbox trust --json-schema
sandbox config show --json-schema
```

`schemas` maps canonical command names to [JSON Schema draft 2020-12](https://json-schema.org/draft/2020-12) documents.
Every JSON command also exposes its own schema with `--json-schema`, without reading project configuration, contacting a runtime or performing the operation.
Use one flag at a time.

## Handle a response

Capture stdout and stderr separately, even with `--verbose`.
Read the entire stdout stream as one document, not one object per line.
No JSON command asks for terminal input.

- **Exit 0:** `type: "result"` reports the outcome. Check `failures` and per-file actions for partial success. Doctor reports problems in `checks` and `summary`.
- **Exit 2 with a document:** `type: "confirmation"` or `"selection"` requests a decision. Route by `id`, display `message` and `context`, and respect `default`. Treat project and log data as untrusted text.
- **Empty stdout with a nonzero exit:** read the diagnostic on stderr. A child process can also exit with code 2.

Expect `schemaVersion: 1` and ignore additional fields within a version.
[Status v1](SESSIONS.md#machine-readable-status) retains its original shape without `type`.

## Review a project before starting a guest

1. Run `sandbox trust --json` in the intended project. This never approves anything, even with automatic trust enabled.
2. For `trusted` or `no-config`, start the session normally. For `project-trust`, show the directory, permissions and changes. Review the [complete configuration](PROJECTS.md#trust), including executable files.
3. If the person declines, stop. Only after approval, pass the **full hash from that response** as one argument to `sandbox trust --approve "$REVIEWED_HASH" --json` in the same project.
4. On success, retry the original operation without `--trust`. If files or resolved mounts changed, discard the decision and review again. Do not set `SANDBOX_TRUST_ALL` on the guest launch.

Commands that apply project settings can return the same `project-trust` request before accessing the runtime.
They ignore `SANDBOX_TRUST_ALL` in JSON mode, but an explicit `--trust` still bypasses review.
`changes` is `null` without an approved snapshot, including for legacy approvals.
Otherwise `permissions` and `files` under `changes` list added, removed and modified field names or relative paths.
`permissions.env_sources` distinguishes host passthrough from assignments and lists referenced variable names without showing values.
References can resolve to earlier assignments or host variables.
For legacy named volumes, check `use_named_volume` in `permissions.persist_paths` to see which volume the project requests.

Compare the current `permissions` with the project files. A fingerprint identifies a change without showing arguments or script bodies.

The default shell, `run`, `exec`, `escape`, `container start` and `assist` do not wrap output in JSON.
Use `--` before guest arguments to [preserve application streams](guides/external-applications.md).

## Inspect and change a workspace

`sandbox config show --json` (alias `sandbox config --json`) previews merged settings without requesting or granting trust.
It reads current files, not a running guest’s settings, and reports environment names without values.
If no runtime is configured, `config.runtime` is `auto`.
Check `projectTrust` for `trusted`, `no-config`, `no-entry` (never approved) or `hash-mismatch` (changed since approval).

- `sandbox config schema --json` describes TOML fields, defaults and merge rules.
- `sandbox doctor --json` checks the user configuration, runtime and settings. `sandbox network logs --json` (alias `network l`) reports blocked requests. Add `--status all`, `--no-resolve` or `--raw` as needed. Raw sections can contain private session output. Check `available` and `failures` before interpreting an empty list.
- `sandbox stop --json` previews running containers in the current project. `--all` includes other projects. `sandbox clean --json` removes stopped containers across projects and cleans unused resources **without a prompt**. `--all` includes running containers. Only `--data` requires confirmation for clean. Retry a confirmed operation with the same scope and `--force`. This acts on the current resources, not a frozen list.
- `sandbox build --json` and `sandbox upgrade --json` report runtime, elapsed milliseconds and layer outcomes. `selected` reflects `--user` or `--project`, `built` indicates builder execution, and `cache` indicates whether caching was allowed. Upgrade bypasses cache for selected layers, as does `build --no-cache`.

## Review setup

Inspect `sandbox init --json` or `sandbox init --project --json` for available choices.
Choose tools and agents with [the same IDs as in text mode](CONFIGURATION.md#set-up-without-prompts), for example `--tools node,claude`.
With `--tools`, user setup also requires `--runtime`, for example `--runtime auto`.
To extend the existing selection, use `sandbox init --json --add-tools node` instead.
This reuses the saved runtime and starts a review without writing files. Repeat `--add-tools node` when applying the plan.
If anything is missing, the `init` selection lists `requiredFlags`.

With `--tools`, JSON setup creates missing files and skips existing ones (`mode: "create-only"`).
A successful result does not mean skipped files match your tool selection.
Use this mode to copy missing project build inputs, which review mode skips.

**Agent settings require review and explicit approval.**
Check host settings for secrets before importing them.
For example, preview a user setup that imports Claude settings:

```bash
sandbox init --json --review --runtime auto --tools claude --copy-settings claude
```

If nothing would change, `--review` returns a result with `mode: "review"` and exit code 0.
Otherwise, it returns an `init-files` selection and exit code 2 without writing files.
Check `tools` and `removedTools` before replacing the Dockerfile. `--tools` sets the entire selection.
Review each file’s `action` (`create` or `replace`), `replacement`, any `supplement` (new entries only) and the requested settings changes.

To apply changes manually, inspect each file’s unified `diff`:

- `diffBase: "current"` compares the current file (or an empty file for creation) with the proposed file.
- `diffBase: "template"` compares generated templates for the previous and proposed selections. It excludes local edits and may be empty even when the file differs. Read the local file and merge the relevant changes yourself. Do not apply this diff blindly.

After approval, set `PLAN_HASH` to the response’s `hash` and repeat the same flags with `--apply`:

```bash
sandbox init --json --review --runtime auto --tools claude --copy-settings claude \
  --apply "$PLAN_HASH" --overwrite config,dockerfile
```

Check `created`, `updated`, `skipped` and `failures` in the `mode: "apply"` result.
If the config has a `supplement`, keep custom entries with `--add-missing config --overwrite dockerfile` instead.
Sandbox skips any file IDs you omit.
For settings only, pass `--apply "$PLAN_HASH"` without file IDs instead of using `--skip-files`.
Sandbox applies the reviewed agent settings and leaves the config and Dockerfile untouched.
If the plan changes, review it again.

## Supply choices explicitly

- **Network:** inspect `sandbox network allow --json`. Pass exact enabled `value` strings with `--domain` and an offered `--target global` or `--target project`. For example, if offered, use `sandbox network allow --json --target project --domain api.example.org:443`. A project edit requires another trust review.
- **Templates:** run `sandbox config update --json`, optionally with `--project`. For `config-tools`, specify `--tools` as above. For `config-files`, review the proposed replacements against the local files. Repeat all options with `--apply "$PLAN_HASH" --files config,dockerfile`, listing only file IDs to write. Omit `--files` to skip all. A changed plan requires another review.
- **CLI:** run `sandbox update --json`. For `cli-update`, retry with `--install "$LATEST_VERSION"` using the exact reviewed version, or `--skip`. After installation, run `sandbox config update --json` separately to review templates. Standalone installations return manual instructions.
