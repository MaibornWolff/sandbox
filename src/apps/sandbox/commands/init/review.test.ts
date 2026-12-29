import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";

const project = ["--project", "--tools", "composer"];

const config = ".sandbox/config.toml";

const custom = '# Keep\nallow_network = ["private.example"]\n';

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

test("adding tool hosts does not mark a Balanced config as Restricted", async () => {
  await using app = await setupSandboxAppTest();
  const { input, run } = await contractClient(app);
  const setup = ["--runtime", "auto"];
  await run("init", ...setup, "--tools", "node");
  const args = [
    ...setup,
    "--tools",
    "python",
    "--network-preset",
    "restricted",
    "--review",
  ];
  const plan = await input("init", "init-files", ...args);
  await run(
    "init",
    ...args,
    "--apply",
    String(plan.hash),
    "--add-missing",
    "config",
  );
  const content = app.workspace.readConfigFile("config.toml");
  expect(content).toContain("# Base network policy: balanced");
  expect(content).toContain("pypi.org");
  expect(content).toContain("*.github.com");
});
