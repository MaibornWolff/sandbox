import { expect, test } from "bun:test";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";

test.each([true, false])(
  "add tools preserves generated selections and is idempotent (project=%s)",
  async (project) => {
    await using app = await setupSandboxAppTest();
    const args = project
      ? ["init", "--project"]
      : ["init", "--runtime", "podman", "--network-preset", "restricted"];
    expect((await app.cli.run(...args, "--tools", "python")).exitCode).toBe(0);
    const add = project
      ? ["init", "--project", "--add-tools", "node"]
      : ["init", "--add-tools", "node"];
    expect((await app.cli.run(...add)).exitCode).toBe(0);
    const dockerfile = () =>
      project
        ? app.workspace.readProjectFile(".sandbox/docker/Dockerfile")
        : app.workspace.readConfigFile("docker/Dockerfile");
    const generated = dockerfile();
    expect(generated).toContain("python");
    expect(generated).toContain("node");
    expect((await app.cli.run(...add)).exitCode).toBe(0);
    expect(dockerfile()).toBe(generated);
    if (!project) {
      expect((await app.global.readConfig()).runtime).toBe("podman");
      expect(app.workspace.readConfigFile("config.toml")).toContain(
        "# Base network policy: restricted",
      );
    }
  },
);

test("adding a tool stops before custom edits and offers a private generated diff in JSON", async () => {
  await using app = await setupSandboxAppTest();
  const { input, run } = await contractClient(app);
  await run("init", "--tools", "python", "--runtime", "auto");
  const custom = `${app.workspace.readConfigFile("config.toml")}\n# private.example\n`;
  app.global.writeConfig(custom);
  const args = ["--add-tools", "node"];
  const before = app.workspace.readConfigFile("docker/Dockerfile");
  expect((await app.cli.run("init", ...args)).exitCode).toBe(2);
  const review = await input("init", "init-files", ...args);
  expect(review.tools).toEqual(["python", "node"]);
  expect(review.removedTools).toEqual([]);
  expect(JSON.stringify(review)).not.toContain("private.example");
  expect(review.files).toContainEqual(
    expect.objectContaining({
      id: "config",
      diffBase: "template",
      diff: expect.stringContaining("@@"),
    }),
  );
  expect(review.files).toContainEqual(
    expect.objectContaining({
      id: "dockerfile",
      diffBase: "current",
      diff: expect.stringContaining("+# Tools:"),
    }),
  );
  expect(app.workspace.readConfigFile("docker/Dockerfile")).toBe(before);
  await run(
    "init",
    ...args,
    "--apply",
    String(review.hash),
    "--overwrite",
    "dockerfile",
  );
  expect(app.workspace.readConfigFile("config.toml")).toBe(custom);
  expect(app.workspace.readConfigFile("docker/Dockerfile")).toContain("node");
});

test("add-tools rejects ambiguous selections and untracked Dockerfiles", async () => {
  await using app = await setupSandboxAppTest();
  const { reject } = await contractClient(app);
  app.global.writeDockerfile("FROM custom\n");
  await reject("init", "--tools", "--add-tools", "node", "--tools", "python");
  await reject("init", "# Tools:", "--add-tools", "node");
  expect(app.workspace.configFileExists("config.toml")).toBeFalse();
});

test("review diffs start from the saved runtime and network preset", async () => {
  await using app = await setupSandboxAppTest();
  const { input, run } = await contractClient(app);
  await run("init", "--tools", "python", "--runtime", "podman");
  const plan = await input(
    "init",
    "init-files",
    "--tools",
    "python",
    "--runtime",
    "auto",
    "--network-preset",
    "restricted",
    "--review",
  );
  expect(plan.files).toContainEqual(
    expect.objectContaining({
      id: "config",
      diffBase: "current",
      diff: expect.stringContaining("-# Base network policy: balanced"),
    }),
  );
});
