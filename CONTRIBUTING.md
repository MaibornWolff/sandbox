# Contributing

Thank you for contributing to Sandbox.

## Before You Start

- Search existing issues and pull requests.
- Open an issue before you make a large behavior or architecture change.
- Report security vulnerabilities through the process in [SECURITY.md](SECURITY.md).

## Development

Install Bun, Node.js 24, and Docker or Podman. Then install the dependencies:

```bash
bun install
```

To test a standalone build, run `bun run build:native` and use the executable path it prints.

During development, select checks by name, for example `bun check typecheck lint` or `bun check test`.
Use `bun check tests` for both test suites.
Run `bun run spacing --fix` to add missing blank lines between top-level declarations and between tests.
The runner builds required files before tests.

Run the complete local check before you submit a pull request:

```bash
bun check
```

Worktrees share successful results in `check-cache` under Git's common directory.
Use `--dry-run` to preview the checks, `--verbose` to inspect cache decisions, or `--force` to rerun selected checks.
If the runner reports an unclassified file, add a glob in `scripts/check.config.ts` and assign its group to every check that reads it.

`bun install` installs the pre-commit hook, which runs `bun check`.
Continuous integration (CI) runs `bun check`, the shell script tests, and the end-to-end tests, and it fails when a check changes a tracked file.

Run the shell script tests when your change affects files in `docker/`. They need `sh`, `bash`, and `zsh` on the host:

```bash
bun run test:shell
```

Run the end-to-end tests when your change affects container behavior:

```bash
bun run test:e2e
```

For test design, use the repository's [test-writing skill](.agents/skills/test-writing/SKILL.md).
For architecture and ownership, read the [architecture guide](contributing/ARCHITECTURE.md).
For merge gates and repository settings, read [CI and dependency updates](contributing/CI.md).

## Changes

- Add a failing test before you fix a bug.
- Add tests for new behavior.
- Update user documentation when behavior changes.
- Add user-visible changes to `CHANGELOG.md` under `Unreleased`. Include migration steps for breaking changes.
- Keep commits focused.
- Use conventional commit messages such as `feat: add command` or `fix: preserve exit code`.

## Dependency Updates

Renovate is the only bot that opens dependency update pull requests. GitHub
Dependabot security alerts stay enabled. Routine npm updates share one pull
request. GitHub Actions updates share a separate pull request, including major
versions. Major npm, container image, and runner updates need approval in the
Dependency Dashboard before Renovate opens a pull request.

Keep `typescript` on TypeScript 5. The check scripts and dependency-cruiser use
its JavaScript compiler API. Build and type-check commands use the separate
`typescript-native` alias for the TypeScript 7 native compiler. This separation
lets dependency-cruiser update without a package patch. Run the Docker and
Podman end-to-end jobs before you accept a runner image update.

## Releases

Use the [Release workflow](.github/workflows/release.yml) to test or publish a release.
If publication fails, retry the same run without rebuilding the candidate.

## Pull Requests

Describe the problem and the solution. Include the commands that you used to validate the change. A maintainer must review the pull request before merge.

By submitting a contribution, you agree that it can be released under the [BSD 3-Clause License](LICENSE).
