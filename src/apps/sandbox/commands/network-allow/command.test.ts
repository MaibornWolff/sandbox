import { expect, test } from "bun:test";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";

test("network choices are scoped, validated against logs and added once", async () => {
  await using app = await setupSandboxAppTest();
  await app.project.givenConfig({ allowNetwork: [] });
  const { network } = app.project.givenContainer({ state: "running" });
  network.block("blocked.example", 443);
  const { run, input, reject } = await contractClient(app);
  const preview = await input("network allow", "network-allow");
  expect(preview).toMatchObject({
    targets: ["global", "project"],
    choices: [{ value: "blocked.example:443" }],
  });
  const target = ["--target", "project", "--domain"];
  await reject(
    "network allow",
    "Choose an exact domain value",
    ...target,
    "other.example",
  );
  expect((await app.project.readConfig()).allowNetwork).toEqual([]);
  const domain = "blocked.example:443";
  const applied = await run("network allow", ...target, domain, domain);
  expect(applied).toMatchObject({
    target: "project",
    added: [domain],
  });
  expect((await app.project.readConfig()).allowNetwork).toHaveLength(1);
  const before = app.workspace.readProjectFile(".sandbox/config.toml");
  await input("network allow", "project-trust");
  expect(app.workspace.readProjectFile(".sandbox/config.toml")).toBe(before);
});

test("network allow reports unavailable VM logs without a write", async () => {
  await using app = await setupSandboxAppTest({ runtime: "microsandbox" });
  app.global.writeConfig('runtime="microsandbox"');
  const { run } = await contractClient(app);
  expect(await run("network allow")).toMatchObject({
    available: false,
    added: [],
  });
});

test("global network additions remain top-level when the existing file ends in a table", async () => {
  await using app = await setupSandboxAppTest();
  app.global.writeConfig("[session]\ncommand_wrapper=[]");
  app.project
    .givenContainer({ state: "running" })
    .network.block("example.org", 443);
  const { run } = await contractClient(app);
  await run(
    "network allow",
    "--target",
    "global",
    "--domain",
    "example.org:443",
  );
  expect((await app.global.readConfig()).allowNetwork).toHaveLength(1);
});
