# Architecture

Read this guide when changing Sandbox's boundaries or lifecycle.
For setup and configuration, use the [user guides](../docs/README.md).

## Boundaries

Sandbox has a host CLI and tools that run inside a workspace container or local VM.

```mermaid
flowchart LR
  CLI[Host CLI] --> Runtime[Workspace runtime]
  Runtime --> Agent[Workspace session]
  Project[Exposed host files] <--> Agent
  Agent --> Network[Network policy]
  Network --> Services[Allowed services]
  Agent <-->|Attached sessions only| Bridge[Host bridge]
  Bridge --> Commands[Allowed host commands]
  Bridge <--> Clipboard[Host clipboard]
```

The host CLI reads configuration, checks project trust, selects images, prepares storage, and opens sessions.
Container runtimes install firewall rules inside the container before readiness.
For Microsandbox, the host enforces the network policy outside the VM.
Agent commands run as the non-root Sandbox user.

The authenticated, encrypted host bridge exists for attached sessions.
Host-command and clipboard permissions are separate capabilities.
It is an explicit host access path, not part of filesystem isolation.
See [security](../docs/SECURITY.md).

## Code ownership

Dependencies point inward:

- `src/apps/`: executable composition roots for the host CLI and container tools.
- `src/modules/`: product workflows and their APIs.
- `src/platform/`: process, filesystem, runtime, terminal, and other technical boundaries.
- `src/shared/`: pure product-independent helpers.

Components expose public APIs through `index.ts`.
Modules do not call runtime binaries directly.
The container-runtime adapters own runtime-specific commands, SDK access, image transfer and storage behavior.
Runtime selection returns separate execution and image builder interfaces.
When the stores differ, the image workflow checks for a verified import before it asks for a builder.
The adapter transfers the final image, not the builder socket or writable cache.
See [repository guidance](../AGENTS.md) for dependency and ownership rules.

## Configuration, images, and data

[Configuration](../docs/CONFIGURATION.md) separates built-in defaults, user preferences, project requirements, and one-run overrides.
Sandbox resolves project mounts before checking trust so the approval covers the requested access.
It checks trust before project files affect access or builds.
See the [security model](../docs/SECURITY.md#project-trust-and-external-mounts) for the intended boundary.

Every runtime uses the same [image layers](../docs/LAYERED-IMAGES.md): `sandbox-base`, an optional `sandbox-user` and an optional project image.
A changed parent invalidates child layers.
Every project inherits the user layer when one exists.
The base provides the engine installer, `sudo` and Tini.
The user Dockerfile selects installed tools and versions, not VM privileges or running services.

Runtime program files are delivered separately from tool images.
The host caches a versioned, content-identified package and mounts it read-only.
Runtime-only changes select a new compatible container without rebuilding tool images.
Active sessions keep their existing runtime package.

Host data has distinct lifetimes:

- Project and additional mounts expose selected host paths directly.
- Persistent storage retains container data after removal.
- Shared settings use writable mounts or startup copies.
- Other container data is disposable.

See [mounts](../docs/MOUNTS.md), [persistence](../docs/PERSISTENCE.md), and [shared settings](../docs/SETTINGS-SYNC.md) for the user-visible contracts.

## Session lifecycle

1. Merge configuration and check trust.
2. Select or build the tool image.
3. Prepare runtime files, mounts, and storage.
4. Reuse a compatible running container or start one.
5. For a new workspace, enforce the network policy, apply copied settings, and wait for required services.
6. Run `container.start` hooks before publishing readiness.
7. Open the attached session bridge and enabled clipboard access, then run `session.start` hooks.
8. Run the attached command as the non-root user.
9. End the attached session before closing its capabilities.
10. On graceful container shutdown, close readiness and stop active sessions before running `container.stop` hooks.
11. Synchronize new mount-mode settings before the container exits.

Concurrent sessions can share one container.
They are not separate security domains.
Reuse depends on configuration, image identity, and runtime content.
Session-only environment and hook changes do not prevent reuse.
The trusted container hook plan is fixed at boot and is part of the container reuse identity, not the tool image identity.

The container entrypoint owns container events.
The host session workflow owns session events and cleanup.
See [lifecycle hooks](../docs/CONFIGURATION.md#lifecycle-hooks) for configuration.

## Local VM lifecycle

For [Microsandbox](../docs/MICROSANDBOX.md), the host serializes workspace startup by project and rechecks approval before reuse.
Projects share an image transfer lock while importing or cleaning images.
A waiting project checks the cache again before exporting, and a cache hit does not wait for unrelated imports.
The Sandbox name is a discovery alias.
Operations target the physical VM ID returned at launch.
The adapter checks the active image, mounts, network policy and resources against the launch plan.

The user Dockerfile selects Docker and Podman and their modes.
The guest supervisor owns the VM lifetime and starts these engines before startup hooks.
Guest sudo and nested virtualization affect VM reuse, not tool image identity.
The guest Linux `msb` CLI runs on demand, independently of the host SDK and the workspace image builder.
The disposable builder does not receive nested virtualization.
Each attached CLI owns an authenticated VSock route and revokes it on departure.
The VM can outlive that CLI while other sessions remain.

After the last session and idle period, the supervisor runs shutdown hooks, stops engines, synchronizes settings and flushes engine storage before exit.
The host reconciles verified leftovers independently of guest cooperation.
Persistent engine storage has a separate single-writer lifetime from the VM and named directories.

Keep detailed adapter behavior in its owning code and tests.
For test design when changing lifecycle or external boundaries, use the [test-writing skill](../.agents/skills/test-writing/SKILL.md).
