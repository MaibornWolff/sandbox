# Workspace runtimes

Sandbox supports [Docker](https://docs.docker.com/engine/install/), [Podman](https://podman.io/docs/installation), [Apple `container`](https://github.com/apple/container) and [Microsandbox](MICROSANDBOX.md).

Install and start one supported runtime before running `sandbox doctor`.

- macOS or Linux: Docker, including Docker with [Colima](https://colima.run/) or [Rancher Desktop](https://rancherdesktop.io/), or Podman.
- Windows: Rancher Desktop with the [Windows Subsystem for Linux 2 (WSL2)](https://learn.microsoft.com/en-us/windows/wsl/install) backend, or Podman.
- Apple `container`: Apple silicon, macOS 26 or newer, and `container` 1.4.1 or newer.
  Start it with `container system start`.

If you do not select a runtime, Sandbox checks the runtimes in this order: Docker, Podman, Apple `container`.
It selects the first runtime that is running.
If no runtime is running, it selects the first installed runtime.
Sandbox checks Apple `container` only on macOS.
Each check stops after 5 seconds and then counts the runtime as not running.
To select one explicitly, run `sandbox init` and select it in the runtime prompt, or use `sandbox init --runtime <id>`.
You can also add this to your user configuration:

```toml
runtime = "podman"
```

The runtime IDs are `"docker"`, `"podman"`, `"apple-container"` and `"microsandbox"`.
Docker-compatible tools still use Dockerfile syntax when the selected runtime is not Docker.

`sandbox status` uses only the runtime from your user configuration.
It ignores `runtime` in a project configuration and does not ask you to trust a project configuration.
If you set `runtime` only in a project configuration, also set it in your user configuration.

Run `sandbox doctor` to check runtime availability and configuration.
See [Apple runtime settings](APPLE-CONTAINER.md) for DNS and resource defaults.

## Local VM

[Microsandbox](MICROSANDBOX.md) requires hardware virtualization and a [host provider](MICROSANDBOX.md#install-the-host-provider).
Use `sandbox init --runtime microsandbox` or set `runtime = "microsandbox"` in your user configuration.
A project cannot switch to or from this runtime.
Sandbox does not check it during automatic selection or switch to another runtime if the VM fails.

## Windows paths

Sandbox converts Windows paths such as `C:\\Users\\...` to runtime-compatible paths.
Use paths that your selected runtime can share.
See [mounts](MOUNTS.md) if the agent needs files outside the project.
