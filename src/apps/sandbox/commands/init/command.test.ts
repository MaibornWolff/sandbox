import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";
import { resultSchema, toolSelection } from "./schema.js";

test.each([true, false])(
  "init project=%s offers choices before creating missing files",
  async (project) => {
    await using app = await setupSandboxAppTest();
    const { run, input, reject } = await contractClient(app);
    const scope = project ? ["--project"] : [];
    const selection = toolSelection.parse(
      await input("init", "init", ...scope),
    );
    expect(selection.choices.length).toBeGreaterThan(0);
    await reject("init", "Unknown tool IDs", ...scope, "--tools", "unknown");
    expect(app.project.configExists()).toBeFalse();
    expect(app.workspace.configFileExists("config.toml")).toBeFalse();
    const args = project
      ? ["--tools", "node"]
      : ["--runtime", "podman", "--tools", ""];
    const { created, runtime } = resultSchema.parse(
      await run("init", ...scope, ...args),
    );
    const [config, dockerfile] = created;
    if (!config || !dockerfile)
      throw new Error("Expected generated configuration and Dockerfile");
    for (const path of created) expect(existsSync(path)).toBeTrue();
    if (project)
      expect(readFileSync(dockerfile, "utf8")).toContain("# Tools: node");
    else expect((await app.global.readConfig()).runtime).toBe("podman");
    writeFileSync(config, "# keep");
    expect(runtime).toBe(project ? null : "podman");
    expect(await run("init", ...scope, ...args)).toMatchObject({
      created: [],
      skipped: created,
    });
    expect(readFileSync(config, "utf8")).toBe("# keep");
  },
);

test("project init from a subdirectory creates all files at the repository root", async () => {
  await using app = await setupSandboxAppTest();
  app.workspace.git.givenRepository({
    root: app.workspace.root,
    queriedPath: app.project.root,
  });
  const mise = "[tools]\nnode = 'lts'\n";
  app.workspace.writeRootFile(".mise.toml", mise);
  const { run, input } = await contractClient(app);
  const directory = join(app.workspace.root, ".sandbox");
  const config = join(directory, "config.toml");
  const dockerfile = join(directory, "docker", "Dockerfile");
  const context = join(directory, "docker", ".mise.toml");
  const selection = await input("init", "init", "--project");
  expect(selection.paths).toEqual([config, dockerfile]);
  const result = await run("init", "--project", "--tools", "mise-env");
  expect(result.created).toEqual([config, dockerfile, context]);
  expect(readFileSync(context, "utf8")).toBe(mise);
  expect(app.project.configExists()).toBeFalse();
  expect((await run("config update", "--project")).configured).toBeTrue();
});

test("setup reports an unwritable Dockerfile target alongside created config", async () => {
  await using app = await setupSandboxAppTest();
  app.workspace.writeRootFile("config/docker", "file");
  const { run } = await contractClient(app);
  expect(await run("init", "--tools", "", "--runtime", "auto")).toMatchObject({
    created: [expect.stringContaining("config.toml")],
    failures: [{ path: expect.stringContaining("Dockerfile") }],
  });
});

test("user setup offers Balanced by default and restores the chosen network preset", async () => {
  await using app = await setupSandboxAppTest();
  const { input, run } = await contractClient(app);
  const initial = await input("init", "init");
  expect(initial.networkPreset).toBe("balanced");
  expect(initial.networkPresets).toContain("restricted");
  await run(
    "init",
    "--runtime",
    "auto",
    "--tools",
    "node",
    "--network-preset",
    "restricted",
  );
  const config = app.workspace.readConfigFile("config.toml");
  expect(config).not.toContain("*.github.com");
  expect((await input("init", "init")).networkPreset).toBe("restricted");
  expect((await run("config update")).files).toMatchObject([
    { action: "unchanged" },
    { action: "unchanged" },
  ]);
});

test("setup rejects invalid and project network presets before creating files", async () => {
  await using app = await setupSandboxAppTest();
  const { input, reject } = await contractClient(app);
  const project = await input("init", "init", "--project");
  expect(project).not.toHaveProperty("networkPresets");
  expect(project).not.toHaveProperty("networkPreset");
  await reject("init", "Unknown network preset", "--network-preset", "broad");
  await reject(
    "init",
    "--network-preset cannot be used with --project",
    "--project",
    "--tools",
    "node",
    "--network-preset",
    "balanced",
  );
  expect(app.project.configExists()).toBeFalse();
});
