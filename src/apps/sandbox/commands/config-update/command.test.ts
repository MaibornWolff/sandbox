import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";
import { fileSelection, resultSchema } from "./schema.js";

test("global config update requests tools and files before writing config", async () => {
  await using app = await setupSandboxAppTest();
  app.global.writeDockerfile("FROM custom");
  const { input } = await contractClient(app);
  await input("config update", "config-tools");
  await input("config update", "config-files", "--tools", "node");
  expect(app.workspace.configFileExists("config.toml")).toBeFalse();
  expect(app.tui.output()).not.toContain("Trust this project config?");
});

test("config update redacts previews and rejects stale content before writing", async () => {
  await using app = await setupSandboxAppTest();
  const { run, input, reject } = await contractClient(app);
  expect((await run("config update")).configured).toBeFalse();
  app.global.writeConfig('env=["TOKEN=secret"]');
  const preview = fileSelection.parse(
    await input("config update", "config-files"),
  );
  expect(JSON.stringify(preview)).not.toContain("secret");
  expect(app.workspace.configFileExists("docker/Dockerfile")).toBeFalse();
  app.global.writeConfig("readonly=true");
  await reject(
    "config update",
    "Configuration update changed",
    "--apply",
    preview.hash,
    "--files",
    "config,dockerfile",
  );
  expect(app.workspace.configFileExists("docker/Dockerfile")).toBeFalse();
});

test("config update writes only the selected files", async () => {
  await using app = await setupSandboxAppTest();
  app.global.writeConfig("readonly=true");
  const { run, input, reject } = await contractClient(app);
  const { hash } = fileSelection.parse(
    await input("config update", "config-files"),
  );
  await reject(
    "config update",
    "Unknown file ID",
    "--apply",
    hash,
    "--files",
    "invalid",
  );
  const skipped = resultSchema.parse(
    await run("config update", "--apply", hash),
  );
  expect(skipped.files.map((f) => f.action)).toEqual(["skipped", "skipped"]);
  const result = await run(
    "config update",
    "--apply",
    hash,
    "--files",
    "dockerfile",
  );
  expect(result.files).toMatchObject([
    { action: "skipped" },
    { action: "created" },
  ]);
  expect(app.workspace.readConfigFile("config.toml")).toBe("readonly=true");
});

test("project templates require explicit tools when metadata is missing and become unchanged after application", async () => {
  await using app = await setupSandboxAppTest();
  app.project.writeDockerfile("FROM custom");
  const { run, input } = await contractClient(app);
  await input("config update", "config-tools", "--project");
  expect(app.project.configExists()).toBeFalse();
  const args = ["--project", "--tools", "node"];
  const { hash } = fileSelection.parse(
    await input("config update", "config-files", ...args),
  );
  await run(
    "config update",
    ...args,
    "--apply",
    hash,
    "--files",
    "config,dockerfile",
  );
  expect((await run("config update", "--project")).files).toMatchObject([
    { action: "unchanged" },
    { action: "unchanged" },
  ]);
});

test("rejects non-regular targets before reading tool metadata", async () => {
  await using app = await setupSandboxAppTest();
  mkdirSync(join(app.workspace.configRoot, "docker", "Dockerfile"), {
    recursive: true,
  });
  const { reject } = await contractClient(app);
  await reject("config update", "Not a regular file");
});
