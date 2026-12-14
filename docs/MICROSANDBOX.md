# Microsandbox

Run a workspace in a local virtual machine (VM) instead of a container.
Select this runtime explicitly.
[Automatic selection](RUNTIMES.md) never chooses it.

## Before you start

- Use a host with hardware virtualization.
  Sandbox has been tested on Apple silicon with both rootless engines in one Debian workspace.
  Linux with KVM and Windows remain unverified.
  There is no Intel Mac provider.
- [Install the host provider](#install-the-host-provider) for your version of Sandbox.
  A separate `msb` on your `PATH` or inside a workspace does not replace it.
- Check [free space](#plan-disk-space) first.
  Use a disposable project without secrets.
  For a separate VM store, set `MSB_HOME` to a private, absolute path of at most 52 bytes outside the project.
  Use the same value in every terminal, including during cleanup.
  This does not isolate your Sandbox settings, host mounts or local builder caches.
- Review [guest privileges](SECURITY.md#microsandbox-privileges) and [network limits](NETWORK-FIREWALL.md#microsandbox-network-access) before approving project configuration.

## Install the host provider

**npm:** Install Sandbox with optional dependencies enabled.
The package manager installs the matching provider automatically.

**Homebrew or standalone download:** The archive includes the SDK but not the native provider or Linux firmware.
Use npm once to install the provider from its publisher.
Sandbox verifies its contents against the release checksum before loading it.
No Node.js installation is needed to run the standalone CLI afterward.

On Apple silicon:

```bash
npm install --ignore-scripts --prefix "${XDG_DATA_HOME:-$HOME/.local/share}/sandbox/microsandbox/0.8.5" @superradcompany/microsandbox-darwin-arm64@0.8.5
```

On Linux with glibc, use the same command with `@superradcompany/microsandbox-linux-x64-gnu@0.8.5` or `@superradcompany/microsandbox-linux-arm64-gnu@0.8.5`.
On Windows x64, use `@superradcompany/microsandbox-win32-x64-msvc@0.8.5` and the prefix `{data}/microsandbox/0.8.5` under your [Sandbox data directory](CONFIGURATION.md#paths).
Keep this directory private and outside the workspace.
If a Sandbox update requires another provider version, install the version shown by `sandbox doctor`.

## Migrate an existing pilot

Earlier pilot images included the engines selected in `config.toml`.
The standard image no longer installs tools from those settings.
Existing user Dockerfiles do not change automatically.

1. Close your sessions and let the old VM stop.
2. In `{config}/docker/Dockerfile`, keep the existing setup and append `RUN sandbox-install-engines docker podman` after the final `USER root`.
   Omit tools you do not use, or skip the installer entirely if you need none.
   For [rootful engines](#select-guest-engines), keep the `-rootful` suffix.
   If you have no user Dockerfile, [select the tools in `sandbox init`](LAYERED-IMAGES.md#install-guest-tools).
3. Remove `container_engines` from `[runtimes.microsandbox]` in user and project configuration files.
   Keep `guest_root = true` in the user configuration if you selected a rootful engine.
4. From the project directory on the host, run `sandbox build` once before using `--no-build`.
   Check the selected engines in a new session as shown below.

## Start a session

For a new setup, run `sandbox init --runtime microsandbox` on the host.
For this example, select **Docker** and **Podman** under **Tools > Container tools**.
Docker is preselected for a fresh Microsandbox setup.
For an existing setup, set `runtime = "microsandbox"` above all tables in your [user configuration](CONFIGURATION.md#paths).

On the host, from the project directory:

1. Run `sandbox doctor` to check your user settings and local runtime.
2. Run `sandbox config`.
   Review the project files and resolved mounts before accepting a [trust prompt](PROJECTS.md).
   Check the merged builder, privileges, engines and network mode.
3. Run `sandbox` to open a shell.
   The first start can build and import an image.
   Large transfers can take several minutes.
   Sandbox reports the current step and elapsed time every 15 seconds.

In the guest shell, check the login and both engine modes:

```bash
id
printf '%s\n' "$HOME"
docker info --format '{{json .SecurityOptions}}'
docker compose version
podman info --format '{{.Host.Security.Rootless}}'
```

Expect `sandbox`, `/home/sandbox`, a Docker security option containing `rootless`, and `true` from Podman.
With a reviewed Compose project, run `docker compose up -d` and use `podman run` in the same shell while the services run.
Each engine needs its own images.
Allow the registry and download hosts for pulls.
Use `docker compose down` when finished.

## Select guest engines

Microsandbox starts Docker and Podman in rootless mode if you select them in `sandbox init`.
If you select neither, Sandbox skips the engine disk.
Docker includes BuildKit and Compose.

Only the [user Dockerfile](LAYERED-IMAGES.md#install-guest-tools) selects engines and their modes.
Use a single-line `RUN sandbox-install-engines ...` command with literal tool names and optional version pins.
List each engine once, in any order.
For example, to run rootless Docker and rootful Podman:

```dockerfile
RUN sandbox-install-engines docker podman-rootful
```

Use `docker-rootful` or `podman-rootful` to run either or both engines as root.
Each requires `guest_root = true` under `[runtimes.microsandbox]` in your user `config.toml`.
This gives **all** processes running as `sandbox`, including scripts and hooks, passwordless sudo.
It does not change the login or elevate engines without the `-rootful` suffix.

After changing the installer command, run `sandbox build` on the host.
A mode change can select a different [persistent engine disk](PERSISTENCE.md#microsandbox-engine-data).
Sandbox waits for all selected engines before `container.start` hooks.
If an engine is missing or fails, startup fails instead of switching modes.
Do not assume nested containers have individual CPU or memory limits.

## Run a nested VM

Use this only on a host that supports nested virtualization.
Review the [risks of guest access to `/dev/kvm`](SECURITY.md#microsandbox-privileges) first.
The option defaults to `false`.
A trusted project can turn it off but cannot grant it.

1. [Install the `microsandbox` tool](LAYERED-IMAGES.md#install-guest-tools) in your user image.
   The standalone Linux CLI at `/usr/local/bin/msb` finds its matching firmware in `/usr/local/lib`.
2. In your user `config.toml`, add `nested_virtualization = true` to `[runtimes.microsandbox]`.
   You do not need `guest_root`.
   If you want only `msb`, deselect Docker and Podman in `sandbox init`.
3. Start a new workspace and check the device and CLI as `sandbox`:

   ```bash
   test -r /dev/kvm && test -w /dev/kvm && msb --version
   ```

The command prints the CLI version only if the guest user has read and write access to `/dev/kvm`.
It does not test a nested boot.

An isolated test on an M3 Max with `msb` 0.8.5 and `--nested-virt=true` booted Alpine inside a Debian slim VM.
This test did not use a Sandbox workspace.
The flag belongs to `msb`, not the Sandbox CLI.

## Choose an image builder

The builder creates the workspace image, not the containers you run inside it.
Keep the generated literal `FROM sandbox-base` or `FROM sandbox-user` parent in your [Dockerfiles](LAYERED-IMAGES.md).
A matching verified import needs no builder on an ordinary start.
`sandbox --no-build` requires that import.
Use `sandbox build` after changing a Dockerfile.

Set `builder` under `[runtimes.microsandbox]`:

- `"auto"` (default) prefers a ready local builder with a matching image, then the one with the most cached parent layers.
  Podman wins ties.
  If neither local builder is ready, Sandbox uses a disposable builder VM.
- `"docker"` or `"podman"` requires that local builder when a build or export is necessary.
  Start it yourself first.
  Sandbox does not select remote endpoints or retry a failed build with another builder.
- `"vm"` skips host builder discovery.
  The disposable builder disables nested virtualization.
  It permits DNS through the VM resolver and public TCP connections on ports 80 and 443.
  It streams build output to your terminal unless you use `--silent`.
  For stages with build secrets, it shows elapsed time instead of raw output.
  It does not inherit host registry credentials or keep its writable build cache.
  Use a configured local builder for private registries or other ports.

Neither the workspace allowlist nor `--full-network` controls image builds.
Only give build secrets to Dockerfiles you trust.

## Plan disk space

The defaults are `cpus = 4`, `memory = "4G"`, `root_disk = "4G"` and `container_engine_disk = "6G"`.
Use 1 to 255 CPUs and positive whole sizes in `M` (MiB) or `G` (GiB).

Sandbox includes a **5 GiB reserve** in its estimates for each filesystem it checks.
If a check fails, the error shows the required space, available space and how much more to free.

- A fresh workspace with engines needs **15 GiB free** on a single filesystem at launch: 4 GiB root, 6 GiB shared engine capacity and the reserve.
  With no engines, the workspace skips the engine disk.
- A cold disposable builder checks for about **13.1 GiB free** with defaults before export.
  Its separate data disk uses `container_engine_disk` even with no guest engines.
  It must fit the build cache, image and uncompressed export together.
- Before exporting a local image, Sandbox checks for three times the final image size plus the reserve.
  For example, a 6 GiB image needs **23 GiB free** to pass that check.
  Podman exports compressed OCI layers to reduce temporary disk use.
  Import still needs space to expand the layers.
  Sandbox checks for twice the larger of the image size and the archive size, plus the reserve.
  The host builder and VM store can retain separate image copies.
  Disk limits do not cover host mounts or the image store.

Projects that start at the same time can reuse the same image import.
Each running VM can still grow to its own disk limits, so allow space for all active workspaces.
These checks do not guarantee that the reserve will remain available.
Temporary files and converted layers can together exceed the import estimate.
If space runs low, stop and check the affected filesystem before retrying.

## Sessions and cleanup

Use `sandbox status --json` on the host to check which sessions share a VM.
Each attached session uses a private, authenticated VSock route for host commands, clipboard and eligible IDE connections instead of a host TCP listener.
If all 16 routes are busy, close a session and retry.
Closing one route does not isolate the remaining sessions from other processes in the guest.

Exit the final shell and wait for the idle period and shutdown hooks.
Use `sandbox status` to check that the VM is no longer running.
To interrupt all sessions in the current project, use `sandbox stop`.
Forced removal after a shutdown timeout can lose unflushed writes, even on a [persistent engine disk](PERSISTENCE.md#microsandbox-engine-data).

Run `sandbox clean` with Microsandbox still selected to check for stopped VMs, stale session resources and obsolete managed images.
This does not empty the VM store or delete persistent engine disks.
Review [cleanup options](UPDATES.md#cleanup) before deleting any other data.
Restore your previous `runtime` value or remove it to return to automatic selection.
