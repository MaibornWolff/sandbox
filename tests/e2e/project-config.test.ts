import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  cleanupProject,
  createTempProject,
  writeProjectFile,
} from "./utils/project.js";
import { createSandbox, type SandboxInstance } from "./utils/sandbox.js";

let project: string;

let sandbox: SandboxInstance;

beforeAll(async () => {
  project = await createTempProject("project-config");
  sandbox = createSandbox({ cwd: project });
  const template = await readFile(
    new URL("../../templates/project-config.toml", import.meta.url),
    "utf8",
  );
  await writeProjectFile(project, ".sandbox/config.toml", template);
});

afterAll(async () => {
  await cleanupProject(project, sandbox);
});

test("the project template keeps .sandbox read-only in a writable workspace", async () => {
  const result = await sandbox.run(
    "sh",
    "-ec",
    "touch project-file; test -r .sandbox/config.toml; ! touch .sandbox/new-file",
  );
  expect(result.exitCode, result.stderr).toBe(0);
});
