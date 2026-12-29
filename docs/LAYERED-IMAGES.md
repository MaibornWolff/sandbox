# Custom tools and images

Choose where a tool belongs:

```text
Sandbox base     Common tools
    ↓
User image       Your tools for every project     sandbox init
    ↓
Project image    Tools for this repository       sandbox init --project
```

The user and project images are optional.
Each inherits the tools above it.
To select project tools without prompts, run `sandbox init --project --tools node,mise-env` from the repository.
If an existing file differs, the command exits with code 2 before writing anything.
Repeat the command with `--json --review` to preview changes or choose an action:

- `--add-missing` adds only missing tool hosts and persistence paths to the existing config. It does not install tools.
- `--add-missing --overwrite dockerfile` also regenerates the Dockerfile.
- `--overwrite` regenerates both files and discards manual changes.

Existing build inputs such as `.mise.toml` in `.sandbox/docker/` are kept.

## Install guest tools

In `sandbox init`, choose **Tools > Container tools**.
For an existing setup, [ask Sandbox Assist to configure Docker or Podman](MICROSANDBOX.md#select-guest-engines) or edit [`{config}/docker/Dockerfile`](CONFIGURATION.md#paths) yourself.

Keep your current parent and tool steps.
After the final `USER root`, add one line with only the tools you need:

```dockerfile
RUN sandbox-install-engines docker podman microsandbox
```

- `docker` installs Docker CE, BuildKit and Compose.
- `podman` installs Debian's stable Podman package.
- `microsandbox` installs the Linux `msb` CLI for nested VMs, not the host provider.
  To enable [nested virtualization](SECURITY.md#microsandbox-privileges), set `nested_virtualization = true` in `[runtimes.microsandbox]`.

Microsandbox starts the selected engines in rootless mode.
For [rootful mode](MICROSANDBOX.md#select-guest-engines), use `docker-rootful` or `podman-rootful`.

Use literal names, each at most once.
To pin a version, append `@X.Y.Z`, for example `podman@5.4.2`.
Run `sandbox build` on the host after editing the file.
Use `sandbox upgrade --user` to refresh unpinned tools.

## JavaScript package managers

The `node` tool installs Node.js LTS and its bundled npm through mise.
The `pnpm` tool installs pnpm through mise and also selects Node.js.
Neither tool enables Corepack or installs Yarn.
To install Yarn, add `RUN mise use -g yarn@<version>` to your Dockerfile as `USER sandbox`, before its final `USER root` instruction.
Replace `<version>` with the required Yarn version.

For project-specific versions, add or merge a `[tools]` section in your repository's `mise.toml`:

```toml
[tools]
node = "26"
pnpm = "10.15.0"
```

Select `mise-env` to install these tools during the project image build:

```bash
sandbox init --project --tools node,pnpm,mise-env
```

Include any other tools you want to keep in the selection.
Use exact versions when you need reproducible tool versions.
Sandbox does not configure automatic package-manager selection from `package.json`'s `packageManager` field.
Declare the required versions in mise configuration instead of relying on Corepack.

### Migrate existing Dockerfiles

Update `{config}/docker/Dockerfile` and `.sandbox/docker/Dockerfile` where present:

1. Remove `RUN corepack enable`.
2. Replace `RUN corepack install -g pnpm@latest` with `RUN mise use -g pnpm@latest`.
   If the old command selected a specific pnpm version, keep that version.
3. Install Yarn explicitly if your projects need it.
4. Preserve the parent image, other setup, and final `USER root` instruction.
5. Run `sandbox build --user` to rebuild user and project images.

For agent help with migration, run [`sandbox assist`](ASSIST.md) on the host.
Verify the result in a new session with `sandbox run node --version` and `sandbox run pnpm --version`.

## Add custom packages

Edit the generated [Dockerfile](https://docs.docker.com/reference/dockerfile/) and preserve its parent image and existing setup:

- User: `{config}/docker/Dockerfile`.
- Project: `.sandbox/docker/Dockerfile`.

For a [Debian](https://www.debian.org/doc/) system package, add root and user steps before the generated Dockerfile's final `USER root` startup instruction.
Keep that final instruction unchanged:

```dockerfile
USER root
RUN apt-get update && apt-get install -y --no-install-recommends ripgrep \
    && rm -rf /var/lib/apt/lists/*
USER sandbox
```

Keep package actions together.
Do not put credentials in image layers.
Sandbox runtime commands are available during container sessions, not during Dockerfile `RUN` steps.

## Build and upgrade

```bash
sandbox build
sandbox build --user
sandbox build --project
```

Normal builds reuse cached layers.
Changing a layer rebuilds the layers below it.
Targeted builds check parent layers and rebuild them if required.

To refresh installed packages and agents without cached package steps:

```bash
sandbox upgrade
sandbox upgrade --user
sandbox upgrade --project
```

`--user` includes the project layer.
`--project` targets the project layer.
CLI runtime-only updates do not require rebuilding tool images.

Verify the tool in a new session, for example `sandbox run rg --version`.
See [updates](UPDATES.md) for CLI updates and cleanup.
