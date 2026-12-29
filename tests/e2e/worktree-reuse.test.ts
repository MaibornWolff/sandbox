import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { $ } from "bun";
import {
  cleanupProject,
  createTempProject,
  writeProjectFile,
} from "./utils/project.js";
import { createSandbox, type SandboxInstance } from "./utils/sandbox.js";

let project: string;

let sandbox: SandboxInstance;

beforeAll(async () => {
  project = await createTempProject("worktree-reuse");
  sandbox = createSandbox({ cwd: project });
  const repo = join(project, "repo");
  await $`git init -q ${repo}`;
  await $`git -C ${repo} -c user.name=Test -c user.email=test@example.com -c core.hooksPath=/dev/null commit -q --no-gpg-sign --allow-empty -m initial`;
  await $`git -C ${repo} -c core.hooksPath=/dev/null worktree add -q --detach ../feature`;
  const build = await sandbox.build();
  expect(build.exitCode, build.stderr).toBe(0);
});

afterAll(async () => {
  await cleanupProject(project, sandbox);
});

test("reuses the project container from a sibling Git worktree", async () => {
  const first = sandbox.start([
    "run",
    "--",
    "sh",
    "-ec",
    "touch /tmp/worktree-reuse; echo ready-for-worktree; while [ ! -f release ]; do sleep 0.1; done",
  ]);
  try {
    await first.waitForOutput("ready-for-worktree");
    const worktree = join(project, "feature");
    const second = await sandbox.exec(
      ["run", "--", "sh", "-ec", "pwd; test -f /tmp/worktree-reuse"],
      { cwd: worktree },
    );
    expect(second.stdout.trim()).toBe(worktree);
    expect(second.exitCode, second.stderr).toBe(0);
  } finally {
    await writeProjectFile(project, "release", "");
    const result = await first.result;
    expect(result.exitCode, result.stderr).toBe(0);
  }
});
