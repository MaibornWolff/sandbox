import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";

const project = ["--project", "--tools", "composer"];

const config = ".sandbox/config.toml";

const custom = '# Keep\nallow_network = ["private.example"]\n';

test("explicit project setup waits for review before writing any file", async () => {
  await using app = await setupSandboxAppTest();
  app.project.writeConfig(custom);
  const result = await app.cli.run("init", ...project);
  expect(result.exitCode).toBe(2);
  expect(result.stdout).toContain("--add-missing");
  expect(app.workspace.readProjectFile(config)).toBe(custom);
  expect(
    app.workspace.projectFileExists(".sandbox/docker/Dockerfile"),
  ).toBeFalse();
});

test("adding requirements preserves custom settings and a hand-written Dockerfile", async () => {
  await using app = await setupSandboxAppTest();
  app.project.writeConfig(custom);
  const dockerfile = ".sandbox/docker/Dockerfile";
  app.project.writeDockerfile("FROM custom");
  const result = await app.cli.run("init", ...project, "--add-missing");
  expect(result.exitCode).toBe(0);
  const updated = app.workspace.readProjectFile(config);
  expect(updated).toContain("private.example");
  expect(updated).toContain("repo.packagist.org");
  expect(app.workspace.readProjectFile(dockerfile)).toBe("FROM custom");
});

test("JSON review binds per-file approval to the reviewed contents", async () => {
  await using app = await setupSandboxAppTest();
  const { input, run, reject } = await contractClient(app);
  const first = await run("init", "--project", "--tools", "node");
  const [path, dockerfile] = first.created as string[];
  if (!path || !dockerfile) throw new Error("Expected generated files");
  writeFileSync(path, custom);
  const args = [...project, "--review"];
  const plan = await input("init", "init-files", ...args);
  expect(JSON.stringify(plan)).not.toContain("private.example");
  expect(readFileSync(path, "utf8")).toBe(custom);
  const approval = [
    ...args,
    "--apply",
    String(plan.hash),
    "--add-missing",
    "config",
    "--overwrite",
    "dockerfile",
  ];
  writeFileSync(path, `${custom}# changed\n`);
  await reject("init", "changed", ...approval);
  expect(readFileSync(dockerfile, "utf8")).toContain("# Tools: node");
  writeFileSync(path, custom);
  await run("init", ...approval);
  expect(readFileSync(dockerfile, "utf8")).toContain("# Tools: composer");
  expect(readFileSync(path, "utf8")).toContain("private.example");
  expect(readFileSync(path, "utf8")).toContain("repo.packagist.org");
});
