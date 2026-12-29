import { expect, test } from "bun:test";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";

test("config spellings return the same redacted options", async () => {
  await using app = await setupSandboxAppTest();
  app.global.writeConfig(
    'runtime="podman"\nenv=["A=hidden"]\nreadonly=true\n[session]\ncommand_wrapper=["sh","-c","hidden"]',
  );
  const view = await app.cli.run("config", "--json");
  expect(view.exitCode, view.stderr).toBe(0);
  expect(view).toEqual(await app.cli.run("config", "show", "--json"));
  expect(view.stdout).not.toContain("hidden");
  expect(JSON.parse(view.stdout)).toMatchObject({
    projectTrust: "no-config",
    config: { runtime: "podman", env: ["A"], readonly: true },
  });
});

test("rejects unknown config subcommands before JSON output", async () => {
  await using app = await setupSandboxAppTest();
  expect(await app.cli.run("config", "typo", "--json")).toMatchObject({
    stdout: "",
    exitCode: 1,
  });
});
