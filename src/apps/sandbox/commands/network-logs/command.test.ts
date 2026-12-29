import { expect, test } from "bun:test";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";
import { schema } from "./schema.js";

test("log reports preserve filters and source failures", async () => {
  await using app = await setupSandboxAppTest();
  const { run } = await contractClient(app);
  app.project.writeConfig("invalid TOML");
  const logs = async (...args: string[]) =>
    schema.parse(await run("network logs", "--no-resolve", ...args));
  expect(await logs()).toMatchObject({
    available: true,
    containers: [],
    entries: [],
  });
  const { network } = app.project.givenContainer({ state: "running" });
  network.allow("ok.example", 443);
  network.block("bad.example", 443);
  expect((await logs()).entries).toHaveLength(1);
  expect((await logs("--status=all")).entries).toHaveLength(2);
  network.fail("logs", new Error("offline"));
  expect((await logs()).failures).toHaveLength(1);
  expect((await logs("--raw")).raw[0]?.sections).toHaveLength(6);
});

test("host enforcement reports unavailable data", async () => {
  await using app = await setupSandboxAppTest({ runtime: "microsandbox" });
  app.global.writeConfig('runtime="microsandbox"');
  const { run } = await contractClient(app);
  expect((await run("network logs")).available).toBeFalse();
});

test("network logs --no-resolve keeps an unmapped IP", async () => {
  await using app = await setupSandboxAppTest();
  const { run } = await contractClient(app);
  app.project
    .givenContainer({ state: "running" })
    .network.blockIp("192.0.2.1", 443);
  const logs = schema.parse(await run("network logs", "--no-resolve"));
  expect(logs.entries[0]?.destination).toBe("192.0.2.1");
});
