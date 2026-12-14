# Workspace End-to-End Tests

These tests verify behavior that requires a real container or VM boundary. They do not repeat complete command or business-rule matrices.

## Prerequisites

Install these dependencies:

- Docker, Podman, Apple `container` 1.4.1 or newer, or [Microsandbox](../../docs/MICROSANDBOX.md)
- macOS 26 or newer for Apple `container`
- Node.js 24.22.1 or a later Node.js 24 release
- GNU `timeout` or `gtimeout`
- util-linux `script` on Linux, or the built-in BSD `script` on macOS
- Git
- Python 3.9 or newer on Linux or macOS for the Podman attached-session test

Allow outbound Domain Name System (DNS) and secure Hypertext Transfer Protocol (HTTPS) traffic for network and tool-installation fixtures.

Run the suite on a host that can create container images, containers, networks, and volumes:

```bash
bun run test:e2e
```

The command runs the core container-boundary suite. It creates a temporary runtime package and builds the command-line interface (CLI) directly into that package. All tests use this immutable snapshot.

Slow tests, including PHP and Devbox installation and long-running host command escape, are separate and require an explicit command:

```bash
bun run test:e2e:extended
```

The extended command runs only `tests/e2e-extended/`. It does not run as part of `bun check`, `bun test:e2e`, or any CI trigger, including manual CI runs. To run an extended file against an existing CLI, set `SANDBOX_E2E_EXTENDED=1` explicitly.

Run the long-running host command regression on its own:

```bash
SANDBOX_E2E_EXTENDED=1 bun test tests/e2e-extended/host-command-escape.test.ts \
  --test-name-pattern 'quiet host command' --timeout 120000
```

To test a standalone release, extract the full archive and pass `--binary /absolute/path/to/bin/sandbox` to `bun run test:e2e`.
The executable must stay with its bundled files.
The isolated clipboard fixture still uses the interpreted CLI to inject a test clipboard.
For Microsandbox release archives, the runner installs the checkout's provider in the test data directory.
The archive verifies the provider checksum.

Tests use the runtime selected in your global user configuration by default. `SANDBOX_CONFIG_DIR` and platform config paths work as they do in the CLI. Only the runtime selection is copied into the isolated test configuration. Project configuration and other user settings are not copied. If no user runtime is selected, the CLI uses its normal runtime auto-detection.

Select a runtime explicitly with `bun run test:e2e:docker`, `bun run test:e2e:podman`, `bun run test:e2e:apple-container` or `bun run test:e2e:microsandbox`.
Use `--file` and `--test-name-pattern` to build a fresh snapshot and run a single case:

```bash
bun run test:e2e:podman --file network.test.ts --test-name-pattern 'allowed domain resolves via DNS'
```

Run the test command directly to test an existing CLI:

```bash
SANDBOX_BIN=/absolute/path/to/main.js bun test --timeout 30000 tests/e2e/
```

Set `SANDBOX_TEST_TMP` to use another runtime-shared temporary directory. The default directory is `test-tmp/e2e` in the repository.

## Microsandbox

Run these commands on a host with hardware virtualization and the optional npm dependencies installed:

```bash
bun run test:e2e:microsandbox
bun run test:e2e:microsandbox --file stdin.test.ts
```

The runner creates a private VM store and Sandbox data directory for each run.
Use the runner instead of `bun test` so the tests cannot use your normal VM store.
The [image builder](../../docs/MICROSANDBOX.md#choose-an-image-builder) can use your local Docker or Podman image cache.
Allow space for image transfers and [VM disks](../../docs/MICROSANDBOX.md#set-resource-limits).
The core suite tests the host network policy directly instead of looking for a guest proxy or DNS daemon.
To check the installed SDK, trust and cold imports without starting a VM, use `--file microsandbox.test.ts`.

The extended engine test uses a fresh store in `/tmp` and a 12 GiB engine disk.
Sandbox checks free space before each build, transfer and VM start.
Allow at least 21 GiB free after the image import for the workspace disks and reserve.
The test builds an image in a disposable VM, runs Docker Compose and Podman together, and checks session isolation, persistence, network policy and shutdown.

```bash
bun run test:e2e:microsandbox --extended --file microsandbox.test.ts
```

For mixed modes, set `SANDBOX_TEST_ENGINES="docker podman-rootful"` before the command.
Use `SANDBOX_TEST_NESTED=1` only on a host that supports nested virtualization.
To test image reuse on Linux, set `SANDBOX_TEST_ISOLATED_PODMAN_SOCKET` to the absolute path of a disposable Podman socket with its own image store.
Never use your normal socket for that test.

## GitHub Actions

CI runs the core suite in separate Docker and rootless Podman jobs on Ubuntu 26.04. Both jobs build images with the selected runtime. The workflow token permits GitHub downloads during image builds without an anonymous API rate limit.

The Podman job fixes the rootless image-store path because fixtures isolate `HOME`. Without this setting, each fixture rebuilds the base image in a separate store. FUSE overlay supports UID shifting without copying image layers for each user namespace.

Use the CI workflow's manual trigger to run E2E tests on a branch. Pushes to `main` also run E2E tests. Renovate pull requests and pull requests with the `run-e2e` label also run the core suite. Other pull requests run the faster checks only. Branch pushes do not start CI.

Apple containers require a self-hosted Apple silicon runner with macOS 26 or newer. GitHub-hosted macOS runners [do not support nested virtualization](https://docs.github.com/en/actions/reference/runners/github-hosted-runners). The [Apple runtime requirements](https://github.com/apple/container#requirements) also exclude Linux runners. CI therefore tests Docker and Podman only.

## Podman Attached-Session Test

Run this test directly on a Linux or macOS host with a working Podman runtime:

```bash
bun run build
SANDBOX_TEST_RUNTIME=podman bun test tests/e2e/attached-session-shutdown.test.ts
```

## Apple Runtime Selection

The test harness copies only the runtime selection from your global user configuration. All other test configuration stays isolated. Select Apple and its DNS mode explicitly when required:

```bash
SANDBOX_TEST_RUNTIME=apple-container \
SANDBOX_TEST_APPLE_DNS=host \
SANDBOX_E2E_APPLE=1 \
SANDBOX_E2E_APPLE_HOST=1 \
bun run test:e2e
```

`SANDBOX_TEST_APPLE_DNS` accepts `default`, `host`, or `host-ipv6`. If you omit it, the runtime default applies. This selector does not change the product default.

`SANDBOX_E2E_APPLE=1` enables the Apple no-build and exact host-alias tests. These tests use the DNS mode selected by the test harness. Provider-specific selection and readiness logic use deterministic tests. The E2E suite does not require the host IPv6 DNS proxy.

For a focused test, build the CLI first and run only the required file or test name:

```bash
SANDBOX_TEST_RUNTIME=apple-container SANDBOX_TEST_APPLE_DNS=host \
bun test --timeout 30000 tests/e2e/network.test.ts \
  --test-name-pattern 'allowed domain resolves via DNS'
```

## Apple Host DNS Regression

The host DNS regression requires Apple `container` on macOS 26 or newer. It uses the primary macOS DNS server, not the runtime DNS proxy. If the shared builder uses a different resolver, wait for active builds to finish before you stop it. The test does not stop an active builder automatically.

After you build the CLI, run the focused test:

```bash
SANDBOX_E2E_APPLE_HOST=1 bun test tests/e2e/apple-host-dns.test.ts
```

The test installs and executes just, fetches the mise signing key through restricted guest DNS, and checks that direct public DNS is blocked.

## Fixture Rules

- Create one temporary project for each test file.
- Call `cleanupProject()` after the tests in the file.
- Do not run a scenario against the repository project.
- Use the isolated user configuration from the test harness.
- Trust only the project configuration that the test harness creates.
- Keep built images between tests to reuse the image-layer cache.

External fixtures are part of the tested boundary. The network tests require their declared public domains and DNS records. The mise and PHP tests require equivalent package sources and generated Dockerfiles. Investigate a fixture failure before you replace the fixture.

## Clipboard Qualification

`clipboard.test.ts` uses a native clipboard fixture that reads and writes files. It does not read or replace the real host clipboard.

The separate host metadata test requires `SANDBOX_APPROVE_HOST_CLIPBOARD=1`. Set this variable only after approval for host clipboard access. This test reads supported-format metadata. It does not publish content or qualify native image conversion.

Do not use the isolated tests as evidence that native clipboard support is qualified.

## Boundary Inventory

- `container-settings.test.ts`: existing and missing mount-mode and copy-mode settings, ownership, IDE bridge readiness, synchronization, and atomic replacement
- `container-start-signals.test.ts`: interrupt and termination signal behavior through the host CLI, runtime CLI, and container entrypoint
- `runtime-package.test.ts`: read-only runtime caches, unchanged tool images after runtime edits, concurrent starts, and active-session version isolation
- `init-mise.test.ts`: mise image build and tool installation
- `mounts-symlink.test.ts`: symbolic-link resolution and read-only bind mounts
- `network.test.ts`: proxy and DNS enforcement, full-network mode, and diagnostics
- `persistence.test.ts`: persistent data after container recreation
- `pid1-lifecycle.test.ts`: concurrent sessions, orphan process cleanup, signals, and idle shutdown
- `ports.test.ts`: a container HTTP service published on a host port
- `readonly-workspace.test.ts`: read-only project mount enforcement
- `security.test.ts`: controlled host service, explicit proxy denials, local DNS denial, firewall observations, privilege, filesystem, and mount-isolation boundaries
- `stdin.test.ts`: piped standard input and a real pseudo-terminal

Use the deterministic application harness for exhaustive business rules and state combinations. Test matching rules and credential lifetime below E2E. Runtime-cache publication uses independent Node processes and a real shared filesystem.

The explicit extended suite retains PHP/Composer installation, the Nix/Devbox login-shell and launcher checks, and the quiet eight-second host command regression.
