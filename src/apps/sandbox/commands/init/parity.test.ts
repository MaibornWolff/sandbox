import { expect, test } from "bun:test";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";

const claude = ".claude/settings.json";

const sandboxClaude = `settings/${claude}`;

const sandboxCodex = "settings/.codex/config.toml";

const agents = ["--tools", "claude,codex"];

test("an empty tool list creates a Balanced user config with automatic runtime detection", async () => {
  await using app = await setupSandboxAppTest();
  const result = await app.cli.run("init", "--tools", "");
  expect(result.exitCode).toBe(0);
  const config = app.workspace.readConfigFile("config.toml");
  expect(Bun.TOML.parse(config)).not.toHaveProperty("runtime");
  expect(config).toContain("*.github.com");
  expect(app.workspace.readConfigFile("docker/Dockerfile")).toMatch(
    /^# Tools: *$/m,
  );
});

test("review leaves differing files untouched and overwrite keeps omitted runtime and preset", async () => {
  await using app = await setupSandboxAppTest();
  const first = await app.cli.run(
    "init",
    "--tools",
    "node",
    "--runtime",
    "podman",
    "--network-preset",
    "restricted",
  );
  expect(first.exitCode).toBe(0);
  const original = app.workspace.readConfigFile("config.toml");
  const next = ["init", "--tools", "python"];
  expect((await app.cli.run(...next)).exitCode).toBe(2);
  expect((await app.cli.run(...next, "--review")).exitCode).toBe(2);
  expect(app.workspace.readConfigFile("config.toml")).toBe(original);
  expect(app.workspace.readConfigFile("docker/Dockerfile")).toContain(
    "# Tools: node",
  );

  expect((await app.cli.run(...next, "--overwrite")).exitCode).toBe(0);
  expect((await app.global.readConfig()).runtime).toBe("podman");
  const config = app.workspace.readConfigFile("config.toml");
  expect(config).not.toContain("*.github.com");
  expect(config).toContain("pypi.org");
  expect(app.workspace.readConfigFile("docker/Dockerfile")).toContain(
    "# Tools: python",
  );
});

test("--add-missing merges tool hosts into a custom user network policy", async () => {
  await using app = await setupSandboxAppTest();
  app.global.writeConfig('allow_network = ["private.example"]\n');
  const result = await app.cli.run(
    "init",
    "--tools",
    "python",
    "--add-missing",
  );
  expect(result.exitCode).toBe(0);
  const config = app.workspace.readConfigFile("config.toml");
  expect(config).toContain("private.example");
  expect(config).toContain("pypi.org");
});

test.each(["text", "json"])(
  "--project --config-only needs no tools and creates no Dockerfile (%s)",
  async (mode) => {
    await using app = await setupSandboxAppTest();
    const args = ["--project", "--config-only"];
    if (mode === "json") {
      const { run } = await contractClient(app);
      expect((await run("init", ...args)).created).toHaveLength(1);
    } else {
      expect((await app.cli.run("init", ...args)).exitCode).toBe(0);
    }
    expect(app.project.configExists()).toBeTrue();
    expect(
      app.workspace.projectFileExists(".sandbox/docker/Dockerfile"),
    ).toBeFalse();
  },
);

test("agent setup copies and bypasses permissions only for the requested agents", async () => {
  await using app = await setupSandboxAppTest();
  app.workspace.writeHomeFile(claude, '{"theme":"dark"}');
  app.workspace.writeHomeFile(".codex/config.toml", 'model = "host"\n');
  expect((await app.cli.run("init", "--tools", "claude")).exitCode).toBe(0);
  const original = app.workspace.readConfigFile("docker/Dockerfile");
  expect(app.workspace.configFileExists(sandboxClaude)).toBeFalse();
  expect(app.workspace.configFileExists(sandboxCodex)).toBeFalse();

  const result = await app.cli.run(
    "init",
    ...agents,
    "--skip-files",
    "--copy-settings",
    "claude",
    "--skip-permissions",
    "codex",
  );
  expect(result.exitCode).toBe(0);
  expect(app.workspace.readConfigFile("docker/Dockerfile")).toBe(original);
  expect(JSON.parse(app.workspace.readConfigFile(sandboxClaude))).toEqual({
    theme: "dark",
  });
  const codex = Bun.TOML.parse(app.workspace.readConfigFile(sandboxCodex));
  expect(codex).toMatchObject({
    approval_policy: "never",
    sandbox_mode: "danger-full-access",
  });
  expect(codex).not.toHaveProperty("model");
});

test("replacing copied settings requires --overwrite-settings even with --overwrite", async () => {
  await using app = await setupSandboxAppTest();
  const args = [
    "init",
    "--tools",
    "claude",
    "--copy-settings",
    "claude",
    "--overwrite",
  ];
  app.global.givenSettings({ [claude]: '{"theme":"dark"}' });
  app.workspace.writeHomeFile(claude, '{"theme":"light"}');
  const rejected = await app.cli.run(...args);
  expect(rejected.exitCode).toBe(1);
  expect(rejected.stderr).toContain("--overwrite-settings");
  expect(app.workspace.configFileExists("config.toml")).toBeFalse();
  expect(JSON.parse(app.workspace.readConfigFile(sandboxClaude)).theme).toBe(
    "dark",
  );
  expect((await app.cli.run(...args, "--overwrite-settings")).exitCode).toBe(0);
  expect(JSON.parse(app.workspace.readConfigFile(sandboxClaude)).theme).toBe(
    "light",
  );
});

test("JSON approval binds agent settings choices independently of file replacement", async () => {
  await using app = await setupSandboxAppTest();
  const { run, input, reject } = await contractClient(app);
  app.workspace.writeHomeFile(claude, '{"theme":"dark"}');
  await run("init", "--runtime", "auto", "--tools", "node");
  const setup = [...agents, "--runtime", "auto", "--review"];
  const args = [...setup, "--copy-settings", "claude"];
  const plan = await input("init", "init-files", ...args);
  expect(plan.agentSettings).toContainEqual({
    id: "claude",
    copy: true,
    skipPermissions: false,
    overwrite: false,
  });
  const apply = ["--apply", String(plan.hash)];
  const approval = [...args, ...apply];
  await reject("init", "changed", ...setup, ...apply);
  await reject("init", "changed", ...approval, "--skip-permissions", "codex");
  await reject("init", "changed", ...approval, "--overwrite-settings");
  expect(app.workspace.configFileExists(sandboxClaude)).toBeFalse();
  expect(app.workspace.configFileExists(sandboxCodex)).toBeFalse();

  await run("init", ...approval);
  expect(JSON.parse(app.workspace.readConfigFile(sandboxClaude)).theme).toBe(
    "dark",
  );
  expect(app.workspace.readConfigFile("docker/Dockerfile")).toContain(
    "# Tools: node",
  );
});

test("settings-only Pi import leaves sessions and generated files untouched", async () => {
  await using app = await setupSandboxAppTest();
  app.workspace.writeHomeFile(".pi/agent/settings.json", "{}");
  app.workspace.writeHomeFile(".pi/agent/sessions/private.jsonl", "private");
  const args = ["init", "--tools", "pi", "--copy-settings", "pi"];
  expect((await app.cli.run(...args, "--review")).exitCode).toBe(2);
  expect(
    app.workspace.configFileExists("settings/.pi/agent/settings.json"),
  ).toBeFalse();
  expect((await app.cli.run(...args, "--skip-files")).exitCode).toBe(0);
  expect(
    app.workspace.configFileExists("settings/.pi/agent/settings.json"),
  ).toBeTrue();
  expect(
    app.workspace.configFileExists("settings/.pi/agent/sessions/private.jsonl"),
  ).toBeFalse();
  expect(app.workspace.configFileExists("config.toml")).toBeFalse();
  expect(app.workspace.configFileExists("docker/Dockerfile")).toBeFalse();
});

test("project config-only reruns restore requirements without rebuilding the Dockerfile", async () => {
  await using app = await setupSandboxAppTest();
  const custom = "# Tools: python\nFROM custom\n";
  app.project.writeDockerfile(custom);
  const result = await app.cli.run("init", "--project", "--config-only");
  expect(result.exitCode).toBe(0);
  expect(app.workspace.readProjectFile(".sandbox/config.toml")).toContain(
    "pypi.org",
  );
  expect(app.workspace.readProjectFile(".sandbox/docker/Dockerfile")).toBe(
    custom,
  );
});

test("a Node rerun explains the replacement without printing private config", async () => {
  await using app = await setupSandboxAppTest();
  app.global.writeConfig('allow_network = ["private.example"]\n');
  app.global.writeDockerfile("# Tools: python,pi\nFROM custom\n");
  const result = await app.cli.run("init", "--tools", "node");
  expect(result.exitCode).toBe(2);
  expect(result.stdout).toContain("No files changed");
  expect(result.stdout).toContain("config.toml");
  expect(result.stdout).toContain("Dockerfile");
  expect(result.stdout).toContain("python, pi");
  expect(result.stdout).toContain("node");
  expect(result.stdout).toContain("--add-missing");
  expect(result.stdout).not.toContain("private.example");
});

test("a Dockerfile-only change offers neither config additions nor a repeated preview", async () => {
  await using app = await setupSandboxAppTest();
  const args = ["init", "--tools", "node"];
  await app.cli.run(...args);
  app.global.writeDockerfile("FROM custom\n");
  const result = await app.cli.run(...args, "--review");
  expect(result.exitCode).toBe(2);
  expect(result.stdout).not.toContain("--add-missing");
  expect(result.stdout).not.toContain("Show the diff");
  expect(result.stdout).toContain("--overwrite dockerfile");
});

test("JSON guides a rerun from missing runtime through review and approval", async () => {
  await using app = await setupSandboxAppTest();
  const { input, run } = await contractClient(app);
  const tools = ["--tools", "node"];
  const selection = await input("init", "init", ...tools);
  expect(selection.requiredFlags).toEqual(["--runtime"]);
  expect(selection.context).toContain("--runtime auto");
  const args = [...tools, "--runtime", "auto"];
  await run("init", "--tools", "python,node", "--runtime", "auto");
  const skipped = await run("init", ...args);
  expect(skipped.mode).toBe("create-only");
  expect(skipped.context).toContain("--review");
  const plan = await input("init", "init-files", ...args, "--review");
  expect(plan.tools).toEqual(["node"]);
  expect(plan.removedTools).toEqual(["python"]);
  expect(plan.context).toContain("--overwrite config,dockerfile");
  expect(plan.context).not.toContain("--add-missing");
  expect(plan.files).toContainEqual(
    expect.objectContaining({ id: "dockerfile", action: "replace" }),
  );
  const applied = await run(
    "init",
    ...args,
    "--apply",
    String(plan.hash),
    "--overwrite",
    "config,dockerfile",
  );
  expect(applied.mode).toBe("apply");
  expect(applied.updated).toHaveLength(2);
  expect((await run("init", ...args, "--review")).mode).toBe("review");
});

test("JSON settings-only review offers approval without file flags", async () => {
  await using app = await setupSandboxAppTest();
  const { input, run } = await contractClient(app);
  const args = ["--tools", "claude", "--runtime", "auto"];
  await run("init", ...args);
  const plan = await input(
    "init",
    "init-files",
    ...args,
    "--review",
    "--skip-permissions",
    "claude",
  );
  expect(plan.files).toEqual([]);
  expect(plan.message).toContain("settings");
  expect(plan.context).toContain("--apply");
  expect(plan.context).not.toContain("--overwrite");
});
