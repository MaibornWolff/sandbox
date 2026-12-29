import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confirmationSchema } from "#modules/configuration/index.js";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";

const store = "trusted-projects.json";

test("inspection ignores automatic approval, tracks safe permission and file changes", async () => {
  await using app = await setupSandboxAppTest({
    variables: { SANDBOX_TRUST_ALL: "1" },
  });
  const { run, input } = await contractClient(app);
  const inspect = async () =>
    confirmationSchema.parse(await input("trust", "project-trust"));
  expect((await run("trust")).reason).toBe("no-config");
  app.project.writeConfig(
    'env=["TOKEN=secret"]\nallow_network=["example.org"]\n[session]\ncommand_wrapper=["sh","-c","secret"]',
  );
  const first = await app.cli.run("--trust", "trust", "--json");
  expect(first.exitCode).toBe(2);
  expect(first.stdout).not.toContain("secret");
  const review = JSON.parse(first.stdout);
  expect(review).toMatchObject({
    reason: "no-entry",
    default: false,
    changes: null,
    permissions: { env: ["TOKEN"], allow_network: ["example.org"] },
  });
  expect(app.workspace.configFileExists(store)).toBeFalse();
  await run("trust", "--approve", review.hash);
  expect(app.workspace.readConfigFile(store)).not.toContain("secret");
  expect((await run("trust")).reason).toBe("trusted");
  app.project.writeDockerfile("RUN secret");
  const next = await inspect();
  expect(next.changes?.files.added).toContain("docker/Dockerfile");
  expect(JSON.stringify(next)).not.toContain("secret");
  app.project.writeConfig('allow_network=["other.org"]\nreadonly=true');
  expect((await inspect()).changes?.permissions).toMatchObject({
    added: expect.arrayContaining(["readonly"]),
    removed: expect.arrayContaining(["env"]),
    modified: expect.arrayContaining(["allow_network"]),
  });
  expect(app.runtime.events()).toEqual([]);
});

test("stale approvals reject newly available mounts and edited files", async () => {
  await using app = await setupSandboxAppTest();
  app.project.writeConfig('mounts=["../new:/new:rw"]');
  const { input, reject } = await contractClient(app);
  const initial = confirmationSchema.parse(
    await input("trust", "project-trust"),
  );
  app.workspace.writeRootFile("new", "x");
  const next = confirmationSchema.parse(await input("trust", "project-trust"));
  expect(next.permissions.mounts[0]?.mode).toBe("rw");
  await reject(
    "trust",
    "Project configuration or mount access changed",
    "--approve",
    initial.hash,
  );
  app.project.writeDockerfile("RUN true");
  for (const review of [initial, next])
    await reject(
      "trust",
      "Project configuration or mount access changed",
      "--approve",
      review.hash,
    );
  expect(app.workspace.configFileExists(store)).toBeFalse();
});

test("legacy records remain valid without inventing a baseline", async () => {
  await using app = await setupSandboxAppTest();
  app.project.writeConfig("readonly=true", { trusted: true });
  const legacy = JSON.parse(app.workspace.readConfigFile(store));
  delete legacy.projects[app.project.root].snapshot;
  writeFileSync(join(app.workspace.configRoot, store), JSON.stringify(legacy));
  const { run, input } = await contractClient(app);
  expect((await run("trust")).reason).toBe("trusted");
  app.project.writeConfig("readonly=false");
  expect(await input("trust", "project-trust")).toMatchObject({
    changes: null,
    reason: "hash-mismatch",
  });
  const execution = app.cli.run("config");
  await app.tui.waitForText("Trust this project config?");
  expect(app.tui.output()).toContain("readonly: false");
  await app.tui.user.enter();
  await execution;
});

test("reports file-only changes with no permission changes", async () => {
  await using app = await setupSandboxAppTest();
  app.project.writeConfig("readonly=true");
  const file = join(app.project.root, ".sandbox", "extra");
  writeFileSync(file, "a");
  const { run, input } = await contractClient(app);
  const inspect = async () =>
    confirmationSchema.parse(await input("trust", "project-trust"));
  await run("trust", "--approve", (await inspect()).hash);
  writeFileSync(file, "b");
  expect((await inspect()).changes).toMatchObject({
    permissions: { added: [], removed: [], modified: [] },
    files: { modified: ["extra"] },
  });
});

test("reports changes to environment sources and named volumes without exposing values", async () => {
  await using app = await setupSandboxAppTest({
    variables: { TOKEN: "host-secret" },
  });
  app.project.writeConfig(`env = ["TOKEN=literal-secret"]
persist_paths = [{ path = "/data", use_named_volume = "previous" }]`);
  const first = await app.cli.run("trust", "--json");
  expect(first.stdout).not.toContain("secret");
  const { hash } = JSON.parse(first.stdout);
  expect(
    (await app.cli.run("trust", "--approve", hash, "--json")).exitCode,
  ).toBe(0);
  expect(app.workspace.readConfigFile(store)).not.toContain("secret");

  app.project.writeConfig(`env = ["TOKEN"]
persist_paths = [{ path = "/data", use_named_volume = "current" }]`);
  const next = await app.cli.run("trust", "--json");
  expect(next.stdout).not.toContain("secret");
  expect(JSON.parse(next.stdout)).toMatchObject({
    permissions: {
      env: ["TOKEN"],
      env_sources: [{ name: "TOKEN", source: "passthrough", references: [] }],
      persist_paths: [
        { path: "/data", global: true, use_named_volume: "current" },
      ],
    },
    changes: {
      permissions: {
        added: [],
        removed: [],
        modified: ["env", "persist_paths"],
      },
    },
  });
});

test("matches the project config according to filesystem case sensitivity", async () => {
  await using app = await setupSandboxAppTest();
  const directory = join(app.project.root, ".sandbox");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "Config.toml"), "readonly=true");
  const { input } = await contractClient(app);
  const review = confirmationSchema.parse(
    await input("trust", "project-trust"),
  );
  if (existsSync(join(directory, "config.toml")))
    expect(review.permissions.readonly).toBeTrue();
  else expect(review.configFile).toBeNull();
});
