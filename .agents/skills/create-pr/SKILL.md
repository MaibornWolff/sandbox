---
name: create-pr
description: Create a pull request from the local fork. Use when the user asks to create or open a pull request.
---

# Create a Pull Request

## Workflow

1. Identify whether this change addresses an issue from the conversation, branch, or commits. Confirm the issue number or URL with the user. If the issue is unclear, ask the user for the issue number or URL, or confirm that no issue applies. Omit the `Closes` line when no issue applies.
2. Inspect staged, unstaged, and untracked changes. If relevant uncommitted changes remain, list the affected files and stop. Ask the user when the scope of a change is unclear.
3. Identify the current branch, the fork remote, and the default base branch of `MaibornWolff/sandbox`. Compare the branch with that base and review the commits and diff. Stop if the branch or target is unclear, or if the branch has no changes to propose.
4. Read the [pull request template](../../../.github/pull_request_template.md). Verify that `bun check` passes for the current changes. Note any manual checks not run by CI, such as end-to-end tests, macOS or Windows runs, or startup timings. If a check fails, stop and report the failure.
5. Draft the title and pull request body using the template and the guidelines below. Present the target repository, base branch, head branch, title, and body to the user. Ask for confirmation before creating the pull request.
6. After confirmation, create the pull request against `MaibornWolff/sandbox` from the fork branch. If the branch must be pushed, get explicit confirmation for that push first. Report the pull request URL, or report the error if creation fails.

## Pull Request Body

Write a body that reviewers can skim quickly:

- Keep the required template sections (`Summary` and `Security`) and remove HTML comments and unused optional sections.
- Lead `Summary` with one or two sentences on what changed and why it matters.
- Use short bullets for distinct changes.
- Add inline links to related issues, docs, or CI runs.
- Add a small Mermaid diagram only when it clarifies a flow, state change, or boundary.
- Keep optional template sections only when they give reviewers context not visible in the diff:
  - `## Example`: Before and after CLI output, new flags, error messages, or `sandbox.json` snippets.
  - `## Checks`: Manual checks CI does not run (E2E runs, macOS or Windows tests, or startup timings).
  - `## Trade-offs`: Why you chose this approach over alternatives, and what stays out of scope.
  - `## Migration`: Breaking changes and steps for existing users or configs.

### Example

````markdown
## Summary

Reuse the shared container when concurrent starts collide on the container name.
This prevents startup failures when two sessions start at the same time.

- Keep containers in the `created` state during cleanup.
- Wait up to 10 seconds after a name conflict and reuse the container once visible.
- Add a regression test in `src/modules/sandbox-containers/lifecycle/container-reuse.test.ts`.

```mermaid
flowchart LR
  A[Start] --> B{Name conflict?}
  B -- No --> C[Create container]
  B -- Yes --> D[Wait up to 10s]
  D --> E[Reuse container]
```

Closes #123

## Example

```text
$ sandbox run
Reusing running container sandbox-my-app
```

## Checks

- Verified Docker and rootless Podman E2E in [CI](https://github.com/MaibornWolff/sandbox/actions/runs/12345).

## Security

None
````
