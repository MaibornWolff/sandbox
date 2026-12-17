# Microsandbox

Use Microsandbox to run your workspace in a local virtual machine (VM).
You can run Docker and Podman inside it without sharing a host engine socket.
The host needs hardware virtualization.

## Start a session

- **New setup:** Run `sandbox init --runtime microsandbox` on the host.
- **Existing setup:** Set `runtime = "microsandbox"` above the first table in your [user configuration](CONFIGURATION.md#paths).

Homebrew and standalone installations download and verify the VM provider on first use.
If you install Sandbox with npm, keep optional dependencies enabled.

From your project directory, run:

```bash
sandbox doctor    # Check the host provider
sandbox config    # Check the runtime, engines and network access
sandbox           # Open a shell in the VM
```

## Select guest engines

In `sandbox init`, choose **Tools > Container tools**.
Select Docker, Podman, both or neither.
Docker includes BuildKit and Compose.
Both engines run without root privileges by default.

For an existing setup, run [Sandbox Assist](ASSIST.md) **on the host**.
Replace `Docker` with `Podman` or `Docker and Podman` as needed:

```bash
sandbox assist "Set up rootless Docker inside my Microsandbox VM. Check the host provider, set runtime in my user config and update the sandbox-install-engines line in my user Dockerfile. Preserve my other tools and version pins. Show me the diff before rebuilding."
```

For [manual setup](LAYERED-IMAGES.md#install-guest-tools), edit the user Dockerfile.
After you approve the changes, run `sandbox build` on the host and open a new session.
Inside the VM, check the engines you selected:

```bash
docker info --format '{{json .SecurityOptions}}'  # Includes rootless
podman info --format '{{.Host.Security.Rootless}}' # Prints true
```

- **Pull images:** [Allow the registry and download hosts](NETWORK-FIREWALL.md#microsandbox-network-access).
- **Keep images:** Enable [engine persistence](PERSISTENCE.md#microsandbox-engine-data).
- **Run as root:** Use `docker-rootful` or `podman-rootful` and set `guest_root = true` under `[runtimes.microsandbox]`.
  This grants [passwordless sudo](SECURITY.md#microsandbox-privileges) to all workspace processes.

## Choose an image builder

The builder creates the workspace image.
It is independent of the engines you run inside the VM.
Set `builder` under `[runtimes.microsandbox]` in your user configuration:

| Value | When to use it |
| --- | --- |
| `"auto"` (default) | Reuse a local Podman or Docker cache, or build in a temporary VM if neither engine is ready. |
| `"podman"` or `"docker"` | Require that local engine, for example to use private registry credentials. |
| `"vm"` | Build without a host engine. The builder allows DNS and public web traffic on ports 80 and 443. |

Workspace network settings do not apply to builds.
Use `sandbox --no-build` to start only if a matching image is already available.

## Set resource limits

These are the defaults in `{config}/config.toml`:

```toml
[runtimes.microsandbox]
cpus = 4
memory = "4G"
root_disk = "16G"
bind_mount_quota = "128G"
persist_disk = "20G"
container_engine_disk = "24G"
```

Use 1 to 255 CPUs and whole sizes in `M` (MiB) or `G` (GiB).
A project can lower a user limit but cannot raise or remove it.
Run `sandbox config show` to check the effective limits.

- `root_disk` limits files on the VM’s root filesystem. Increasing it does not give mounted directories more space.
- `bind_mount_quota` limits growth on **each writable host mount** separately, including the project, persistent dependency directories and caches. Set it to `"16G"` to allow 16 GiB of growth per mount. Existing files do not count against the allowance. A new VM starts with a fresh allowance.
- `persist_disk` sets the capacity of each new [persistent data disk](PERSISTENCE.md#disk-storage). It does not resize existing disks.
- `container_engine_disk` limits the disk shared by both guest engines. The temporary builder also uses this setting for its own storage.

**Host storage can still fill up.** Mounts share the available host space, even when `df` inside the VM shows a larger allowance.
As with Docker and Podman, `bind_mount_quota = "unlimited"` lets a mount exhaust host storage.
[Microsandbox 0.8.5](https://github.com/microsandbox/microsandbox/blob/v0.8.5/sdk/rust/lib/runtime/spawn.rs) requires a numeric bind quota, so Sandbox uses its maximum for `"unlimited"` (4 PiB minus 1 MiB).

Sparse disks use host space as the VM writes data.
Sandbox checks the estimated space for VM setup and image transfers, not the full disk limits.
Keep enough free host space for your workload.
