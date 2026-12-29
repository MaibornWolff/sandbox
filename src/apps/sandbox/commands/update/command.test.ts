import { expect, test } from "bun:test";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";

const packageName = "@maibornwolff/sandbox";

test("CLI update checks, declines and rejects stale versions without installation", async () => {
  await using app = await setupSandboxAppTest();
  const { run, input, reject } = await contractClient(app);
  app.updates.givenPackageVersion(
    packageName,
    (await app.cli.run("--version")).stdout.trim(),
  );
  expect((await run("update")).action).toBe("unchanged");
  app.updates.givenPackageVersion(packageName, "2.0.0");
  const offer = await input("update", "cli-update");
  expect(offer).toMatchObject({
    default: false,
    latestVersion: "2.0.0",
  });
  expect((await run("update", "--skip")).action).toBe("skipped");
  await reject("update", "Latest version changed", "--install", "1.0.0");
  expect(
    app.updates.operations().every((o) => o.type === "version.lookup"),
  ).toBeTrue();
});

test.each([0, 72])(
  "installs only the reviewed version with captured output (exit %i)",
  async (exitCode) => {
    await using app = await setupSandboxAppTest();
    app.updates.givenPackageVersion(packageName, "2.0.0");
    app.processes
      .expectStart({
        match: {
          command: "npm",
          args: ["install", "-g", `${packageName}@2.0.0`],
          stdio: "capture",
        },
      })
      .resolveResult({
        exitCode,
        stdout: "npm progress",
        stderr: "installer failed",
      });
    const result = await app.cli.run("update", "--install", "2.0.0", "--json");
    expect(result.exitCode, result.stderr).toBe(exitCode);
    if (exitCode) expect(result.stdout).toBe("");
    else
      expect(JSON.parse(result.stdout)).toMatchObject({
        action: "updated",
        next: "sandbox config update --json",
      });
  },
);
