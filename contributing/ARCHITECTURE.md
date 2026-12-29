# Sandbox architecture

Sandbox separates the decision to grant access from the code that uses it.
The host CLI checks what the user approved.
A runtime creates the workspace, where agents and project tools run.

```mermaid
flowchart TD
  subgraph Host
    Config[User and project settings] --> CLI[Sandbox CLI]
    CLI -->|Approved workspace| Runtime[Runtime adapter]
    CLI -->|Session permissions| Bridge[Host bridge]
    Builder[Image builder] -->|Tool image| Runtime
  end
  subgraph Workspace
    Supervisor[Supervisor] --> A[Session A]
    Supervisor --> B[Session B]
  end
  Runtime -->|Start or reuse| Supervisor
  A <-->|Allowed host requests| Bridge
  B <-->|Allowed host requests| Bridge
```

## What the host decides

A project can ask for host files, network access and commands.
Sandbox resolves mounts before it asks for [project approval](../docs/SECURITY.md#project-trust-and-external-mounts).
Approval covers the actual access, so changing a symlink target can require a new decision even when the configuration text stays the same.

The runtime adapter translates that decision into a container or a virtual machine (VM).
Containers enforce network rules inside the workspace.
Microsandbox enforces them on the host so that tools with root access in the VM cannot change those rules.

## Why building and running are separate

The image builder supplies the [tools](../docs/LAYERED-IMAGES.md).
The runtime runs them.
Docker and Podman can build a Microsandbox image without giving the workspace access to their host sockets.
A verified image can start even when the builder is offline.

Sandbox ships its own runtime code separately from the tools.
Updating the CLI can replace a workspace without reinstalling its toolchain or disrupting an active session.

## What sessions share

A workspace owns services, mounts and [persistent data](../docs/PERSISTENCE.md).
Its supervisor starts services before it accepts commands and stops them after the last session leaves.
A change that affects all sessions, such as a new mount, requires a compatible workspace.

The host resolves persistence paths and their sharing scope before launch.
The runtime owns disk allocation and cleanup, including project disks whose paths no longer match the configuration.
Each runtime mounts one native volume directly at each disk target.

Each attached CLI owns one command, its environment and its access to the host bridge.
Closing the CLI ends that access without closing other sessions.
Sessions still share a user and filesystem.
Use separate workspaces when processes must not see each other's data.

Choose [hooks](../docs/CONFIGURATION.md#lifecycle-hooks) by lifetime:
Start a shared database with `container.start`, but set up a per-command helper with `session.start`.

## Where changes belong

- `src/apps/` connects the host CLI and guest tools to their dependencies.
- `src/modules/` owns user workflows and decisions such as trust, image selection and reuse.
- `src/platform/` implements those decisions with runtime adapters, files, processes and other system services.
- `src/shared/` contains helpers that need no Sandbox or system context.

Keep runtime commands and SDK calls in `src/platform/container-runtime/`.
See the [repository rules](../AGENTS.md) for dependency boundaries and the [test-writing skill](../.agents/skills/test-writing/SKILL.md) for test selection.
